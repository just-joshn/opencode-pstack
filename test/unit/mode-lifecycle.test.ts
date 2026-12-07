import { test } from "node:test";
import { expect } from "expect";
import { Message } from "@opencode/ai";
import {
  Agent,
  Model,
  Provider,
  Session,
  SessionMessage,
  Skill,
} from "@opencode/schema";
import type {
  SessionContext,
  SessionPrompt,
} from "@opencode/plugin/promise/session";
import {
  MODE_ENTRY,
  MODE_SKILL,
  MODELS_ENTRY,
  ModeController,
} from "../../plugins/pstack/src/mode.ts";
import {
  SkillUnavailableError,
  type CommandInput,
} from "../../plugins/pstack/src/resources.ts";
import {
  RunStore,
  type RunRecord,
} from "../../plugins/pstack/src/run-state.ts";
import { fakeCtx, MemoryStorage } from "./fakes.ts";
import { sessionNotFound } from "./recording-context.ts";

interface EntryCall {
  readonly op: "put" | "remove";
  readonly sessionID: string;
  readonly key: string;
  readonly value?: string;
}

interface PromptCall {
  readonly sessionID: string;
  readonly text: string;
  readonly skills?: readonly { readonly id: string }[];
  readonly metadata?: unknown;
  readonly delivery?: string;
}

interface HarnessOptions {
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly sessions?: Record<
    string,
    { parentID?: string; fork?: { sessionID: string } }
  >;
  readonly promptError?: Error;
  readonly onPrompt?: () => Promise<void>;
  readonly paused?: () => Promise<readonly string[]>;
  readonly putError?: (sessionID: string) => Error | undefined;
  readonly removeError?: (sessionID: string, key: string) => Error | undefined;
}

function harness(options: HarnessOptions = {}) {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const entries: EntryCall[] = [];
  const prompts: PromptCall[] = [];
  const closed: RunRecord[] = [];
  const interrupted: RunRecord[] = [];
  const changed: string[] = [];
  const permissions: unknown[] = [];
  const { ctx } = fakeCtx({ storage });
  Object.assign(ctx, {
    tool: {
      list: () =>
        Promise.resolve((options.tools ?? ["todowrite"]).map((id) => ({ id }))),
    },
    skill: {
      list: () =>
        Promise.resolve({
          data: (options.skills ?? [MODE_SKILL]).map((id) => ({ id })),
        }),
    },
    permission: {
      assert: (input: unknown) => {
        permissions.push(input);
        return Promise.resolve();
      },
    },
  });
  Object.assign(ctx.session, {
    get: ({ sessionID }: { sessionID: string }) =>
      Promise.resolve({
        id: sessionID,
        location: { directory: "/workspace" },
        ...options.sessions?.[sessionID],
      }),
    prompt: async (input: PromptCall) => {
      await options.onPrompt?.();
      if (options.promptError) throw options.promptError;
      prompts.push(input);
      return { id: `inbox_${String(prompts.length)}` };
    },
    instructions: {
      entry: {
        put: (input: { sessionID: string; key: string; value: string }) => {
          const error = options.putError?.(input.sessionID);
          if (error) return Promise.reject(error);
          entries.push({ op: "put", ...input });
          return Promise.resolve();
        },
        remove: (input: { sessionID: string; key: string }) => {
          const error = options.removeError?.(input.sessionID, input.key);
          if (error) return Promise.reject(error);
          entries.push({ op: "remove", ...input });
          return Promise.resolve();
        },
      },
    },
  });
  let models = "role models v1";
  const mode = new ModeController(ctx, {
    store,
    modelsText: () => Promise.resolve(models),
    onRunClosed: (run) => {
      closed.push(run);
      return Promise.resolve();
    },
    onRunPaused: (run) => {
      interrupted.push(run);
      return options.paused?.() ?? Promise.resolve([]);
    },
    onRunChanged: (sessionID) => {
      changed.push(sessionID);
    },
  });
  return {
    interrupted,
    store,
    mode,
    entries,
    prompts,
    closed,
    changed,
    permissions,
    setModels: (next: string) => {
      models = next;
    },
  };
}

const input = (
  text: string,
  extra: {
    sessionID?: string;
    delivery?: "steer" | "queue";
    files?: { uri: string }[];
    skills?: string[];
  } = {},
): CommandInput => ({
  sessionID: Session.ID.make(extra.sessionID ?? "ses_a"),
  prompt: {
    text,
    ...(extra.files ? { files: extra.files } : {}),
    ...(extra.skills
      ? { skills: extra.skills.map((id) => ({ id: Skill.ID.make(id) })) }
      : {}),
  },
  delivery: extra.delivery ?? "steer",
});

