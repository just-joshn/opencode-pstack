import {
  after as afterAll,
  before as beforeAll,
  test,
  mock,
  describe,
} from "node:test";
import { expect } from "expect";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OpenCode } from "@opencode/client";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Effect } from "effect";
import {
  type Ctx,
  messageID as relayMessageID,
} from "../../plugins/pstack/src/host-session.ts";
import { release } from "../../plugins/pstack/src/rpc.js";
import {
  boot,
  RunStore,
  type WorkerRecord,
} from "../../plugins/pstack/src/run-state.ts";
import {
  finishedRound,
  type HostOption,
  isModelRejection,
  type SpawnInput,
  type TranscriptMessage,
  Workers,
} from "../../plugins/pstack/src/workers.ts";
import { MemoryStorage } from "./fakes.ts";
import { must as defined } from "./strict.ts";
import { git } from "./workers-world.ts";

let root: string;
let project: string;
let savedConfigHome: string | undefined;
let worktrees = 0;
const signal = new AbortController().signal;

/**
 * A context double with every member declared, so the tests can assign only the
 * parts a scenario needs without an unsafe assertion. Declared fields emit no
 * code, so absent members stay absent at runtime.
 */
class FakeContext implements Ctx {
  declare app: Ctx["app"];
  declare location: Ctx["location"];
  declare options: Ctx["options"];
  declare agent: Ctx["agent"];
  declare aisdk: Ctx["aisdk"];
  declare command: Ctx["command"];
  declare credential: Ctx["credential"];
  declare event: Ctx["event"];
  declare experimental: Ctx["experimental"];
  declare integration: Ctx["integration"];
  declare mcp: Ctx["mcp"];
  declare model: Ctx["model"];
  declare generate: Ctx["generate"];
  declare permission: Ctx["permission"];
  declare plugin: Ctx["plugin"];
  declare provider: Ctx["provider"];
  declare reference: Ctx["reference"];
  declare rpc: Ctx["rpc"];
  declare session: Ctx["session"];
  declare shell: Ctx["shell"];
  declare skill: Ctx["skill"];
  declare storage: Ctx["storage"];
  declare tool: Ctx["tool"];
  declare vcs: Ctx["vcs"];
  declare websearch: Ctx["websearch"];
  declare worktree: Ctx["worktree"];
}

class FakeToolContext implements ToolContext {
  declare signal: ToolContext["signal"];
  declare sessionID: ToolContext["sessionID"];
  declare agent: ToolContext["agent"];
  declare messageID: ToolContext["messageID"];
  declare id: ToolContext["id"];
  declare progress: ToolContext["progress"];
  declare tool: ToolContext["tool"];
}