const entryKeys = (entries: readonly EntryCall[]) =>
  entries.map(({ op, sessionID, key }) => `${op}:${sessionID}:${key}`);

async function currentRun(store: RunStore, sessionID: string) {
  const runID = (await store.getMode(sessionID))?.runID;
  const run = runID === undefined ? undefined : await store.getRun(runID);
  if (!run) throw new Error(`No run recorded for ${sessionID}`);
  return run;
}

await test("the registered command is named after the skill and runs a task through execute", async () => {
  const { mode, prompts } = harness();
  const spec = mode.command();
  expect(spec.name).toBe(MODE_SKILL);
  expect(spec.description).toContain("--on");
  await spec.execute(input("fix the build"));
  expect(prompts.map((prompt) => prompt.text)).toEqual(["fix the build"]);
});

await test("with no task and no attachment the command refuses with its usage", async () => {
  const { mode, prompts, store } = harness();
  await expect(mode.execute(input("   "))).rejects.toThrow(
    "Usage: /poteto-mode <task> | /poteto-mode --on [task] | /poteto-mode --off [message]",
  );
  expect(prompts).toEqual([]);
  expect(await store.getMode("ses_a")).toBeUndefined();
});

await test("an attachment alone starts a run with empty task text", async () => {
  const { mode, prompts } = harness();
  await mode.execute(input("", { files: [{ uri: "file:///repo/a.ts" }] }));
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({
    text: "",
    files: [{ uri: "file:///repo/a.ts" }],
  });
});

await test("a missing todowrite tool or an unavailable skill stops the command before any state changes", async () => {
  const noTodo = harness({ tools: ["bash"] });
  await expect(noTodo.mode.execute(input("work"))).rejects.toThrow(
    "experimental.todo",
  );
  expect(await noTodo.store.getMode("ses_a")).toBeUndefined();

  const noSkill = harness({ skills: [] });
  await expect(noSkill.mode.execute(input("work"))).rejects.toBeInstanceOf(
    SkillUnavailableError,
  );
  expect(await noSkill.store.getMode("ses_a")).toBeUndefined();
  expect(noSkill.entries).toEqual([]);
  expect(noSkill.prompts).toEqual([]);
});

await test("a task starts a one-shot run, pins the skill, and publishes the role instructions", async () => {
  const { mode, store, prompts, entries, changed, permissions } = harness();
  await mode.execute(input("ship it", { skills: ["other-skill"] }));

  const stored = await store.getMode("ses_a");
  expect(stored).toMatchObject({ mode: "one-shot" });
  expect(await store.getQueued("ses_a")).toEqual([]);
  const run = await currentRun(store, "ses_a");
  expect(run).toMatchObject({ sessionID: "ses_a", status: "active" });

  expect(prompts).toEqual([
    {
      text: "ship it",
      sessionID: "ses_a",
      skills: [{ id: "other-skill" }, { id: MODE_SKILL }],
      metadata: { pstack: { runID: run.id, mode: "one-shot" } },
      delivery: "steer",
    },
  ]);
  expect(entries).toEqual([
    {
      op: "put",
      sessionID: "ses_a",
      key: MODELS_ENTRY,
      value: "role models v1",
    },
  ]);
  expect(changed).toEqual(["ses_a"]);
  expect(permissions).toEqual([
    {
      sessionID: "ses_a",
      action: "skill",
      resources: [MODE_SKILL],
      save: [MODE_SKILL],
    },
  ]);
  expect(await store.modelsEntrySessions()).toEqual(["ses_a"]);
});

await test("a task whose skill is already attached does not attach it twice", async () => {
  const { mode, prompts } = harness();
  await mode.execute(
    input("later", { delivery: "queue", skills: [MODE_SKILL] }),
  );
  expect(prompts[0]?.skills).toEqual([{ id: MODE_SKILL }]);
  expect(prompts[0]?.delivery).toBe("queue");
});

/** An active run, then a queued `/poteto-mode` task that OpenCode has not delivered yet. */
async function queuedAfterActiveRun() {
  const fixture = harness();
  await fixture.mode.execute(input("first"));
  const first = await currentRun(fixture.store, "ses_a");
  await fixture.mode.execute(input("second", { delivery: "queue" }));
  const [task] = await fixture.store.getQueued("ses_a");
  if (task?.inboxID === undefined)
    throw new Error("The queued task was not recorded.");
  return { ...fixture, first, task, inboxID: task.inboxID };
}

await test("a queued task leaves the active run and mode alone until OpenCode delivers it", async () => {
  const { store, first, task, closed, changed } = await queuedAfterActiveRun();

  expect(await currentRun(store, "ses_a")).toEqual(first);
  expect(await store.getMode("ses_a")).toMatchObject({
    mode: "one-shot",
    runID: first.id,
  });
  expect(closed).toEqual([]);
  expect(changed).toEqual(["ses_a"]);
  expect(await store.getRun(task.runID)).toMatchObject({ status: "queued" });
});

await test("delivery makes the queued task's run current and supersedes the run it waited behind", async () => {
  const { mode, store, first, task, inboxID, closed, changed } =
    await queuedAfterActiveRun();

  await mode.taskDelivered("ses_a", inboxID);

  expect((await currentRun(store, "ses_a")).id).toBe(task.runID);
  expect(await store.getRun(first.id)).toMatchObject({
    status: "stopped",
    reason: "superseded by a new /poteto-mode run",
  });
  expect(closed.map((run) => run.id)).toEqual([first.id]);
  expect(changed).toEqual(["ses_a", "ses_a"]);
  expect(await store.getQueued("ses_a")).toEqual([]);

  await mode.taskDelivered("ses_a", inboxID);
  expect(closed).toHaveLength(1);
});

await test("cancelling a queued task keeps the active run and stops only the queued task's run", async () => {
  const { mode, store, first, task, inboxID, closed, entries } =
    await queuedAfterActiveRun();

  await mode.taskCancelled("ses_a", inboxID);

  expect(await currentRun(store, "ses_a")).toEqual(first);
  expect(await store.getRun(task.runID)).toMatchObject({
    status: "stopped",
    reason: "its queued task was cancelled",
  });
  expect(await store.getQueued("ses_a")).toEqual([]);
  expect(closed).toEqual([]);
  expect(entryKeys(entries)).not.toContain(`remove:ses_a:${MODELS_ENTRY}`);
});

await test("cancelling a queued task in a session with no open run drops the role instructions it added", async () => {
  const { mode, store, entries } = harness();
  await mode.execute(input("only", { delivery: "queue" }));
  const [task] = await store.getQueued("ses_a");
  if (task?.inboxID === undefined)
    throw new Error("The queued task was not recorded.");
  expect(await store.getMode("ses_a")).toBeUndefined();

  await mode.taskCancelled("ses_a", task.inboxID);

  expect(entryKeys(entries)).toEqual([
    `put:ses_a:${MODELS_ENTRY}`,
    `remove:ses_a:${MODELS_ENTRY}`,
  ]);
  expect(await store.modelsEntrySessions()).toEqual([]);
});

await test("delivery in a persistent session keeps the mode persistent", async () => {
  const { mode, store } = harness();
  await mode.execute(input("--on"));
  await mode.execute(input("later", { delivery: "queue" }));
  const [task] = await store.getQueued("ses_a");
  if (task?.inboxID === undefined)
    throw new Error("The queued task was not recorded.");

  await mode.taskDelivered("ses_a", task.inboxID);

  expect(await store.getMode("ses_a")).toMatchObject({
    mode: "persistent",
    runID: task.runID,
  });
});

await test("a delivered or cancelled inbox item that is not a queued task changes nothing", async () => {
  const { mode, store, first, closed } = await queuedAfterActiveRun();

  await mode.taskDelivered("ses_a", "inbox_other");
  await mode.taskCancelled("ses_a", "inbox_other");

  expect(await currentRun(store, "ses_a")).toEqual(first);
  expect(await store.getQueued("ses_a")).toHaveLength(1);
  expect(closed).toEqual([]);
});

await test("a queued task that OpenCode refuses is forgotten and leaves the active run alone", async () => {
  const options: { promptError?: Error } = {};
  const { mode, store } = harness(options);
  await mode.execute(input("first"));
  const first = await currentRun(store, "ses_a");
  options.promptError = new Error("inbox full");

  await expect(
    mode.execute(input("second", { delivery: "queue" })),
  ).rejects.toThrow("inbox full");

  expect(await currentRun(store, "ses_a")).toEqual(first);
  expect(await store.getQueued("ses_a")).toEqual([]);
});