function text(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string")
    throw new Error(`expected ${key} to be a string`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metadataOf(result: {
  readonly metadata?: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  if (result.metadata === undefined) throw new Error("expected metadata");
  return { ...result.metadata };
}

function contentOf(result: { readonly content?: unknown }): string {
  if (typeof result.content !== "string")
    throw new Error("expected string content");
  return result.content;
}

function timeout(ms: number, message: string): Promise<never> {
  return new Promise<never>((resolve) => {
    setTimeout(() => {
      resolve(Promise.reject(new Error(message)));
    }, ms);
  });
}

function permissionRules(
  created: Record<string, unknown>,
): Record<string, string>[] {
  const value = created["permissions"];
  if (!Array.isArray(value)) throw new Error("expected permissions");
  return value.map((entry): Record<string, string> => {
    if (!isRecord(entry)) throw new Error("expected a permission rule");
    const rule: Record<string, string> = {};
    for (const [key, item] of Object.entries(entry)) {
      if (typeof item !== "string")
        throw new Error(`expected ${key} to be a string`);
      rule[key] = item;
    }
    return rule;
  });
}

await describe("workers-lifecycle", async () => {
  beforeAll(async () => {
    root = await realpath(
      await mkdtemp(path.join(tmpdir(), "oc-pstack-lifecycle-")),
    );
    project = path.join(root, "project");
    await mkdir(project);
    await writeFile(path.join(project, "README.md"), "fixture\n");
    await git(project, "init", "-q", "-b", "main");
    await git(
      project,
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=t",
      "add",
      ".",
    );
    await git(
      project,
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "init",
    );
    savedConfigHome = process.env["XDG_CONFIG_HOME"];
    process.env["XDG_CONFIG_HOME"] = path.join(root, "config");
  });

  afterAll(async () => {
    if (savedConfigHome === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = savedConfigHome;
    await rm(root, { recursive: true, force: true });
  });

  type Move = "apply" | "never" | "refuse" | "cancel";

  function world(move: Move) {
    const controller = new AbortController();
    const storage = new MemoryStorage();
    const store = new RunStore(storage);
    const sessions = new Map<string, Record<string, unknown>>();
    const transcripts: Record<string, TranscriptMessage[]> = {};
    const log = {
      created: [] as Record<string, unknown>[],
      removed: [] as string[],
      moved: [] as { sessionID: string; directory: string }[],
      prompted: [] as { sessionID: string; text: string }[],
      synthetic: [] as { sessionID: string; id?: string; text: string }[],
      tools: [] as { name: string; input: Record<string, unknown> }[],
      worktreesRemoved: [] as string[],
      listed: [] as string[],
      options: [] as { call: string; signal: AbortSignal | undefined }[],
    };
    sessions.set("ses_parent", {
      id: "ses_parent",
      projectID: "prj",
      location: { directory: project },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    });
    const ctx = new FakeContext();
    Object.assign(ctx, {
      storage,
      session: {
        get: ({ sessionID }: { sessionID: string }) => {
          const session = sessions.get(sessionID);
          if (session) return Promise.resolve(session);
          return Promise.reject(
            Object.assign(new Error(`Session not found: ${sessionID}`), {
              _tag: "SessionNotFoundError",
              sessionID,
            }),
          );
        },
        create: (
          input: Record<string, unknown>,
          options?: { signal?: AbortSignal },
        ) => {
          log.created.push(input);
          log.options.push({ call: "session.create", signal: options?.signal });
          const id = text(input, "id");
          const parentID = input["parentID"];
          const parent =
            typeof parentID === "string" && parentID !== ""
              ? sessions.get(parentID)
              : undefined;
          const locationInput = input["location"];
          const parentLocation = parent?.["location"];
          const session = {
            id,
            projectID: "prj",
            ...(typeof parentID === "string" && parentID !== ""
              ? { parentID }
              : {}),
            location: (isRecord(locationInput) ? locationInput : undefined) ??
              (isRecord(parentLocation) ? parentLocation : undefined) ?? {
                directory: project,
              },
            ...(input["model"] !== undefined ? { model: input["model"] } : {}),
          };
          sessions.set(id, session);
          transcripts[id] = [];
          return Promise.resolve(session);
        },
        remove: ({ sessionID }: { sessionID: string }) => {
          log.removed.push(sessionID);
          sessions.delete(sessionID);
          return Promise.resolve();
        },
        move: (
          input: { sessionID: string; directory: string },
          options?: { signal?: AbortSignal },
        ) => {
          log.moved.push(input);
          log.options.push({ call: "session.move", signal: options?.signal });
          if (move === "refuse")
            return Promise.reject(new Error("Directory does not exist"));
          if (move === "cancel")
            controller.abort(new Error("The caller cancelled placement"));
          if (move === "apply")
            sessions.set(input.sessionID, {
              ...sessions.get(input.sessionID),
              location: { directory: input.directory },
            });
          return Promise.resolve();
        },
        prompt: (input: { sessionID: string; text: string }) => {
          log.prompted.push(input);
          transcripts[input.sessionID]?.push({
            id: `msg_user_${String(log.prompted.length)}`,
            type: "user",
          });
          return Promise.resolve();
        },
        context: ({ sessionID }: { sessionID: string }) => {
          if (!sessions.has(sessionID))
            return Promise.reject(
              Object.assign(new Error(`Session not found: ${sessionID}`), {
                _tag: "SessionNotFoundError",
                sessionID,
              }),
            );
          return Promise.resolve(transcripts[sessionID] ?? []);
        },
        synthetic: (input: {
          sessionID: string;
          id?: string;
          text: string;
        }) => {
          log.synthetic.push(input);
          return Promise.resolve();
        },
      },
      worktree: {
        create: async (...args: [unknown, { signal?: AbortSignal }?]) => {
          const options = args[1];
          log.options.push({
            call: "worktree.create",
            signal: options?.signal,
          });
          const directory = path.join(root, `wt-${String(++worktrees)}`);
          await git(
            project,
            "worktree",
            "add",
            "-q",
            "-b",
            `wt-${String(worktrees)}`,
            directory,
          );
          return { directory };
        },
        remove: ({ directory }: { directory: string }) => {
          log.worktreesRemoved.push(directory);
          return Promise.resolve();
        },
        list: () =>
          Promise.resolve(log.listed.map((directory) => ({ directory }))),
      },
      permission: { assert: () => Promise.resolve() },
      agent: { get: () => Promise.resolve({ data: { mode: "subagent" } }) },
      model: { list: () => Promise.resolve({ data: [] }) },
    });
    const context = new FakeToolContext();
    Object.assign(context, {
      signal: controller.signal,
      sessionID: "ses_parent",
      agent: "build",
      messageID: "msg_parent",
      id: "call_1",
      tool: {
        call: (name: string, input: Record<string, unknown>) => {
          log.tools.push({ name, input });
          const requested = input["sessionID"];
          const sessionID =
            typeof requested === "string" && requested !== ""
              ? requested
              : "ses_native_child";
          if (!sessions.has(sessionID)) {
            sessions.set(sessionID, {
              id: sessionID,
              projectID: "prj",
              parentID: "ses_parent",
              location: { directory: project },
            });
            transcripts[sessionID] ??= [];
          }
          return Effect.succeed({
            content: [{ type: "text", text: `started ${sessionID}` }],
            metadata: { sessionID, status: "running" },
          });
        },
      },
    });
    const workers = () =>
      new Workers(ctx, {
        store,
        options: { hosts: [], subagentDepth: 2 },
        ensureRun: (sessionID) => store.createRun(sessionID),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await ctx.agent.get({ agentID: args[1] })).data,
          models: await ctx.model.list(),
        }),
        moveTimeout: 300,
      });
    return { store, sessions, transcripts, log, ctx, context, workers };
  }

  const finished = (
    reply: string,
    idle: string,
    outcome = "succeeded",
    error?: string,
  ): TranscriptMessage[] => [
    {
      id: `${idle}_reply`,
      type: "assistant",
      content: [{ type: "text", text: reply }],
    },
    {
      id: idle,
      type: "idle",
      time: { created: 1_796_000_000_000 },
      outcome,
      ...(error !== undefined && error !== ""
        ? { error: { message: error } }
        : {}),
    },
  ];

  const spawnInput = (extra: Partial<SpawnInput> = {}): SpawnInput => ({
    agent: "general",
    description: "placed worker",
    prompt: "do the task",
    ...extra,
  });

  await test("a confirmed move places the linked child, then the native tool admits its brief", async () => {
    const w = world("apply");
    const result = await w
      .workers()
      .spawn(spawnInput({ worktree: true }), w.context);
    const child = defined(w.log.created[0]);
    expect(child["parentID"]).toBe("ses_parent");
    expect(w.log.moved).toEqual([
      {
        sessionID: text(child, "id"),
        directory: text(metadataOf(result), "directory"),
      },
    ]);
    expect(w.log.tools).toEqual([
      {
        name: "subagent",
        input: {
          agent: "general",
          description: "placed worker",
          prompt: expect.stringMatching(
            /^Read .+\/worker\.md before anything else\.\nYou are a subagent spawned by another session\.\ndo the task$/,
          ),
          sessionID: child["id"],
        },
      },
    ]);
    expect(w.log.removed).toEqual([]);
    const record = await w.store.workerForSession(text(child, "id"));
    expect(record).toMatchObject({
      placement: "worktree",
      linked: true,
      state: "running",
      boot: boot(),
    });
  });

  await test("cancelling a pending placement removes the prepared child and never admits its brief", async () => {
    const w = world("cancel");
    await expect(
      w.workers().spawn(spawnInput({ worktree: true }), w.context),
    ).rejects.toThrow();
    const moved = defined(w.log.moved[0]);
    expect(w.log.removed).toEqual([moved.sessionID]);
    expect(w.log.worktreesRemoved).toEqual([moved.directory]);
    expect(w.log.tools).toHaveLength(0);
    expect(w.log.prompted).toHaveLength(0);
  });

  await test("a move OpenCode admits but does not apply in time falls back to an independent session at the target", async () => {
    const w = world("never");
    const result = await w
      .workers()
      .spawn(spawnInput({ worktree: true }), w.context);
    const [linkedValue, independentValue] = w.log.created;
    const linked = defined(linkedValue);
    const independent = defined(independentValue);
    const target = text(metadataOf(result), "directory");
    expect(w.log.removed).toEqual([text(linked, "id")]);
    expect(w.log.tools).toEqual([]);
    expect(await w.store.workerForSession(text(linked, "id"))).toMatchObject({
      state: "removed",
      reason: "its move into the checkout was not confirmed in time",
    });
    expect(independent["parentID"]).toBeUndefined();
    expect(independent["location"]).toEqual({ directory: target });
    expect(independent["metadata"]).toEqual({
      pstack: {
        runID: metadataOf(result)["runID"],
        parentID: "ses_parent",
        ownerID: "ses_parent",
        depth: 1,
        remote: false,
        readOnly: false,
        directory: target,
      },
    });
    expect(independent["permissions"]).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "question", resource: "*", effect: "deny" },
    ]);
    expect(w.log.prompted).toEqual([
      {
        sessionID: text(independent, "id"),
        text: expect.stringMatching(
          /^Read .+\/worker\.md before anything else\.\nYou are a subagent spawned by another session\.\ndo the task$/,
        ),
      },
    ]);
    expect(
      await w.store.workerForSession(text(independent, "id")),
    ).toMatchObject({
      placement: "independent",
      linked: false,
      state: "running",
      directory: target,
    });
    expect(contentOf(result)).toContain(
      "because its linked move could not be confirmed",
    );
    expect(w.log.worktreesRemoved).toEqual([]);
  });

  await test("placement passes the tool's cancellation signal to the session requests its cleanup can undo", async () => {
    const w = world("apply");
    await w.workers().spawn(spawnInput({ worktree: true }), w.context);
    const signal = w.context.signal;
    expect(w.log.options).toEqual([
      { call: "worktree.create", signal: undefined },
      { call: "session.create", signal },
      { call: "session.move", signal },
    ]);
  });

  await test("a move OpenCode refuses fails the spawn, removes the child and the worktree it created, and starts nothing", async () => {
    const w = world("refuse");
    await expect(
      w.workers().spawn(spawnInput({ worktree: true }), w.context),
    ).rejects.toThrow("OpenCode could not place the worker in");
    const child = defined(w.log.created[0]);
    expect(w.log.created).toHaveLength(1);
    expect(w.log.removed).toEqual([text(child, "id")]);
    expect(w.log.worktreesRemoved).toHaveLength(1);
    expect(w.log.prompted).toEqual([]);
    expect(w.log.tools).toEqual([]);
    expect(await w.store.workerForSession(text(child, "id"))).toMatchObject({
      state: "removed",
      reason: "OpenCode refused the placement",
    });
  });

  await test("a ref that does not resolve fails before creating a worktree, and a wrong SHA removes the created worktree", async () => {
    const w = world("apply");
    await expect(
      w
        .workers()
        .spawn(spawnInput({ worktree: true, ref: "no-such-ref" }), w.context),
    ).rejects.toThrow("no-such-ref does not resolve to a commit");
    expect(w.log.worktreesRemoved).toHaveLength(0);
    expect(w.log.created).toEqual([]);
    await expect(
      w
        .workers()
        .spawn(spawnInput({ worktree: true, sha: "0".repeat(40) }), w.context),
    ).rejects.toThrow("expected 0000000000000000000000000000000000000000");
    expect(w.log.worktreesRemoved).toHaveLength(1);
    expect(w.log.created).toEqual([]);
  });

  await test("an independent worker's rounds reach its parent exactly once, however many times they are observed", async () => {
    const w = world("never");
    const workers = w.workers();
    await workers.spawn(spawnInput({ worktree: true }), w.context);
    const worker = text(defined(w.log.created[1]), "id");
    const record = defined(await w.store.workerForSession(worker));
    const event = (type: string, id: string) => ({
      id,
      created: 1_796_000_000_500,
      type,
      data: { sessionID: worker },
    });

    await workers.onEvent(event("session.execution.started", "evt_1"));
    defined(w.transcripts[worker]).push(
      ...finished("first report", "msg_idle_1"),
    );
    await workers.onEvent(event("session.execution.succeeded", "evt_2"));
    await workers.onEvent(event("session.execution.succeeded", "evt_2"));
    await w.workers().reconcile([defined(await w.store.getRun(record.runID))]);
    expect(w.log.synthetic).toHaveLength(1);
    expect(w.log.synthetic[0]).toMatchObject({
      sessionID: "ses_parent",
      id: relayMessageID(
        1_796_000_000_000,
        `${record.runID}:${worker}:msg_idle_1`,
      ),
      text: `<pstack-worker-result session="${worker}" state="idle">\nfirst report\n</pstack-worker-result>`,
    });

    defined(w.transcripts[worker]).push(
      { id: "msg_user_2", type: "user" },
      ...finished("second report", "msg_idle_2"),
    );
    await workers.onEvent(event("session.execution.started", "evt_3"));
    await workers.onEvent(event("session.execution.succeeded", "evt_4"));
    defined(w.transcripts[worker]).push(
      { id: "msg_user_3", type: "synthetic" },
      ...finished("", "msg_idle_3", "failed", "provider overloaded"),
    );
    await workers.onEvent(event("session.execution.started", "evt_5"));
    await workers.onEvent(event("session.execution.failed", "evt_6"));
    expect(w.log.synthetic.map((message) => message.text)).toEqual([
      `<pstack-worker-result session="${worker}" state="idle">\nfirst report\n</pstack-worker-result>`,
      `<pstack-worker-result session="${worker}" state="idle">\nsecond report\n</pstack-worker-result>`,
      `<pstack-worker-result session="${worker}" state="failed">\n(The worker ended without a reply.)\n(The round ended with an error: provider overloaded)\n</pstack-worker-result>`,
    ]);
    expect((await w.store.workerForSession(worker))?.state).toBe("failed");
  });

  await test("a failed exclusion write is visible to the parent even though the unlinked worker settles", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    const workerID = "ses_independent";
    const error = { type: "ModelNotFoundError", message: "No such model" };
    await w.store.putWorker({
      id: workerID,
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "run the check",
      placement: "independent",
      linked: false,
      model: "scripted/retired",
      state: "running",
      created: 1,
      updated: 1,
    });
    w.sessions.set(workerID, { id: workerID });
    w.transcripts[workerID] = [
      { type: "user", id: "msg_prompt" },
      { type: "idle", id: "msg_done", outcome: "failed", error },
    ];
    const failure = new Error("storage unavailable");
    const record = mock.method(w.store, "recordRejectedModel");
    record.mock.mockImplementationOnce(() => Promise.reject(failure));
    const warn = mock.method(console, "warn", () => undefined);
    try {
      await w.workers().onEvent({
        id: "evt_failed",
        type: "session.execution.failed",
        created: 2,
        data: { sessionID: workerID, error },
      });
      const settled = await w.store.getWorker(run.id, workerID);
      expect(settled?.state).toBe("failed");
      expect(settled?.notes?.join("\n")).toContain(failure.message);
      expect(w.log.synthetic[0]?.text).toContain(failure.message);
    } finally {
      warn.mock.restore();
      record.mock.restore();
    }
  });

  await test("an unlinked worker still reports its execution error when the transcript is unavailable", async () => {
    const w = world("never");
    const workers = w.workers();
    await workers.spawn(spawnInput({ worktree: true }), w.context);
    const sessionID = text(defined(w.log.created.at(-1)), "id");
    const context = w.ctx.session.context;
    w.ctx.session.context = () =>
      Promise.reject(new Error("transcript unavailable"));
    const warn = mock.method(console, "warn", () => undefined);
    const event = {
      id: "evt_failed",
      type: "session.execution.failed",
      created: 1_796_000_000_001,
      data: {
        sessionID,
        error: {
          type: "provider.invalid-request",
          message: "provider refused the request",
        },
      },
    };
    try {
      await workers.onEvent(event);
      expect(w.log.synthetic[0]?.text).toContain(
        "provider refused the request",
      );
      expect(w.log.synthetic[0]?.text).toContain("transcript unavailable");
      expect((await w.store.workerForSession(sessionID))?.state).toBe("failed");
    } finally {
      w.ctx.session.context = context;
      warn.mock.restore();
    }
    defined(w.transcripts[sessionID]).push(
      ...finished("late transcript", "msg_late", "failed"),
    );
    await workers.onEvent(event);
    expect(w.log.synthetic).toHaveLength(1);
  });

  await test("model rejections require specific structured codes, not prose or generic HTTP status", () => {
    const envelope = (code: string) => ({
      body: JSON.stringify({ error: { code } }),
    });
    expect(
      isModelRejection({
        type: "provider.invalid-request",
        status: 404,
        message: "Model not found",
      }),
    ).toBe(false);
    expect(
      isModelRejection({
        type: "provider.invalid-request",
        status: 400,
        response: envelope("model_not_found"),
      }),
    ).toBe(true);
    expect(
      isModelRejection({
        type: "provider.invalid-request",
        status: 503,
        response: envelope("model_not_found"),
      }),
    ).toBe(false);
    expect(
      isModelRejection({
        type: "provider.invalid-request",
        status: 400,
        response: envelope("context_length_exceeded"),
      }),
    ).toBe(false);
    expect(
      isModelRejection({
        type: "provider.invalid-request",
        message: "The model service is unavailable",
      }),
    ).toBe(false);
  });

  await test("a linked worker can record a structured model rejection without rereading the transcript", async () => {
    const w = world("apply");
    w.sessions.set("ses_parent", {
      ...w.sessions.get("ses_parent"),
      model: { providerID: "scripted", id: "retired" },
    });
    const workers = w.workers();
    await workers.spawn(spawnInput({ readOnly: true }), w.context);
    const id = text(defined(w.log.created[0]), "id");
    const worker = defined(await w.store.workerForSession(id));
    w.ctx.session.context = () =>
      Promise.reject(new Error("transcript unavailable"));
    await workers.onEvent({
      id: "evt_failed",
      created: 2,
      type: "session.execution.failed",
      data: {
        sessionID: id,
        error: {
          type: "provider.invalid-request",
          status: 400,
          response: { body: '{"error":{"code":"model_not_found"}}' },
        },
      },
    });
    expect((await w.store.getRun(worker.runID))?.rejectedModels).toEqual([
      "scripted/retired",
    ]);
    expect((await w.store.getWorker(worker.runID, id))?.state).toBe("failed");
  });

  await test("a new worker cannot silently inherit a rejected model from its agent or parent", async () => {
    for (const source of ["agent", "parent"]) {
      const w = world("apply");
      const model = { providerID: "scripted", id: "retired" };
      if (source === "parent")
        w.sessions.set("ses_parent", {
          ...w.sessions.get("ses_parent"),
          model,
        });
      else
        Object.assign(w.ctx.agent, {
          get: () => Promise.resolve({ data: { mode: "subagent", model } }),
        });
      await expect(
        w
          .workers()
          .spawn(
            spawnInput({ readOnly: true, exclude: ["scripted/retired"] }),
            w.context,
          ),
      ).rejects.toThrow("already rejected");
      expect(w.log.created).toEqual([]);
    }
  });

  await test("a round that finished while no process watched is relayed when the next one starts", async () => {
    const w = world("never");
    await w.workers().spawn(spawnInput({ worktree: true }), w.context);
    const worker = text(defined(w.log.created[1]), "id");
    defined(w.transcripts[worker]).push(
      ...finished("done while down", "msg_idle_down"),
    );
    const record = defined(await w.store.workerForSession(worker));
    await w.workers().reconcile([defined(await w.store.getRun(record.runID))]);
    await w.workers().reconcile([defined(await w.store.getRun(record.runID))]);
    expect(w.log.synthetic.map((message) => message.text)).toEqual([
      `<pstack-worker-result session="${worker}" state="idle">\ndone while down\n</pstack-worker-result>`,
    ]);
  });

  await test("a placed child's move round never counts as the worker's, and its brief's round does", async () => {
    const w = world("apply");
    const workers = w.workers();
    const store = w.store;
    const run = await store.createRun("ses_parent");
    const pending: WorkerRecord = {
      id: "ses_placed",
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "placed",
      placement: "worktree",
      linked: true,
      boot: boot(),
      state: "pending",
      created: 1,
      updated: 1,
    };
    await store.putWorker(pending);
    await workers.onEvent({
      id: "evt_a",
      created: 1,
      type: "session.execution.started",
      data: { sessionID: "ses_placed" },
    });
    await workers.onEvent({
      id: "evt_b",
      created: 2,
      type: "session.execution.succeeded",
      data: { sessionID: "ses_placed" },
    });
    expect((await store.workerForSession("ses_placed"))?.state).toBe("pending");
    await store.updateWorker(run.id, "ses_placed", (current) => ({
      ...current,
      state: "running",
    }));
    await workers.onEvent({
      id: "evt_c",
      created: 3,
      type: "session.execution.succeeded",
      data: { sessionID: "ses_placed" },
    });
    expect((await store.workerForSession("ses_placed"))?.state).toBe("idle");
  });

  await test("a native child that finished before spawn returned is recorded as finished, not running", async () => {
    const w = world("apply");
    const context = new FakeToolContext();
    Object.assign(context, w.context, {
      tool: {
        call: (...args: [string, { sessionID: string }]) => {
          const input = args[1];
          w.transcripts[input.sessionID] = [
            { id: "msg_u", type: "user" },
            ...finished("quick", "msg_idle_quick"),
          ];
          return Effect.succeed({
            content: "started",
            metadata: { sessionID: input.sessionID, status: "running" },
          });
        },
      },
    });
    await w.workers().spawn(spawnInput({ readOnly: true }), context);
    expect(
      (await w.store.workerForSession(text(defined(w.log.created[0]), "id")))
        ?.state,
    ).toBe("idle");
  });

  await test("a read-only worker's session denies the OpenCode tools that change state without requesting a permission", async () => {
    const caller = [
      { action: "shell", resource: "*", effect: "ask" },
      { action: "question", resource: "*", effect: "deny" },
    ];
    const judge = world("apply");
    await judge.workers().spawn(spawnInput({ readOnly: true }), judge.context);
    const rules = permissionRules(defined(judge.log.created[0]));
    expect(rules.slice(0, 2)).toEqual(caller);
    // The permission hook never sees these tools. A deny rule on a tool's action removes it, directly and in Code Mode.
    for (const action of [
      "opencode_worktree_create",
      "opencode_session_rename",
      "opencode_session_move",
      "opencode_session_interrupt",
      "opencode_artifact_create",
      "automation_create",
      "browser",
      "cd",
      "machine_unforward",
      "console_watch_watch",
      "console_watch_unwatch",
      "opencode_session_search",
      "opencode_session_read",
    ])
      expect(rules).toContainEqual({ action, resource: "*", effect: "deny" });

    const writer = world("apply");
    await writer
      .workers()
      .spawn(spawnInput({ worktree: true }), writer.context);
    expect(writer.log.created[0]?.["permissions"]).toEqual(caller);
  });

  await test("a refused native subagent call reaches OpenCode as the same error, so a plain rejection still ends the step", async () => {
    const w = world("apply");
    // OpenCode recognizes a plain rejection by this object, not by its message.
    const declined = Object.assign(
      new Error("The user rejected this tool call."),
      { _tag: "Permission.DeclinedError" },
    );
    const context = new FakeToolContext();
    Object.assign(context, w.context, {
      tool: { call: () => Effect.die(declined) },
    });
    const outcome = await w
      .workers()
      .spawn(spawnInput({ readOnly: true }), context)
      .then(
        () => "resolved",
        (error: unknown) => error,
      );
    expect(outcome).toBe(declined);
  });

  await test("the next process removes a spawn an earlier one cut short before the brief, and leaves one in flight alone", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    const base = {
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "d",
      placement: "worktree" as const,
      linked: true,
      created: 1,
      updated: 1,
    };
    w.sessions.set("ses_orphan", {
      id: "ses_orphan",
      projectID: "prj",
      parentID: "ses_parent",
      location: { directory: project },
    });
    w.sessions.set("ses_inflight", {
      id: "ses_inflight",
      projectID: "prj",
      parentID: "ses_parent",
      location: { directory: project },
    });
    w.transcripts["ses_orphan"] = [];
    w.transcripts["ses_inflight"] = [];
    await w.store.putWorker({
      ...base,
      id: "ses_orphan",
      state: "placed",
      boot: "earlier-process",
      createdWorktree: true,
      directory: path.join(root, "orphan-wt"),
    });
    await w.store.putWorker({
      ...base,
      id: "ses_inflight",
      state: "pending",
      boot: boot(),
    });
    await w.store.putWorker({
      ...base,
      id: "ses_gone",
      state: "running",
      boot: "earlier-process",
    });
    await w.workers().reconcile([run]);
    expect(w.log.removed).toEqual(["ses_orphan"]);
    expect(w.log.worktreesRemoved).toEqual([path.join(root, "orphan-wt")]);
    expect(await w.store.workerForSession("ses_orphan")).toMatchObject({
      state: "removed",
      reason: "its spawn was interrupted before the brief",
    });
    expect((await w.store.workerForSession("ses_inflight"))?.state).toBe(
      "pending",
    );
    expect(await w.store.workerForSession("ses_gone")).toMatchObject({
      state: "lost",
      reason: "its session is gone",
    });
  });

  await test("a transient lookup failure keeps an interrupted spawn for the next start instead of orphaning its worktree", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    w.sessions.set("ses_cut", {
      id: "ses_cut",
      projectID: "prj",
      parentID: "ses_parent",
      location: { directory: project },
    });
    w.transcripts["ses_cut"] = [];
    await w.store.putWorker({
      id: "ses_cut",
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "d",
      placement: "worktree",
      linked: true,
      state: "placed",
      boot: "earlier-process",
      createdWorktree: true,
      directory: path.join(root, "cut-wt"),
      created: 1,
      updated: 1,
    });
    const get = w.ctx.session.get;
    Object.assign(w.ctx.session, {
      get: (input: { sessionID: string }) => {
        if (input.sessionID === "ses_parent")
          return Promise.reject(new Error("storage busy"));
        return get(input);
      },
    });
    const warn = mock.method(console, "warn", () => undefined);
    try {
      await w.workers().reconcile([run]);
    } finally {
      w.ctx.session.get = get;
      warn.mock.restore();
    }
    expect((await w.store.workerForSession("ses_cut"))?.state).toBe("placed");
    expect(w.log.removed).toEqual([]);
    expect(w.log.worktreesRemoved).toEqual([]);

    await w.workers().reconcile([run]);
    expect(w.log.removed).toEqual(["ses_cut"]);
    expect(w.log.worktreesRemoved).toEqual([path.join(root, "cut-wt")]);
    expect((await w.store.workerForSession("ses_cut"))?.state).toBe("removed");
  });

  await test("an interrupted spawn whose worktree cannot be removed stays recorded for the next start instead of being marked removed", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    w.sessions.set("ses_busy", {
      id: "ses_busy",
      projectID: "prj",
      parentID: "ses_parent",
      location: { directory: project },
    });
    w.transcripts["ses_busy"] = [];
    await w.store.putWorker({
      id: "ses_busy",
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "d",
      placement: "worktree",
      linked: true,
      state: "placed",
      boot: "earlier-process",
      createdWorktree: true,
      directory: path.join(root, "busy-wt"),
      created: 1,
      updated: 1,
    });
    const remove = w.ctx.worktree.remove;
    Object.assign(w.ctx.worktree, {
      remove: () => Promise.reject(new Error("worktree busy")),
    });
    const warn = mock.method(console, "warn", () => undefined);
    try {
      await w.workers().reconcile([run]);
      expect(warn.mock.callCount()).toBe(1);
      expect(warn.mock.calls[0]?.arguments[1]).toMatchObject({
        message: "worktree busy",
      });
    } finally {
      warn.mock.restore();
      Object.assign(w.ctx.worktree, { remove });
    }
    expect((await w.store.workerForSession("ses_busy"))?.state).toBe("placed");
    expect(w.log.removed).toEqual([]);

    await w.workers().reconcile([run]);
    expect(w.log.worktreesRemoved).toEqual([path.join(root, "busy-wt")]);
    expect(w.log.removed).toEqual(["ses_busy"]);
    expect((await w.store.workerForSession("ses_busy"))?.state).toBe("removed");
  });

  await test("a crash before the checkout's directory was recorded is cleaned up by the worker's name, and nothing else is touched", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    const intent = (id: string) => ({
      id,
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "d",
      placement: "worktree" as const,
      linked: true,
      projectID: "prj",
      createdWorktree: true,
      state: "pending" as const,
      boot: "earlier-process",
      created: 1,
      updated: 1,
    });
    const ours = path.join(root, "pstack-abcdefghijklmn");
    w.log.listed.push(
      project,
      ours,
      path.join(root, "pstack-zzzzzzzzzzzzzz"),
      path.join(root, "abcdefghijklmn"),
      path.join(root, "pstack-abcdefghijklmn-2"),
    );
    await w.store.putWorker(intent("ses_AbCdEfGhIjKlMn"));
    await w.store.putWorker(intent("ses_NeverCreated001"));
    await w.workers().reconcile([run]);
    expect(w.log.worktreesRemoved).toEqual([ours]);
    expect(await w.store.workerForSession("ses_AbCdEfGhIjKlMn")).toMatchObject({
      state: "removed",
    });
    expect(await w.store.workerForSession("ses_NeverCreated001")).toMatchObject(
      { state: "removed" },
    );
  });

  await test("a worker whose checkout cannot be looked up stays recorded and is retried on the next start", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    await w.store.putWorker({
      id: "ses_AbCdEfGhIjKlMn",
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "d",
      placement: "worktree",
      linked: true,
      projectID: "prj",
      createdWorktree: true,
      state: "pending",
      boot: "earlier-process",
      created: 1,
      updated: 1,
    });
    const ours = path.join(root, "pstack-abcdefghijklmn");
    const list = w.ctx.worktree.list;
    Object.assign(w.ctx.worktree, {
      list: () => Promise.reject(new Error("listing unavailable")),
    });
    const warn = mock.method(console, "warn", () => undefined);
    try {
      await w.workers().reconcile([run]);
    } finally {
      warn.mock.restore();
      Object.assign(w.ctx.worktree, { list });
    }
    expect((await w.store.workerForSession("ses_AbCdEfGhIjKlMn"))?.state).toBe(
      "pending",
    );
    expect(w.log.worktreesRemoved).toEqual([]);

    w.log.listed.push(ours);
    await w.workers().reconcile([run]);
    expect(w.log.worktreesRemoved).toEqual([ours]);
    expect((await w.store.workerForSession("ses_AbCdEfGhIjKlMn"))?.state).toBe(
      "removed",
    );
  });

  await test("a remote spawn cut short before its directory was recorded is cleaned up by the worker's name on the host", async () => {
    const w = world("apply");
    const worktreesRemoved: string[] = [];
    const spy = mockRemoteClient(() => ({
      session: { remove: () => Promise.resolve() },
      worktree: {
        list: ({ projectID }: { projectID: string }) =>
          Promise.resolve(
            projectID === "prj_remote"
              ? [
                  { directory: "/srv/box" },
                  { directory: "/srv/box-wt/pstack-abcdefghijklmn" },
                  { directory: "/srv/box-wt/pstack-zzzzzzzzzzzzzz" },
                ]
              : [],
          ),
        remove: ({ directory }: { directory: string }) => {
          worktreesRemoved.push(directory);
          return Promise.resolve();
        },
      },
    }));
    try {
      const run = await w.store.createRun("ses_parent");
      await w.store.putWorker({
        id: "ses_AbCdEfGhIjKlMn",
        runID: run.id,
        parentID: "ses_parent",
        agent: "general",
        description: "d",
        placement: "host",
        linked: false,
        host: { name: "box", url: "https://box.invalid" },
        projectID: "prj_remote",
        createdWorktree: true,
        state: "pending",
        boot: "earlier-process",
        created: 1,
        updated: 1,
      });
      const workers = new Workers(w.ctx, {
        store: w.store,
        options: {
          hosts: [
            { name: "box", url: "https://box.invalid", directory: "/srv/box" },
          ],
          subagentDepth: 2,
        },
        ensureRun: (sessionID) => w.store.createRun(sessionID),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await w.ctx.agent.get({ agentID: args[1] })).data,
          models: await w.ctx.model.list(),
        }),
      });
      await workers.reconcile([run]);
      expect(worktreesRemoved).toEqual(["/srv/box-wt/pstack-abcdefghijklmn"]);
      expect(
        await w.store.workerForSession("ses_AbCdEfGhIjKlMn"),
      ).toMatchObject({ state: "removed" });
    } finally {
      spy.mock.restore();
    }
  });

  await test("a remote worker whose host is no longer configured is reported without stopping the reconciliation of the others", async () => {
    const w = world("apply");
    const run = await w.store.createRun("ses_parent");
    const base = {
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "d",
      created: 1,
      updated: 1,
    } as const;
    await w.store.putWorker({
      ...base,
      id: "ses_a_remote",
      placement: "host",
      linked: false,
      host: { name: "retired", url: "https://retired.invalid" },
      directory: "/srv/retired",
      state: "running",
    });
    await w.store.putWorker({
      ...base,
      id: "ses_b_gone",
      placement: "here",
      linked: true,
      state: "running",
    });
    const warn = mock.method(console, "warn", () => undefined);
    try {
      await w.workers().reconcile([run]);
      expect(
        warn.mock.calls.some(
          (call) =>
            String(call.arguments[0]).includes("ses_a_remote") &&
            String(call.arguments[1]).includes("no longer configured"),
        ),
      ).toBe(true);
    } finally {
      warn.mock.restore();
    }
    expect(await w.store.workerForSession("ses_b_gone")).toMatchObject({
      state: "lost",
      reason: "its session is gone",
    });
  });

  await test("the next process removes a remote spawn an earlier one cut short, and retries when the host refuses", async () => {
    const w = world("apply");
    const removed: string[] = [];
    const worktreesRemoved: string[] = [];
    let hostDown = true;
    const spy = mockRemoteClient(() => ({
      session: {
        remove: ({ sessionID }: { sessionID: string }) => {
          if (hostDown) return Promise.reject(new Error("host unreachable"));
          removed.push(sessionID);
          return Promise.resolve();
        },
      },
      worktree: {
        remove: ({ directory }: { directory: string }) => {
          worktreesRemoved.push(directory);
          return Promise.resolve();
        },
      },
    }));
    const warn = mock.method(console, "warn", () => undefined);
    try {
      const run = await w.store.createRun("ses_parent");
      await w.store.putWorker({
        id: "ses_remote_cut",
        runID: run.id,
        parentID: "ses_parent",
        agent: "general",
        description: "d",
        placement: "host",
        linked: false,
        host: { name: "box", url: "https://box.invalid" },
        directory: "/srv/box-wt",
        projectID: "prj_remote",
        createdWorktree: true,
        state: "pending",
        boot: "earlier-process",
        created: 1,
        updated: 1,
      });
      const workers = new Workers(w.ctx, {
        store: w.store,
        options: {
          hosts: [
            { name: "box", url: "https://box.invalid", directory: "/srv/box" },
          ],
          subagentDepth: 2,
        },
        ensureRun: (sessionID) => w.store.createRun(sessionID),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await w.ctx.agent.get({ agentID: args[1] })).data,
          models: await w.ctx.model.list(),
        }),
      });
      await workers.reconcile([run]);
      expect((await w.store.workerForSession("ses_remote_cut"))?.state).toBe(
        "pending",
      );

      hostDown = false;
      await workers.reconcile([run]);
      expect(removed).toEqual(["ses_remote_cut"]);
      expect(worktreesRemoved).toEqual(["/srv/box-wt"]);
      expect(await w.store.workerForSession("ses_remote_cut")).toMatchObject({
        state: "removed",
        reason: "its spawn was interrupted before the brief",
      });
    } finally {
      spy.mock.restore();
      warn.mock.restore();
    }
  });

  await test("a native child whose session or transcript cannot be read after spawn is reported as unconfirmed, not silently running", async () => {
    const w = world("apply");
    const { context, get } = w.ctx.session;
    const fakeContext = new FakeToolContext();
    Object.assign(fakeContext, w.context, {
      tool: {
        call: (...args: [string, { sessionID: string }]) => {
          const input = args[1];
          w.ctx.session.context = () =>
            Promise.reject(new Error("transcript store offline"));
          Object.assign(w.ctx.session, {
            get: (request: { sessionID: string }) => {
              if (request.sessionID === input.sessionID)
                return Promise.reject(new Error("session store offline"));
              return get(request);
            },
          });
          return Effect.succeed({
            content: "started",
            metadata: { sessionID: input.sessionID, status: "running" },
          });
        },
      },
    });
    const result = await w
      .workers()
      .spawn(spawnInput({ readOnly: true }), fakeContext);
    Object.assign(w.ctx.session, { context, get });
    expect(contentOf(result)).toContain("transcript store offline");
    expect(contentOf(result)).toContain("recorded as running");
    expect(contentOf(result)).toContain(
      "confirm its model (session store offline)",
    );
  });

  await test("a finished round is the first idle after the newest prompt, with the reply before it", () => {
    const moveOnly: TranscriptMessage[] = [
      { id: "m1", type: "location-switched" },
      { id: "m2", type: "idle", outcome: "succeeded", time: { created: 1 } },
    ];
    expect(finishedRound(moveOnly)).toBeUndefined();
    const running: TranscriptMessage[] = [
      ...moveOnly,
      { id: "m3", type: "user" },
      {
        id: "m4",
        type: "assistant",
        content: [{ type: "text", text: "working" }],
      },
    ];
    expect(finishedRound(running)).toBeUndefined();
    const done: TranscriptMessage[] = [
      ...running,
      { id: "m5", type: "idle", outcome: "succeeded", time: { created: 5 } },
      { id: "m6", type: "idle", outcome: "succeeded", time: { created: 6 } },
    ];
    expect(finishedRound(done)).toEqual({
      id: "m5",
      created: 5,
      state: "idle",
      reply: "working",
    });
    const interrupted: TranscriptMessage[] = [
      ...done,
      { id: "m7", type: "synthetic" },
      { id: "m8", type: "idle", outcome: "interrupted", time: { created: 8 } },
    ];
    expect(finishedRound(interrupted)).toEqual({
      id: "m8",
      created: 8,
      state: "interrupted",
      reply: "",
    });
  });

  await test("checkout resolves relative revisions once in the parent checkout when creating a worktree", async () => {
    const repo = path.join(root, "relative-rev-repo");
    await mkdir(repo);
    await writeFile(path.join(repo, "file.txt"), "one\n");
    await git(repo, "init", "-q", "-b", "main");
    const commit = async (content: string, message: string) => {
      await writeFile(path.join(repo, "file.txt"), content);
      await git(
        repo,
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "user.name=t",
        "add",
        ".",
      );
      await git(
        repo,
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        message,
      );
      return git(repo, "rev-parse", "HEAD");
    };
    const c1 = await commit("one\n", "one");
    const c2 = await commit("two\n", "two");
    const c3 = await commit("three\n", "three");
    expect(c1).not.toBe(c2);
    expect(c2).not.toBe(c3);

    const w = world("apply");
    w.sessions.set("ses_parent", {
      id: "ses_parent",
      projectID: "prj",
      location: { directory: repo },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    });
    const origWorktreeCreate = w.ctx.worktree.create;
    w.ctx.worktree.create = async (input, options) => {
      if (input.branch === undefined) return origWorktreeCreate(input, options);
      const directory = path.join(root, `wt-rel-${String(++worktrees)}`);
      await git(
        repo,
        "worktree",
        "add",
        "-q",
        "--detach",
        directory,
        input.branch,
      );
      return { directory };
    };
    const result = await w
      .workers()
      .spawn(spawnInput({ worktree: true, ref: "HEAD~1" }), w.context);
    expect(metadataOf(result)["sha"]).toBe(c2);
    expect(
      await git(String(metadataOf(result)["directory"]), "rev-parse", "HEAD"),
    ).toBe(c2);
  });

  const mockRemoteClient = (factory: (host: HostOption) => unknown) =>
    mock.getter(
      OpenCode,
      "make",
      () => (options: { readonly baseUrl: string }) => {
        const url = options.baseUrl;
        return factory({ name: url, url, directory: "" });
      },
    );

  await test("completing a run holds idle remote workers recursively without prompting idle sessions", async () => {
    const w = world("apply");
    const interrupts: { sessionID: string; resume?: boolean }[] = [];
    const remoteControls: Record<string, unknown>[] = [];
    Object.assign(w.ctx.session, {
      interrupt: (input: { sessionID: string; resume?: boolean }) => {
        interrupts.push(input);
        return Promise.resolve();
      },
    });

    const fakeRemoteClient = (hostUrl: string) => ({
      session: {
        interrupt: (input: { sessionID: string; resume?: boolean }) => {
          interrupts.push(input);
          return Promise.resolve();
        },
        synthetic: (input: { sessionID: string; text: string }) => {
          w.log.synthetic.push(input);
          return Promise.resolve();
        },
      },
      experimental: {
        job: {
          list: () => Promise.resolve([]),
          cancel: () => Promise.resolve(undefined),
        },
      },
      rpc: () => ({
        controlWorker: (input: Record<string, unknown>) => {
          remoteControls.push({ hostUrl, ...input });
          return Promise.resolve({ failures: [] });
        },
      }),
    });

    const spy = mockRemoteClient((host) => fakeRemoteClient(host.url));
    try {
      const run = await w.store.createRun("ses_parent");
      const base = {
        runID: run.id,
        parentID: "ses_parent",
        agent: "general",
        description: "worker",
        linked: false,
        created: 1,
        updated: 1,
      };
      await w.store.putWorker({
        ...base,
        id: "ses_local_run",
        placement: "here",
        state: "running",
      });
      await w.store.putWorker({
        ...base,
        id: "ses_local_idle",
        placement: "here",
        state: "idle",
      });
      await w.store.putWorker({
        ...base,
        id: "ses_remote_idle",
        placement: "host",
        host: { name: "box", url: "https://box.invalid" },
        directory: "/srv/box",
        state: "idle",
      });
      Object.assign(w.ctx.session, {
        list: () => Promise.resolve({ data: [], cursor: { next: null } }),
      });

      const workers = new Workers(w.ctx, {
        store: w.store,
        options: {
          hosts: [
            { name: "box", url: "https://box.invalid", directory: "/srv/box" },
            {
              name: "leaf",
              url: "https://leaf.invalid",
              directory: "/srv/leaf",
            },
          ],
          subagentDepth: 3,
        },
        ensureRun: () => Promise.resolve(run),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await w.ctx.agent.get({ agentID: args[1] })).data,
          models: await w.ctx.model.list(),
        }),
      });

      const paused = defined(
        await w.store.updateRun(run.id, (r) => ({
          ...r,
          status: "paused",
        })),
      );
      await workers.interruptRunning(paused);
      expect(remoteControls).toEqual([]);
      expect(interrupts).toEqual([
        { sessionID: "ses_local_run", resume: false },
      ]);

      interrupts.length = 0;
      const completed = defined(
        await w.store.updateRun(run.id, (r) => ({
          ...r,
          status: "complete",
        })),
      );
      await workers.interruptRunning(completed);
      expect(interrupts).toEqual([
        { sessionID: "ses_local_run", resume: false },
      ]);
      expect(w.log.synthetic).toEqual([]);
      expect(remoteControls).toEqual([
        {
          hostUrl: "https://box.invalid",
          sessionID: "ses_remote_idle",
          runID: run.id,
          action: "hold",
          notice: "",
        },
      ]);

      remoteControls.length = 0;
      interrupts.length = 0;
      const hostWorld = world("apply");
      Object.assign(hostWorld.ctx, { location: { directory: "/srv/box" } });
      Object.assign(hostWorld.ctx.session, {
        interrupt: (input: { sessionID: string; resume?: boolean }) => {
          interrupts.push(input);
          return Promise.resolve();
        },
        list: () => Promise.resolve({ data: [], cursor: { next: null } }),
      });
      hostWorld.sessions.set("ses_remote_idle", {
        id: "ses_remote_idle",
        projectID: "prj",
        location: { directory: "/srv/box" },
        metadata: {
          pstack: {
            runID: run.id,
            parentID: "ses_parent",
            remote: true,
            readOnly: false,
          },
        },
      });
      await hostWorld.store.putWorker({
        id: "ses_nested_remote",
        runID: run.id,
        parentID: "ses_remote_idle",
        agent: "general",
        description: "nested",
        placement: "host",
        linked: false,
        host: { name: "leaf", url: "https://leaf.invalid" },
        directory: "/srv/leaf",
        state: "idle",
        created: 1,
        updated: 1,
      });
      const hostWorkers = new Workers(hostWorld.ctx, {
        store: hostWorld.store,
        options: {
          hosts: [
            {
              name: "leaf",
              url: "https://leaf.invalid",
              directory: "/srv/leaf",
            },
          ],
          subagentDepth: 3,
        },
        ensureRun: () => Promise.resolve(completed),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await hostWorld.ctx.agent.get({ agentID: args[1] })).data,
          models: await hostWorld.ctx.model.list(),
        }),
      });
      await hostWorkers.controlHostedWorker(
        {
          sessionID: "ses_remote_idle",
          runID: run.id,
          action: "hold",
          notice: "",
        },
        signal,
      );
      expect(await hostWorld.store.workerHold("ses_remote_idle")).toEqual({
        held: true,
      });
      expect(hostWorld.log.synthetic).toEqual([]);
      expect(remoteControls).toEqual([
        {
          hostUrl: "https://leaf.invalid",
          sessionID: "ses_nested_remote",
          runID: run.id,
          action: "hold",
          notice: "",
        },
      ]);
    } finally {
      spy.mock.restore();
    }
  });

  await test("watchRemote bounds waits on an existing watch and honors cancellation", async () => {
    const w = world("apply");
    let streamAborted = false;
    const spy = mockRemoteClient(() => ({
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => ({
          async next() {
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                streamAborted = true;
                resolve();
                return;
              }
              signal.addEventListener(
                "abort",
                () => {
                  streamAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            return { done: true as const, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        }),
      },
    }));
    try {
      const run = await w.store.createRun("ses_parent");
      const worker: WorkerRecord = {
        id: "ses_watch_remote",
        runID: run.id,
        parentID: "ses_parent",
        agent: "general",
        description: "watched",
        placement: "host",
        linked: false,
        host: { name: "box", url: "https://box.invalid" },
        directory: "/srv/box",
        state: "running",
        created: 1,
        updated: 1,
      };
      await w.store.putWorker(worker);

      const shortWatch = new Workers(w.ctx, {
        store: w.store,
        options: {
          hosts: [
            { name: "box", url: "https://box.invalid", directory: "/srv/box" },
          ],
          subagentDepth: 2,
        },
        ensureRun: () => Promise.resolve(run),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await w.ctx.agent.get({ agentID: args[1] })).data,
          models: await w.ctx.model.list(),
        }),
        watchTimeout: 40,
      });
      try {
        await Promise.race([
          shortWatch.watchRemote(worker),
          timeout(400, "first watch timed out"),
        ]);
        await Promise.race([
          shortWatch.watchRemote(worker),
          timeout(400, "existing watch timed out"),
        ]);
        const acExisting = new AbortController();
        setTimeout(() => {
          acExisting.abort(new Error("cancelled existing watch wait"));
        }, 15);
        await expect(
          Promise.race([
            shortWatch.watchRemote(worker, acExisting.signal),
            timeout(400, "existing cancellation ignored"),
          ]),
        ).rejects.toThrow("cancelled existing watch wait");
        expect(streamAborted).toBe(false);

        const cancelWatch = new Workers(w.ctx, {
          store: w.store,
          options: {
            hosts: [
              {
                name: "box",
                url: "https://box.invalid",
                directory: "/srv/box",
              },
            ],
            subagentDepth: 2,
          },
          ensureRun: () => Promise.resolve(run),
          location: async (...args: [string, string, AbortSignal]) => ({
            agent: (await w.ctx.agent.get({ agentID: args[1] })).data,
            models: await w.ctx.model.list(),
          }),
          watchTimeout: 5_000,
        });
        try {
          const ac2 = new AbortController();
          setTimeout(() => {
            ac2.abort(new Error("caller cancelled watch"));
          }, 15);
          await expect(
            Promise.race([
              cancelWatch.watchRemote(worker, ac2.signal),
              timeout(400, "cancellation ignored"),
            ]),
          ).rejects.toThrow("caller cancelled watch");
          expect(streamAborted).toBe(false);
        } finally {
          cancelWatch.dispose();
        }
      } finally {
        shortWatch.dispose();
      }
    } finally {
      spy.mock.restore();
    }
  });

  await test("followUpUnlinked surfaces descendant resume failures before admitting prompt and restores holds", async () => {
    const parent = world("apply");
    const hostA = world("apply");
    Object.assign(hostA.ctx, { location: { directory: "/srv/hostA" } });
    Object.assign(hostA.ctx.session, {
      list: () => Promise.resolve({ data: [], cursor: { next: null } }),
    });

    const run = await parent.store.createRun("ses_parent");
    const remoteWorker: WorkerRecord = {
      id: "ses_remote",
      runID: run.id,
      parentID: "ses_parent",
      agent: "general",
      description: "remote worker",
      placement: "host",
      linked: false,
      host: { name: "hostA", url: "https://host-a.invalid" },
      directory: "/srv/hostA",
      state: "idle",
      created: 1,
      updated: 1,
    };
    await parent.store.putWorker(remoteWorker);

    hostA.sessions.set("ses_remote", {
      id: "ses_remote",
      projectID: "prj",
      location: { directory: "/srv/hostA" },
      metadata: {
        pstack: {
          runID: run.id,
          parentID: "ses_parent",
          remote: true,
          readOnly: false,
        },
      },
    });
    await hostA.store.putWorkerHold("ses_remote", true);
    await hostA.store.putWorker({
      id: "ses_ok_child",
      runID: run.id,
      parentID: "ses_remote",
      agent: "general",
      description: "ok child",
      placement: "host",
      linked: false,
      host: { name: "hostB", url: "https://host-b.invalid" },
      directory: "/srv/hostB",
      state: "idle",
      created: 1,
      updated: 1,
    });
    await hostA.store.putWorker({
      id: "ses_bad_child",
      runID: run.id,
      parentID: "ses_remote",
      agent: "general",
      description: "bad child",
      placement: "host",
      linked: false,
      host: { name: "hostC", url: "https://host-c.invalid" },
      directory: "/srv/hostC",
      state: "idle",
      created: 1,
      updated: 1,
    });

    const hostAWorkers = new Workers(hostA.ctx, {
      store: hostA.store,
      options: {
        hosts: [
          {
            name: "hostB",
            url: "https://host-b.invalid",
            directory: "/srv/hostB",
          },
          {
            name: "hostC",
            url: "https://host-c.invalid",
            directory: "/srv/hostC",
          },
        ],
        subagentDepth: 3,
      },
      ensureRun: () => Promise.resolve(run),
      location: async (...args: [string, string, AbortSignal]) => ({
        agent: (await hostA.ctx.agent.get({ agentID: args[1] })).data,
        models: await hostA.ctx.model.list(),
      }),
    });
    const parentWorkers = new Workers(parent.ctx, {
      store: parent.store,
      options: {
        hosts: [
          {
            name: "hostA",
            url: "https://host-a.invalid",
            directory: "/srv/hostA",
          },
        ],
        subagentDepth: 3,
      },
      ensureRun: () => Promise.resolve(run),
      location: async (...args: [string, string, AbortSignal]) => ({
        agent: (await parent.ctx.agent.get({ agentID: args[1] })).data,
        models: await parent.ctx.model.list(),
      }),
    });

    const promptedRemote: string[] = [];
    const hostBControls: string[] = [];
    const spy = mockRemoteClient((host) => {
      if (host.url === "https://host-a.invalid") {
        return {
          event: {
            subscribe: () => ({
              *[Symbol.asyncIterator]() {
                yield { type: "server.connected" };
              },
            }),
          },
          session: {
            context: () => Promise.resolve([]),
            get: () => Promise.resolve(hostA.sessions.get("ses_remote")),
            prompt: ({ sessionID }: { sessionID: string }) => {
              promptedRemote.push(sessionID);
              return Promise.resolve();
            },
          },
          rpc: () => ({
            controlWorker: (input: {
              sessionID: string;
              runID: string;
              action: "hold" | "resume";
              notice?: string;
            }) => hostAWorkers.controlHostedWorker(input, signal),
          }),
        };
      }
      if (host.url === "https://host-b.invalid") {
        return {
          rpc: () => ({
            controlWorker: (input: { action: string }) => {
              hostBControls.push(input.action);
              return Promise.resolve({ failures: [] });
            },
          }),
        };
      }
      return {
        rpc: () => ({
          controlWorker: () =>
            Promise.resolve({
              failures: ["ses_grandchild: unreachable"],
            }),
        }),
      };
    });

    try {
      await expect(
        parentWorkers.spawn(
          spawnInput({ sessionID: "ses_remote", prompt: "never admitted" }),
          parent.context,
        ),
      ).rejects.toThrow("ses_grandchild: unreachable");
      expect(promptedRemote).toEqual([]);
      expect((await parent.store.workerForSession("ses_remote"))?.state).toBe(
        "idle",
      );
      expect(await hostA.store.workerHold("ses_remote")).toEqual({
        held: true,
      });
      expect(hostBControls).toEqual(["resume", "hold"]);

      await hostA.store.putWorkerHold("ses_remote", false);
      await expect(
        parentWorkers.spawn(
          spawnInput({
            sessionID: "ses_remote",
            prompt: "still never admitted",
          }),
          parent.context,
        ),
      ).rejects.toThrow("ses_grandchild: unreachable");
      expect(promptedRemote).toEqual([]);
      expect(await hostA.store.workerHold("ses_remote")).toEqual({
        held: false,
      });
    } finally {
      parentWorkers.dispose();
      hostAWorkers.dispose();
      spy.mock.restore();
    }
  });

  await test("spawnOnHost reports cleanup failures for private ref and verification session without masking primary error", async () => {
    const repo = path.join(root, "remote-cleanup-repo");
    await mkdir(repo);
    await writeFile(path.join(repo, "README.md"), "remote\n");
    await git(repo, "init", "-q", "-b", "main");
    await git(
      repo,
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=t",
      "add",
      ".",
    );
    await git(
      repo,
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "init",
    );
    await git(
      repo,
      "remote",
      "add",
      "origin",
      "https://example.invalid/org/repo.git",
    );
    const sha = await git(repo, "rev-parse", "HEAD");

    let mode: "sha-mismatch" | "worktree-fail" | "cleanup-only" =
      "sha-mismatch";
    let worktreeRemoveFails = false;
    const removedWorktrees: string[] = [];
    const commands: string[] = [];
    const w = world("apply");
    w.sessions.set("ses_parent", {
      id: "ses_parent",
      projectID: "prj",
      location: { directory: repo },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    });

    const shellOutputs = new Map<
      string,
      { id: string; type: string; exit: number; output?: { output: string } }[]
    >();
    const spy = mockRemoteClient(() => ({
      server: { info: () => Promise.resolve({ version: "2.4.3" }) },
      location: {
        get: () =>
          Promise.resolve({
            project: { id: "prj_remote" },
            directory: "/srv/host",
          }),
      },
      session: {
        create: ({ id }: { id: string }) => {
          shellOutputs.set(id, []);
          return Promise.resolve({ id });
        },
        shell: ({
          sessionID,
          id,
          command,
        }: {
          sessionID: string;
          id: string;
          command: string;
        }) => {
          const list = shellOutputs.get(sessionID) ?? [];
          commands.push(command);
          if (command.includes("git remote -v")) {
            list.push({
              id,
              type: "shell",
              exit: 0,
              output: {
                output:
                  "origin\thttps://example.invalid/org/repo.git (fetch)\n",
              },
            });
          } else if (command.includes("git fetch")) {
            list.push({
              id,
              type: "shell",
              exit: 0,
              output: {
                output: mode === "sha-mismatch" ? "b".repeat(40) : sha,
              },
            });
          } else if (command.includes("git update-ref -d")) {
            list.push({
              id,
              type: "shell",
              exit: 1,
              output: { output: "cannot lock ref" },
            });
          } else {
            list.push({ id, type: "shell", exit: 0, output: { output: "" } });
          }
          return Promise.resolve();
        },
        context: ({ sessionID }: { sessionID: string }) =>
          Promise.resolve(shellOutputs.get(sessionID) ?? []),
        remove: ({ sessionID }: { sessionID: string }) => {
          if (mode === "sha-mismatch" || mode === "cleanup-only")
            return Promise.reject(new Error(`session ${sessionID} locked`));
          return Promise.resolve();
        },
      },
      worktree: {
        create: () => {
          if (mode === "worktree-fail")
            return Promise.reject(new Error("disk full"));
          return Promise.resolve({ directory: "/srv/host-wt-1" });
        },
        list: () => Promise.resolve([]),
        remove: ({ directory }: { directory: string }) => {
          if (worktreeRemoveFails)
            return Promise.reject(new Error("worktree busy"));
          removedWorktrees.push(directory);
          return Promise.resolve();
        },
      },
      rpc: () => ({
        identity: () =>
          Promise.resolve({ ...release, workerRules: "/srv/worker.md" }),
      }),
    }));

    try {
      const hostedContext = new FakeContext();
      Object.assign(hostedContext, w.ctx, { app: { version: "2.4.3" } });
      const workers = new Workers(hostedContext, {
        store: w.store,
        options: {
          hosts: [
            {
              name: "box",
              url: "https://box.invalid",
              directory: "/srv/host",
            },
          ],
          subagentDepth: 2,
        },
        ensureRun: (sessionID) => w.store.createRun(sessionID),
        location: async (...args: [string, string, AbortSignal]) => ({
          agent: (await w.ctx.agent.get({ agentID: args[1] })).data,
          models: await w.ctx.model.list(),
        }),
      });

      mode = "sha-mismatch";
      const shaErr = await workers
        .spawn(spawnInput({ host: "box", ref: "main", sha }), w.context)
        .then(
          () => undefined,
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
      expect(shaErr).toContain(`expected ${sha}`);
      expect(shaErr).toContain("refs/pstack/placements/");
      expect(shaErr).toContain("locked");

      mode = "worktree-fail";
      const wtErr = await workers
        .spawn(spawnInput({ host: "box", ref: "main", sha }), w.context)
        .then(
          () => undefined,
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
      expect(wtErr).toContain("disk full");
      expect(wtErr).toContain("refs/pstack/placements/");

      mode = "cleanup-only";
      const cleanupErr = await workers
        .spawn(spawnInput({ host: "box", ref: "main", sha }), w.context)
        .then(
          () => undefined,
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
      expect(cleanupErr).toContain("refs/pstack/placements/");
      expect(cleanupErr).toContain("locked");
      expect(removedWorktrees).toEqual(["/srv/host-wt-1"]);

      worktreeRemoveFails = true;
      const worktreeErr = await workers
        .spawn(spawnInput({ host: "box", ref: "main", sha }), w.context)
        .then(
          () => undefined,
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
      expect(worktreeErr).toContain("worktree busy");

      await git(repo, "tag", "v1.0");
      mode = "sha-mismatch";
      commands.length = 0;
      await workers
        .spawn(spawnInput({ host: "box", ref: "v1.0", sha }), w.context)
        .catch(() => undefined);
      expect(
        commands.find((command) => command.includes("git fetch")),
      ).toContain("'refs/tags/v1.0:");
    } finally {
      spy.mock.restore();
    }
  });
});