await test("a new task supersedes the session's open run and reports the closed run", async () => {
  const { mode, store, closed } = harness();
  await mode.execute(input("first"));
  const first = await currentRun(store, "ses_a");

  await mode.execute(input("second"));
  const second = await currentRun(store, "ses_a");
  expect(second.id).not.toBe(first.id);

  expect(await store.getRun(first.id)).toMatchObject({
    status: "stopped",
    stopCleanupPending: true,
    reason: "superseded by a new /poteto-mode run",
    wake: { idle: false },
  });
  expect(closed.map((run) => run.id)).toEqual([first.id]);
  expect(second.status).toBe("active");
});

await test("a superseded run whose stop cleanup is still pending is cleaned up again, and a finished run is left alone", async () => {
  const { mode, store, closed } = harness();
  const pending = await store.createRun("ses_a");
  await store.updateRun(pending.id, (run) => ({
    ...run,
    status: "stopped",
    stopCleanupPending: true,
  }));
  await store.putMode("ses_a", { mode: null, runID: pending.id });
  await mode.execute(input("again"));
  expect(closed.map((run) => run.id)).toEqual([pending.id]);

  const done = await store.createRun("ses_b");
  await store.updateRun(done.id, (run) => ({ ...run, status: "complete" }));
  await store.putMode("ses_b", { mode: null, runID: done.id });
  closed.length = 0;
  await mode.execute(input("fresh", { sessionID: "ses_b" }));
  expect(closed).toEqual([]);
  expect((await store.getRun(done.id))?.status).toBe("complete");
});

await test("an immediate task keeps the run it replaces active until OpenCode admits the task", async () => {
  let atAdmission:
    { statuses: string[]; runID: string | undefined } | undefined;
  const fixture = harness({
    onPrompt: async () => {
      atAdmission = {
        statuses: (await fixture.store.allRuns())
          .map((run) => run.status)
          .toSorted(),
        runID: (await fixture.store.getMode("ses_a"))?.runID,
      };
    },
  });
  await fixture.mode.execute(input("first"));
  const first = await currentRun(fixture.store, "ses_a");

  await fixture.mode.execute(input("second"));

  const second = await currentRun(fixture.store, "ses_a");
  expect(atAdmission).toEqual({
    statuses: ["active", "active"],
    runID: second.id,
  });
  expect(await fixture.store.getRun(first.id)).toMatchObject({
    status: "stopped",
    reason: "superseded by a new /poteto-mode run",
  });
  expect(fixture.closed.map((run) => run.id)).toEqual([first.id]);
});

await test("an immediate task that OpenCode refuses leaves the active run and its mode untouched", async () => {
  const options: { promptError?: Error } = {};
  const { mode, store, closed, changed, entries } = harness(options);
  await mode.execute(input("first"));
  const first = await currentRun(store, "ses_a");
  const modeBefore = await store.getMode("ses_a");
  entries.length = 0;
  changed.length = 0;
  options.promptError = new Error("session is busy");

  await expect(mode.execute(input("second"))).rejects.toThrow(
    "session is busy",
  );

  expect(await store.getRun(first.id)).toEqual(first);
  expect(await store.getMode("ses_a")).toMatchObject({
    mode: modeBefore?.mode,
    runID: first.id,
  });
  expect(closed).toEqual([]);
  expect(changed).toEqual(["ses_a", "ses_a"]);
  expect(entryKeys(entries)).toEqual([`put:ses_a:${MODELS_ENTRY}`]);
  const stopped = (await store.allRuns()).filter((run) => run.id !== first.id);
  expect(stopped).toMatchObject([
    { status: "stopped", reason: "OpenCode did not admit the task" },
  ]);
});

await test("a task in a persistent session starts a persistent-kind run and keeps the mode afterwards", async () => {
  const { mode, store, prompts } = harness();
  await store.putMode("ses_a", { mode: "persistent" });
  await mode.execute(input("task one"));
  expect(await store.getMode("ses_a")).toMatchObject({ mode: "persistent" });
  expect(prompts[0]?.metadata).toMatchObject({
    pstack: { mode: "persistent" },
  });
});

await test("when OpenCode refuses the task the run stops and a one-shot session returns to normal", async () => {
  const refusal = new Error("session is busy");
  const { mode, store, entries } = harness({ promptError: refusal });
  await expect(mode.execute(input("work"))).rejects.toBe(refusal);

  expect(await store.getMode("ses_a")).toBeUndefined();
  const runs = await store.allRuns();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    status: "stopped",
    reason: "OpenCode did not admit the task",
  });
  expect(entryKeys(entries)).toEqual([
    `put:ses_a:${MODELS_ENTRY}`,
    `remove:ses_a:${MODELS_ENTRY}`,
  ]);
});

await test("when OpenCode refuses a task in a persistent session the mode and its role instructions stay", async () => {
  const refusal = new Error("session is busy");
  const { mode, store, entries } = harness({ promptError: refusal });
  await store.putMode("ses_a", { mode: "persistent" });
  await expect(mode.execute(input("work"))).rejects.toBe(refusal);

  expect(await store.getMode("ses_a")).toMatchObject({ mode: "persistent" });
  expect(entryKeys(entries)).toEqual([`put:ses_a:${MODELS_ENTRY}`]);
  expect((await store.allRuns())[0]?.status).toBe("stopped");
});

await test("--on enables persistent mode with its instructions and starts no run without a task", async () => {
  const { mode, store, prompts, entries } = harness();
  await mode.execute(input("--on"));

  expect(await store.getMode("ses_a")).toMatchObject({ mode: "persistent" });
  expect((await store.getMode("ses_a"))?.runID).toBeUndefined();
  expect(prompts).toEqual([]);
  expect(entries).toEqual([
    {
      op: "put",
      sessionID: "ses_a",
      key: MODE_ENTRY,
      value: expect.stringContaining("/poteto-mode --on"),
    },
    {
      op: "put",
      sessionID: "ses_a",
      key: MODELS_ENTRY,
      value: "role models v1",
    },
  ]);
});

await test("--on with a task also starts a persistent run, and keeps an existing run ID when switched on again", async () => {
  const { mode, store, prompts } = harness();
  await mode.execute(input("--on build the parser"));
  expect(await store.getMode("ses_a")).toMatchObject({ mode: "persistent" });
  expect(prompts.map((prompt) => prompt.text)).toEqual(["build the parser"]);
  expect(prompts[0]?.metadata).toMatchObject({
    pstack: { mode: "persistent" },
  });

  const second = harness();
  const run = await second.store.createRun("ses_b");
  await second.store.putMode("ses_b", { mode: null, runID: run.id });
  await second.mode.execute(input("--on", { sessionID: "ses_b" }));
  expect(await second.store.getMode("ses_b")).toMatchObject({
    mode: "persistent",
    runID: run.id,
  });
});

await test("--on with only an attachment starts a run from it", async () => {
  const { mode, prompts } = harness();
  await mode.execute(
    input("--on", { files: [{ uri: "file:///repo/notes.md" }] }),
  );
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({
    files: [{ uri: "file:///repo/notes.md" }],
  });
});

await test("--off removes the instructions, clears the mode, and pauses the active run", async () => {
  const { mode, store, entries, closed, prompts } = harness();
  await mode.execute(input("--on do the thing"));
  const run = await currentRun(store, "ses_a");
  entries.length = 0;

  await mode.execute(input("--off"));

  expect(entryKeys(entries)).toEqual([
    `remove:ses_a:${MODE_ENTRY}`,
    `remove:ses_a:${MODELS_ENTRY}`,
  ]);
  expect(await store.modelsEntrySessions()).toEqual([]);
  expect(await store.getMode("ses_a")).toMatchObject({
    mode: null,
    runID: run.id,
  });
  expect(await store.getRun(run.id)).toMatchObject({
    status: "paused",
    reason: "poteto mode was turned off",
    wake: { idle: false },
  });
  expect(closed.map((item) => item.id)).toEqual([run.id]);
  expect(prompts).toHaveLength(1);
});

await test("--off interrupts the paused run's workers like pstack_run pause", async () => {
  const { mode, store, interrupted } = harness();
  await mode.execute(input("--on do the thing"));
  const run = await currentRun(store, "ses_a");

  await mode.execute(input("--off"));

  expect(interrupted.map((item) => item.id)).toEqual([run.id]);
  expect(interrupted[0]?.status).toBe("paused");
});

await test("--off sends its message before reporting workers it could not stop", async () => {
  const { mode, store, prompts } = harness({
    paused: () => Promise.resolve(["ses_worker: unreachable"]),
  });
  await mode.execute(input("--on do the thing"));
  prompts.length = 0;

  await expect(mode.execute(input("--off bye"))).rejects.toThrow(
    "ses_worker: unreachable",
  );

  expect(prompts.map((prompt) => prompt.text)).toEqual(["bye"]);
  expect(await store.getMode("ses_a")).toMatchObject({ mode: null });
});

await test("--off leaves a run that is not active alone and sends its message as a plain prompt", async () => {
  const { mode, store, closed, prompts } = harness();
  const run = await store.createRun("ses_a");
  await store.updateRun(run.id, (current) => ({
    ...current,
    status: "blocked",
  }));
  await store.putMode("ses_a", { mode: "persistent", runID: run.id });

  await mode.execute(
    input("--off thanks, back to normal", { delivery: "queue" }),
  );

  expect((await store.getRun(run.id))?.status).toBe("blocked");
  expect(closed).toEqual([]);
  expect(prompts).toEqual([
    { text: "thanks, back to normal", sessionID: "ses_a", delivery: "queue" },
  ]);
});

await test("--off in a session that never used the mode does nothing but clear state", async () => {
  const { mode, store, prompts, entries } = harness();
  await mode.execute(input("--off"));
  expect(await store.getMode("ses_a")).toBeUndefined();
  expect(prompts).toEqual([]);
  expect(entryKeys(entries)).toEqual([
    `remove:ses_a:${MODE_ENTRY}`,
    `remove:ses_a:${MODELS_ENTRY}`,
  ]);
});

await test("--off works without the skill or the todo tool, so a user can always leave the mode", async () => {
  const { mode, store } = harness({ tools: [], skills: [] });
  await store.putMode("ses_a", { mode: "persistent" });
  await mode.execute(input("--off"));
  expect(await store.getMode("ses_a")).toBeUndefined();
});

await test("restorePersistentEntries re-publishes the instruction for persistent sessions only and tolerates a deleted session", async () => {
  const { mode, store, entries } = harness({
    putError: (sessionID) =>
      sessionID === "ses_gone" ? sessionNotFound(sessionID) : undefined,
  });
  await store.putMode("ses_keep", { mode: "persistent" });
  await store.putMode("ses_gone", { mode: "persistent" });
  const run = await store.createRun("ses_once");
  await store.putMode("ses_once", { mode: "one-shot", runID: run.id });

  await mode.restorePersistentEntries();
  expect(entryKeys(entries)).toEqual([`put:ses_keep:${MODE_ENTRY}`]);
});

await test("restorePersistentEntries surfaces any other failure", async () => {
  const outage = new Error("storage offline");
  const { mode, store } = harness({ putError: () => outage });
  await store.putMode("ses_a", { mode: "persistent" });
  await expect(mode.restorePersistentEntries()).rejects.toBe(outage);
});

const promptEvent = (
  sessionID: string,
  skills?: readonly string[],
): SessionPrompt => ({
  sessionID: Session.ID.make(sessionID),
  messageID: SessionMessage.ID.make("msg_1"),
  prompt: {
    text: "x",
    ...(skills
      ? { skills: skills.map((id) => ({ id: Skill.ID.make(id) })) }
      : {}),
  },
  delivery: "steer",
});

await test("preparePrompt leaves a prompt alone when the skill is attached or the session is not persistent", async () => {
  const { mode, store, permissions } = harness();
  const attached = promptEvent("ses_a", [MODE_SKILL]);
  await store.putMode("ses_a", { mode: "persistent" });
  await mode.preparePrompt(attached);
  expect(attached.prompt.skills).toEqual([{ id: MODE_SKILL }]);

  const oneShot = promptEvent("ses_b");
  const run = await store.createRun("ses_b");
  await store.putMode("ses_b", { mode: "one-shot", runID: run.id });
  await mode.preparePrompt(oneShot);
  expect(oneShot.prompt.skills).toBeUndefined();

  const unknown = promptEvent("ses_c");
  await mode.preparePrompt(unknown);
  expect(unknown.prompt.skills).toBeUndefined();
  expect(permissions).toEqual([]);
});

await test("preparePrompt appends the skill after the prompt's own skills in a persistent session", async () => {
  const { mode, store } = harness();
  await store.putMode("ses_a", { mode: "persistent" });
  const event = promptEvent("ses_a", ["other"]);
  await mode.preparePrompt(event);
  expect(event.prompt.skills).toEqual([{ id: "other" }, { id: MODE_SKILL }]);
});

await test("refreshModelsEntries pushes new text to every enrolled session and to sessions with an open run", async () => {
  const { mode, store, entries, setModels } = harness();
  await mode.ensureModelsEntry("ses_enrolled");
  const open = await store.createRun("ses_open");
  await store.putMode("ses_open", { mode: null, runID: open.id });
  const closedRun = await store.createRun("ses_closed");
  await store.updateRun(closedRun.id, (run) => ({
    ...run,
    status: "complete",
  }));
  await store.putMode("ses_closed", { mode: null, runID: closedRun.id });
  await store.putMode("ses_persistent", { mode: "persistent" });
  entries.length = 0;

  setModels("role models v2");
  await mode.refreshModelsEntries();
  expect(
    entries
      .map(
        ({ sessionID, key, value }) => `${sessionID}|${key}|${String(value)}`,
      )
      .toSorted(),
  ).toEqual([
    `ses_enrolled|${MODELS_ENTRY}|role models v2`,
    `ses_open|${MODELS_ENTRY}|role models v2`,
    `ses_persistent|${MODELS_ENTRY}|role models v2`,
  ]);
});

await test("refreshModelsEntries forgets a deleted session and reports several failures together", async () => {
  const first = new Error("first outage");
  const second = new Error("second outage");
  const { mode, store, setModels } = harness({
    putError: (sessionID) => {
      if (sessionID === "ses_gone") return sessionNotFound(sessionID);
      if (sessionID === "ses_x") return first;
      if (sessionID === "ses_y") return second;
      return undefined;
    },
  });
  for (const sessionID of ["ses_gone", "ses_x", "ses_y"])
    await store.markModelsEntry(sessionID);
  setModels("role models v2");

  const failure = await mode.refreshModelsEntries().then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(failure instanceof AggregateError))
    throw new Error("expected an AggregateError");
  expect(failure.errors).toEqual([first, second]);
  expect(failure.message).toBe(
    "Could not refresh role instructions for all sessions.",
  );
  expect((await store.modelsEntrySessions()).toSorted()).toEqual([
    "ses_x",
    "ses_y",
  ]);
});

await test("endRun closes a one-shot run's mode and instructions, and ignores other runs and persistent sessions", async () => {
  const { mode, store, entries } = harness();
  await mode.execute(input("work"));
  const run = await currentRun(store, "ses_a");
  entries.length = 0;

  const other = await store.createRun("ses_a");
  await mode.endRun(other);
  expect(await store.getMode("ses_a")).toMatchObject({ mode: "one-shot" });
  expect(entries).toEqual([]);

  await mode.endRun(run);
  expect(await store.getMode("ses_a")).toMatchObject({
    mode: null,
    runID: run.id,
  });
  expect(entryKeys(entries)).toEqual([`remove:ses_a:${MODELS_ENTRY}`]);
  expect(await store.modelsEntrySessions()).toEqual([]);

  await store.putMode("ses_p", { mode: "persistent", runID: run.id });
  entries.length = 0;
  await mode.endRun({ ...run, sessionID: "ses_p" });
  expect(await store.getMode("ses_p")).toMatchObject({ mode: "persistent" });
  expect(entries).toEqual([]);
});

await test("endRun tolerates a deleted session and surfaces other removal failures", async () => {
  const gone = harness();
  await gone.mode.execute(input("work"));
  const goneRun = await currentRun(gone.store, "ses_a");
  const goneMode = harness({
    removeError: (sessionID) => sessionNotFound(sessionID),
  });
  await goneMode.store.putMode("ses_a", {
    mode: "one-shot",
    runID: goneRun.id,
  });
  await goneMode.store.markModelsEntry("ses_a");
  await goneMode.mode.endRun(goneRun);
  expect(await goneMode.store.modelsEntrySessions()).toEqual([]);
  expect(await goneMode.store.getMode("ses_a")).toMatchObject({ mode: null });

  const outage = new Error("remove failed");
  const broken = harness({ removeError: () => outage });
  await broken.store.putMode("ses_a", { mode: "one-shot", runID: goneRun.id });
  await expect(broken.mode.endRun(goneRun)).rejects.toBe(outage);
});

const turn = (
  sessionID: string,
  ...messages: SessionContext["messages"]
): SessionContext => ({
  sessionID: Session.ID.make(sessionID),
  model: Model.Ref.make({
    providerID: Provider.ID.make("scripted"),
    id: Model.ID.make("tiered"),
  }),
  system: [],
  messages,
  options: {},
  agent: Agent.ID.make("general"),
  tools: {},
});

const pointerFor = (runID: string) =>
  `Poteto mode run ${runID} is still in progress in this session`;

const taskFor = (runID: string) =>
  Object.assign(Message.user("the task"), {
    metadata: { pstack: { runID, mode: "one-shot" } },
  });

await test("contextHook inserts a pointer as the second message while a one-shot run is open", async () => {
  const { mode, store } = harness();
  await mode.execute(input("work"));
  const run = await currentRun(store, "ses_a");

  const event = turn(
    "ses_a",
    Message.user("<checkpoint>"),
    Message.user("continue"),
  );
  await mode.contextHook(event);
  expect(event.messages).toHaveLength(3);
  expect(JSON.stringify(event.messages[1])).toContain(pointerFor(run.id));
  expect(JSON.stringify(event.messages[1])).toContain(MODE_SKILL);

  const empty = turn("ses_a");
  await mode.contextHook(empty);
  expect(empty.messages).toHaveLength(1);
});

await test("contextHook adds nothing for persistent, unknown, closed or already attached runs", async () => {
  const { mode, store } = harness();
  const persistent = turn("ses_p", Message.user("hi"));
  await store.putMode("ses_p", { mode: "persistent" });
  await mode.contextHook(persistent);
  expect(persistent.messages).toHaveLength(1);

  const unknown = turn("ses_unknown", Message.user("hi"));
  await mode.contextHook(unknown);
  expect(unknown.messages).toHaveLength(1);

  const run = await store.createRun("ses_c");
  await store.putMode("ses_c", { mode: "one-shot", runID: run.id });
  await store.updateRun(run.id, (current) => ({
    ...current,
    status: "complete",
  }));
  const closedEvent = turn("ses_c", Message.user("hi"));
  await mode.contextHook(closedEvent);
  expect(closedEvent.messages).toHaveLength(1);

  const live = await store.createRun("ses_d");
  await store.putMode("ses_d", { mode: "one-shot", runID: live.id });
  const attached = turn("ses_d", Message.user("hi"), taskFor(live.id));
  await mode.contextHook(attached);
  expect(attached.messages).toHaveLength(2);

  const foreign = turn("ses_d", Message.user("hi"), taskFor("run_other"));
  await mode.contextHook(foreign);
  expect(foreign.messages).toHaveLength(3);
});

await test("a fork of a persistent session starts persistent with its own instructions", async () => {
  const { mode, store, entries } = harness({
    sessions: {
      ses_child: { fork: { sessionID: "ses_source" } },
      ses_sub: { parentID: "ses_source" },
    },
  });
  await store.putMode("ses_source", { mode: "persistent" });

  await mode.forkHook("ses_child");
  expect(await store.getMode("ses_child")).toMatchObject({
    mode: "persistent",
  });
  expect(entryKeys(entries)).toEqual([
    `put:ses_child:${MODE_ENTRY}`,
    `put:ses_child:${MODELS_ENTRY}`,
  ]);
  expect(await store.modelsEntrySessions()).toEqual(["ses_child"]);

  await mode.forkHook("ses_sub");
  expect(await store.getMode("ses_sub")).toMatchObject({ mode: "persistent" });
});

await test("a fork of a session that is not persistent sheds any inherited mode and instructions", async () => {
  const { mode, store, entries } = harness({
    sessions: {
      ses_child: { parentID: "ses_source" },
      ses_orphan: {},
    },
  });
  const run = await store.createRun("ses_source");
  await store.putMode("ses_source", { mode: "one-shot", runID: run.id });
  await store.putMode("ses_child", { mode: "one-shot", runID: run.id });
  await store.markModelsEntry("ses_child");
  await store.putMode("ses_orphan", { mode: "persistent" });

  await mode.forkHook("ses_child");
  expect(await store.getMode("ses_child")).toBeUndefined();
  expect(await store.modelsEntrySessions()).toEqual([]);
  expect(entryKeys(entries)).toEqual([
    `remove:ses_child:${MODE_ENTRY}`,
    `remove:ses_child:${MODELS_ENTRY}`,
  ]);

  await mode.forkHook("ses_orphan");
  expect(await store.getMode("ses_orphan")).toBeUndefined();
});

await test("forkHook tolerates a deleted fork and surfaces other removal failures", async () => {
  const gone = harness({
    sessions: { ses_child: {} },
    removeError: (sessionID) => sessionNotFound(sessionID),
  });
  await gone.mode.forkHook("ses_child");
  expect(await gone.store.getMode("ses_child")).toBeUndefined();

  const outage = new Error("remove failed");
  const broken = harness({
    sessions: { ses_child: {} },
    removeError: () => outage,
  });
  await expect(broken.mode.forkHook("ses_child")).rejects.toBe(outage);
});

await test("forkHook surfaces a failure to remove only the role instructions", async () => {
  const outage = new Error("remove failed");
  const { mode, store } = harness({
    sessions: { ses_child: {} },
    removeError: (sessionID, key) =>
      sessionID === "ses_child" && key === MODELS_ENTRY ? outage : undefined,
  });
  await store.markModelsEntry("ses_child");
  await expect(mode.forkHook("ses_child")).rejects.toBe(outage);
});
