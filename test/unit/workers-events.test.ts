import {
  after as afterAll,
  before as beforeAll,
  describe,
  mock,
  test,
} from "node:test";
import { expect } from "expect";
import { Effect } from "effect";
import { PstackRpc } from "../../plugins/pstack/src/rpc.js";
import type { RoleAgents } from "../../plugins/pstack/src/role-agents.ts";
import type { Ctx } from "../../plugins/pstack/src/host-session.ts";
import type { WorkerRecord } from "../../plugins/pstack/src/run-state.ts";
import {
  finishedRound,
  isBusy,
  isModelRejection,
  readWorkerLocation,
  registerWorkerLocation,
  type TranscriptMessage,
} from "../../plugins/pstack/src/workers.ts";
import { workerRecord } from "./fakes.ts";
import {
  type Fixture,
  finished,
  fixture,
  spawnInput,
  world,
  type World,
} from "./workers-world.ts";
import {
  errorMessage as message,
  io,
  must,
  stub,
  text,
  toResult,
} from "./strict.ts";

let fx: Fixture;

const event = (
  type: string,
  sessionID: string,
  extra: {
    id?: string;
    created?: number;
    error?: Record<string, unknown>;
  } = {},
) => ({
  id: extra.id ?? `evt_${type}`,
  created: extra.created ?? 1_796_000_000_500,
  type,
  data: { sessionID, ...(extra.error ? { error: extra.error } : {}) },
});

await describe("workers events and reconciliation", async () => {
  beforeAll(async () => {
    fx = await fixture();
  });
  afterAll(async () => {
    await fx.dispose();
  });

  async function withWorker(
    w: World,
    extra: Partial<WorkerRecord> = {},
    transcript?: TranscriptMessage[],
  ) {
    const run = await w.store.ensureRun("ses_parent");
    const id = extra.id ?? "ses_child";
    w.sessions.set(id, {
      id,
      projectID: "prj",
      location: { directory: fx.project },
      ...(extra.linked === false ? {} : { parentID: "ses_parent" }),
    });
    w.transcripts[id] = transcript ?? [{ id: "msg_user", type: "user" }];
    await w.store.putWorker(workerRecord(run.id, { id, ...extra }));
    return { run, id };
  }

  await test("a worker session that is deleted is recorded as removed once, and an unknown session or a host worker is ignored", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(w);
    const workers = w.workers();
    await workers.onEvent(event("session.deleted", "ses_stranger"));
    await workers.onEvent(event("session.deleted", id));
    expect(await w.store.getWorker(run.id, id)).toMatchObject({
      state: "removed",
      reason: "its session was deleted",
    });
    const stamp = must(await w.store.getWorker(run.id, id)).updated;
    await workers.onEvent(event("session.deleted", id));
    expect(must(await w.store.getWorker(run.id, id)).updated).toBe(stamp);

    await w.store.putWorker(
      workerRecord(run.id, {
        id: "ses_remote",
        placement: "host",
        linked: false,
        host: { name: "box", url: "https://box.invalid" },
        directory: "/srv/box",
      }),
    );
    await workers.onEvent(event("session.deleted", "ses_remote"));
    expect((await w.store.getWorker(run.id, "ses_remote"))?.state).toBe(
      "running",
    );
  });

  await test("execution events move a linked worker between running, finished, failed and interrupted, and never revive a removed one", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(w, { state: "idle" });
    const workers = w.workers();
    const state = async () => must(await w.store.getWorker(run.id, id)).state;

    await workers.onEvent(event("session.plugin.unrelated", id));
    expect(await state()).toBe("idle");
    await workers.onEvent(event("session.execution.started", id));
    expect(await state()).toBe("running");
    await workers.onEvent(event("session.execution.started", id));
    expect(await state()).toBe("running");
    await workers.onEvent(event("session.execution.succeeded", id));
    expect(await state()).toBe("idle");
    await workers.onEvent(event("session.execution.started", id));
    await workers.onEvent(event("session.execution.interrupted", id));
    expect(await state()).toBe("interrupted");
    await workers.onEvent(event("session.execution.started", id));
    await workers.onEvent(event("session.execution.failed", id));
    expect(await state()).toBe("failed");

    for (const stopped of ["pending", "placed", "removed", "lost"] as const) {
      await w.store.updateWorker(run.id, id, (worker) => ({
        ...worker,
        state: stopped,
      }));
      await workers.onEvent(event("session.execution.succeeded", id));
      await workers.onEvent(event("session.execution.started", id));
      expect(await state()).toBe(stopped);
    }
  });

  await test("a rejected-model failure of a linked worker is recorded on the run, and a store failure becomes a note on the worker", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(w, {
      model: "anthropic/claude-opus-5-5#high",
    });
    const warn = mock.method(console, "warn", () => undefined);
    try {
      const workers = w.workers();
      await workers.onEvent(
        event("session.execution.failed", id, {
          error: { type: "UnsupportedModelError", message: "nope" },
        }),
      );
      expect((await w.store.getRun(run.id))?.rejectedModels).toEqual([
        "anthropic/claude-opus-5-5#high",
      ]);

      await w.store.updateWorker(run.id, id, (worker) => ({
        ...worker,
        state: "running",
      }));
      Object.assign(w.store, {
        recordRejectedModel: io(() => {
          throw new Error("run store offline");
        }),
      });
      await workers.onEvent(
        event("session.execution.failed", id, {
          error: { code: "model_not_found", status: 404 },
        }),
      );
      expect((await w.store.getWorker(run.id, id))?.notes).toEqual([
        "Could not record rejected model anthropic/claude-opus-5-5#high: run store offline",
      ]);
      expect(warn.mock.callCount()).toBeGreaterThan(0);
    } finally {
      warn.mock.restore();
    }
  });

  for (const linked of [true, false]) {
    await test(`a ${linked ? "linked" : "placed"} worker settles after a truncated provider error`, async () => {
      const w = world(fx);
      const error = {
        type: "provider.invalid-request",
        status: 400,
        message: "provider response was truncated",
        response: { body: '{"error":{"code":"model_not_found' },
      };
      const { run, id } = await withWorker(
        w,
        {
          linked,
          placement: linked ? "here" : "independent",
          model: "anthropic/claude-opus-5-5#high",
        },
        [
          { id: "msg_user", type: "user" },
          { id: "msg_idle", type: "idle", outcome: "failed", error },
        ],
      );
      await w
        .workers()
        .onEvent(event("session.execution.failed", id, { error }));
      expect((await w.store.getWorker(run.id, id))?.state).toBe("failed");
      expect((await w.store.getRun(run.id))?.rejectedModels ?? []).toEqual([]);
      if (!linked)
        expect(w.log.synthetic.map((report) => report.text)).toEqual([
          expect.stringContaining(error.message),
        ]);
    });
  }

  await test("an independent worker's report waits for its finished round to appear in the transcript", async () => {
    const w = world(fx);
    const { id } = await withWorker(w, {
      linked: false,
      placement: "independent",
    });
    const reads: number[] = [];
    Object.assign(w.ctx.session, {
      context: io(() => {
        reads.push(Date.now());
        return reads.length < 3
          ? [{ id: "msg_user", type: "user" }]
          : [
              { id: "msg_user", type: "user" },
              ...finished("late but complete", "idle_late"),
            ];
      }),
    });
    await w.workers().onEvent(event("session.execution.succeeded", id));
    expect(reads).toHaveLength(3);
    expect(w.log.synthetic).toHaveLength(1);
    expect(must(w.log.synthetic[0]).text).toContain("late but complete");
    expect(must(w.log.synthetic[0]).text).toContain('state="idle"');
  });

  await test("an execution event that is not a finished round is not reported as one", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(w, {
      linked: false,
      placement: "independent",
    });
    w.failures.context.set(id, new Error("transcript store offline"));
    await w.workers().onEvent(event("session.execution.queued", id));
    expect(w.log.synthetic).toEqual([]);
    expect((await w.store.getWorker(run.id, id))?.relayed).toBeUndefined();
  });

  await test("a transcript that never shows the round is reported as unavailable instead of silently dropped", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(w, {
      linked: false,
      placement: "independent",
    });
    const warn = mock.method(console, "warn", () => undefined);
    try {
      w.failures.context.set(id, new Error("transcript store offline"));
      await w.workers().onEvent(
        event("session.execution.failed", id, {
          error: { message: "provider down" },
        }),
      );
      expect(must(w.log.synthetic[0]).text).toContain(
        "(The worker transcript is unavailable.)",
      );
      expect(must(w.log.synthetic[0]).text).toContain(
        "(The round ended with an error: provider down)",
      );
      expect(must(w.log.synthetic[0]).text).toContain(
        "transcript store offline",
      );
      expect(must(w.log.synthetic[0]).text).toContain('state="failed"');
      expect(warn.mock.callCount()).toBeGreaterThan(0);
      expect((await w.store.getWorker(run.id, id))?.relayedThrough).toBe(
        1_796_000_000_500,
      );
    } finally {
      warn.mock.restore();
    }
  });

  await test("a round whose end the worker already reported is never relayed again", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(
      w,
      {
        linked: false,
        placement: "independent",
      },
      [{ id: "msg_user", type: "user" }, ...finished("done", "idle_1")],
    );
    await w.store.updateWorker(run.id, id, (worker) => ({
      ...worker,
      relayedThrough: 1_796_000_000_000,
    }));
    const workers = w.workers();
    await workers.onEvent(event("session.execution.succeeded", id));
    expect(w.log.synthetic).toEqual([]);
    await w.store.updateWorker(run.id, id, (worker) => ({
      ...worker,
      relayedThrough: 1,
    }));
    await workers.onEvent(event("session.execution.succeeded", id));
    expect(w.log.synthetic).toHaveLength(1);
    await workers.onEvent(event("session.execution.succeeded", id));
    expect(w.log.synthetic).toHaveLength(1);
  });

  await test("reconciling at startup settles finished workers, marks vanished ones lost and keeps the rest running", async () => {
    const w = world(fx);
    const warn = mock.method(console, "warn", () => undefined);
    try {
      const run = await w.store.ensureRun("ses_parent");
      const make = async (
        id: string,
        extra: Partial<WorkerRecord>,
        transcript?: TranscriptMessage[],
        present = true,
      ) => {
        if (present) {
          w.sessions.set(id, {
            id,
            projectID: "prj",
            location: { directory: fx.project },
          });
          w.transcripts[id] = transcript ?? [];
        }
        await w.store.putWorker(workerRecord(run.id, { id, ...extra }));
      };
      await make("ses_linked_done", {}, [
        { id: "u", type: "user" },
        ...finished("x", "idle_a", "failed", {
          type: "ModelNotFoundError",
        }),
      ]);
      await make("ses_unlinked_done", { linked: false }, [
        { id: "u", type: "user" },
        ...finished("report", "idle_b"),
      ]);
      await make("ses_busy", {}, [{ id: "u", type: "user" }]);
      await make("ses_gone", {}, undefined, false);
      await make("ses_gone_transcript", {});
      await make("ses_flaky_session", {});
      await make("ses_flaky_transcript", {});
      await make("ses_finished_already", { state: "idle" }, [
        { id: "u", type: "user" },
        ...finished("old", "idle_old"),
      ]);
      w.failures.sessionGet.set("ses_flaky_session", new Error("db busy"));
      w.failures.context.set("ses_flaky_transcript", new Error("db busy"));
      Object.assign(w.failures, {});
      const context = w.ctx.session.context;
      Object.assign(w.ctx.session, {
        context: async (input: { sessionID: string }) => {
          if (input.sessionID === "ses_gone_transcript")
            throw Object.assign(new Error("gone"), {
              _tag: "SessionNotFoundError",
              sessionID: input.sessionID,
            });
          return context(input);
        },
      });
      await w.workers().reconcile([run]);
      const state = async (id: string) =>
        (await w.store.getWorker(run.id, id))?.state;
      expect(await state("ses_linked_done")).toBe("failed");
      expect(await state("ses_unlinked_done")).toBe("idle");
      expect(await state("ses_busy")).toBe("running");
      expect(await state("ses_gone")).toBe("lost");
      expect(await state("ses_gone_transcript")).toBe("lost");
      expect(await state("ses_flaky_session")).toBe("running");
      expect(await state("ses_flaky_transcript")).toBe("running");
      expect(await state("ses_finished_already")).toBe("idle");
      expect((await w.store.getRun(run.id))?.rejectedModels).toBeUndefined();
      expect(w.log.synthetic).toHaveLength(1);
      expect(must(w.log.synthetic[0]).text).toContain("report");
      expect(warn.mock.callCount()).toBeGreaterThanOrEqual(2);
    } finally {
      warn.mock.restore();
    }
  });

  await test("a worker record whose spawn an earlier process cut short is only removed once its own boot is over", async () => {
    const w = world(fx);
    const run = await w.store.ensureRun("ses_parent");
    w.sessions.set("ses_half", {
      id: "ses_half",
      projectID: "prj",
      location: { directory: fx.project },
    });
    w.transcripts["ses_half"] = [];
    await w.store.putWorker(
      workerRecord(run.id, {
        id: "ses_half",
        state: "placed",
        boot: "another-boot",
      }),
    );
    await w.workers().reconcile([run]);
    expect(await w.store.getWorker(run.id, "ses_half")).toMatchObject({
      state: "removed",
      reason: "its spawn was interrupted before the brief",
    });
    expect(w.log.removed).toEqual(["ses_half"]);
  });

  await test("a worker started under another model is told apart from busy sessions, and busy means more busy than idle time", () => {
    expect(isBusy({})).toBe(false);
    expect(isBusy({ busy: 5 })).toBe(true);
    expect(isBusy({ busy: 5, idle: 5 })).toBe(false);
    expect(isBusy({ busy: 4, idle: 9 })).toBe(false);
    expect(isBusy({ idle: 1 })).toBe(false);
  });

  await test("only structured model rejections that are not outages count as a rejected model", () => {
    expect(isModelRejection({ type: "ModelNotFoundError" })).toBe(true);
    expect(isModelRejection({ type: "ModelNotFoundError", status: 503 })).toBe(
      false,
    );
    expect(
      isModelRejection({ type: "UnsupportedModelError", status: 429 }),
    ).toBe(false);
    expect(isModelRejection({ code: "invalid_variant" })).toBe(true);
    expect(isModelRejection({ code: "rate_limited" })).toBe(false);
    expect(isModelRejection({ code: "" })).toBe(false);
    const provider = (body: string) =>
      isModelRejection({
        type: "provider.invalid-request",
        response: { body },
      });
    expect(
      provider(JSON.stringify({ error: { code: "model_not_found" } })),
    ).toBe(true);
    expect(
      provider(`  ${JSON.stringify({ error: { type: "unsupported_model" } })}`),
    ).toBe(true);
    expect(provider(JSON.stringify({ code: "model_access_denied" }))).toBe(
      true,
    );
    expect(
      provider(JSON.stringify({ error: { code: "context_length" } })),
    ).toBe(false);
    expect(provider(JSON.stringify({ error: "model_not_found" }))).toBe(false);
    expect(provider("[1]")).toBe(false);
    expect(provider("model_not_found")).toBe(false);
    expect(isModelRejection({ type: "provider.invalid-request" })).toBe(false);
    expect(
      isModelRejection({
        type: "other",
        response: { body: '{"code":"model_not_found"}' },
      }),
    ).toBe(false);
    expect(isModelRejection({})).toBe(false);
  });

  await test("a round is finished only by an idle message that carries an ID, and starts at the newest prompt", () => {
    expect(finishedRound([])).toBeUndefined();
    expect(finishedRound([{ type: "assistant" }])).toBeUndefined();
    expect(finishedRound([{ type: "user" }, { type: "idle" }])).toBeUndefined();
    expect(
      finishedRound([{ type: "user" }, { type: "idle", id: "" }]),
    ).toBeUndefined();
    expect(
      finishedRound([
        { type: "skill", id: "s" },
        { type: "idle", id: "i", outcome: "interrupted" },
      ]),
    ).toMatchObject({
      id: "i",
      state: "interrupted",
      reply: "",
    });
    const before = Date.now();
    const round = finishedRound([
      { type: "synthetic" },
      { type: "assistant", content: [{ type: "text", text: "a" }] },
      { type: "idle", id: "i1", outcome: "failed", error: { message: "bad" } },
    ]);
    expect(round).toMatchObject({
      id: "i1",
      state: "failed",
      reply: "a",
      error: { message: "bad" },
    });
    expect(must(round).created).toBeGreaterThanOrEqual(before);
  });

  await test("worker locations are shared by the plugin copies of one server, and a location without pstack is not used", async () => {
    const make = (
      directory: string,
      active = true,
      agents?: Record<string, unknown>,
    ) => {
      const calls: string[] = [];
      let refreshed = 0;
      const known = new Set(Object.keys(agents ?? { general: 1 }));
      const ctx = {
        location: { directory, workspaceID: "wrk_1" },
        plugin: {
          list: io(() => ({
            data: [
              {
                id: PstackRpc.id,
                state: { status: active ? "active" : "loading" },
              },
            ],
          })),
        },
        agent: {
          get: io(({ agentID }: { agentID: string }) => {
            calls.push(agentID);
            if (!known.has(agentID)) throw new Error("unknown agent");
            return { data: { id: agentID } };
          }),
          list: io(({ location }: { location: { directory: string } }) => ({
            location: { directory: location.directory },
          })),
        },
        model: { list: io(() => ({ data: [{ id: "m" }] })) },
      };
      return {
        ctx: stub<Ctx>(ctx, ["location", "plugin", "agent", "model"]),
        calls,
        refreshed: () => refreshed,
        roleAgents: stub<RoleAgents>(
          {
            refresh: io(() => {
              refreshed++;
              known.add("late-agent");
            }),
          },
          ["refresh"],
        ),
      };
    };
    const dir = `/srv/location-${String(Date.now())}`;
    const loaded = make(dir);
    const unregister = registerWorkerLocation(loaded.ctx);
    const signal = new AbortController().signal;
    expect(
      await readWorkerLocation(make("/caller").ctx, dir, "general", signal),
    ).toEqual({
      agent: { id: "general" },
      models: { data: [{ id: "m" }] },
    });
    await expect(
      readWorkerLocation(make("/caller").ctx, dir, "missing", signal),
    ).rejects.toThrow("unknown agent");
    unregister();
    unregister();

    const refreshing = make(`${dir}-b`);
    const stop = registerWorkerLocation(refreshing.ctx, refreshing.roleAgents);
    expect(
      (
        await readWorkerLocation(
          make("/caller").ctx,
          `${dir}-b`,
          "late-agent",
          signal,
        )
      ).agent,
    ).toEqual({ id: "late-agent" });
    expect(refreshing.refreshed()).toBe(1);
    expect(refreshing.calls).toEqual(["late-agent", "late-agent"]);
    stop();

    const inactive = make(`${dir}-c`, false);
    const quiet = registerWorkerLocation(inactive.ctx);
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new Error("gave up waiting"));
    }, 60);
    await expect(
      readWorkerLocation(
        make("/caller").ctx,
        `${dir}-c`,
        "general",
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    quiet();
    const unregistered = new AbortController();
    unregistered.abort(new Error("stopped before looking"));
    await expect(
      readWorkerLocation(
        make("/caller").ctx,
        `${dir}-d`,
        "general",
        unregistered.signal,
      ),
    ).rejects.toThrow("stopped before looking");
  });

  await test("a native child's spawn that the tool refuses removes the worktree and records the child as removed", async () => {
    const w = world(fx);
    w.hooks.toolCall = () => Effect.fail(new Error("tool refused"));
    expect(
      await message(
        w.workers().spawn(spawnInput({ worktree: true }), w.context),
      ),
    ).toBeDefined();
    const child = text(must(w.log.created[0])["id"]);
    expect(w.log.removed).toEqual([child]);
    expect(w.log.worktreesRemoved).toHaveLength(1);
    expect(await w.store.workerForSession(child)).toMatchObject({
      state: "removed",
      reason: "the native subagent tool refused the brief",
    });
  });

  await test("a refused spawn whose cleanup also fails reports both failures, still tries every cleanup and keeps the child recorded", async () => {
    const w = world(fx);
    w.hooks.toolCall = () => Effect.fail(new Error("tool refused"));
    Object.assign(w.ctx.session, {
      remove: io(() => {
        throw new Error("session locked");
      }),
    });
    const removedWorktrees: string[] = [];
    Object.assign(w.ctx.worktree, {
      remove: io(({ directory }: { directory: string }) => {
        removedWorktrees.push(directory);
        throw new Error("worktree busy");
      }),
    });
    const error = await message(
      w.workers().spawn(spawnInput({ worktree: true }), w.context),
    );
    expect(error).toContain("tool refused");
    expect(error).toContain("session locked");
    expect(error).toContain("worktree busy");
    expect(removedWorktrees).toHaveLength(1);
    const child = text(must(w.log.created[0])["id"]);
    expect((await w.store.workerForSession(child))?.state).toBe("running");
  });

  await test("an independent session that lands elsewhere, or cannot be prompted, is removed and its failure explained", async () => {
    const wrong = world(fx, { move: "never" });
    const create = wrong.ctx.session.create;
    Object.assign(wrong.ctx.session, {
      create: async (
        input: Parameters<typeof create>[0],
        options?: Parameters<typeof create>[1],
      ) => {
        const session = await create(input, options);
        return input?.parentID === undefined
          ? { ...session, location: { directory: "/somewhere/else" } }
          : session;
      },
    });
    const error = await message(
      wrong.workers().spawn(spawnInput({ worktree: true }), wrong.context),
    );
    expect(error).toContain("The worker could not start at");
    expect(error).toContain("OpenCode placed it at /somewhere/else");
    expect(wrong.log.worktreesRemoved).toHaveLength(1);
    const independent = text(must(wrong.log.created[1])["id"]);
    expect(await wrong.store.workerForSession(independent)).toMatchObject({
      state: "removed",
      reason: "the independent session could not start",
    });

    const mute = world(fx, { move: "never" });
    Object.assign(mute.ctx.session, {
      prompt: io(() => {
        throw new Error("prompt queue full");
      }),
    });
    expect(
      await message(
        mute.workers().spawn(spawnInput({ worktree: true }), mute.context),
      ),
    ).toContain("prompt queue full");
    expect(mute.log.removed).toHaveLength(2);
  });

  await test("an independent worker counts its parents' depth, and a nest that is too deep is refused after the checkout is undone", async () => {
    const nested = (subagentDepth: number) => {
      const w = world(fx, {
        move: "never",
        callerParent: "ses_root",
        subagentDepth,
      });
      w.sessions.set("ses_root", {
        id: "ses_root",
        projectID: "prj",
        location: { directory: fx.project },
      });
      return w;
    };
    const ok = nested(3);
    await ok.workers().spawn(spawnInput({ worktree: true }), ok.context);
    expect(must(ok.log.created.at(-1))["metadata"]).toMatchObject({
      pstack: { depth: 2, remote: false },
    });

    const tooDeep = nested(1);
    expect(
      await message(
        tooDeep
          .workers()
          .spawn(spawnInput({ worktree: true }), tooDeep.context),
      ),
    ).toContain("Subagent depth limit reached (1)");
    expect(tooDeep.log.worktreesRemoved).toHaveLength(1);

    const plain = world(fx, { move: "never", subagentDepth: 1 });
    await plain.workers().spawn(spawnInput({ worktree: true }), plain.context);
    expect(must(plain.log.created.at(-1))["metadata"]).toMatchObject({
      pstack: { depth: 1 },
    });
  });

  await test("a stuck-after deadline is recorded on every kind of worker a spawn can create", async () => {
    const w = world(fx, { move: "never" });
    const result = await toResult(
      w
        .workers()
        .spawn(
          spawnInput({ worktree: true, stuckAfter: "2 hours" }),
          w.context,
        ),
    );
    const record = await w.store.workerForSession(
      text(result.metadata["sessionID"]),
    );
    expect(record).toMatchObject({
      stuckAfter: "2 hours",
      placement: "independent",
    });
    expect(
      must(must(record).deadline) - must(record).created,
    ).toBeGreaterThanOrEqual(2 * 3_600_000 - 1000);
    expect(
      await message(
        w
          .workers()
          .spawn(spawnInput({ worktree: true, stuckAfter: "" }), w.context),
      ),
    ).toBe("");
  });

  await test("a follow-up to an independent worker is sent as given, and refused for a worker that is gone", async () => {
    const w = world(fx);
    const { run, id } = await withWorker(w, {
      linked: false,
      placement: "independent",
      state: "idle",
      directory: fx.project,
      agent: "general",
    });
    const result = await toResult(
      w
        .workers()
        .spawn(spawnInput({ sessionID: id, prompt: "keep going" }), w.context),
    );
    expect(w.log.prompted).toEqual([{ sessionID: id, text: "keep going" }]);
    expect(result.metadata).toEqual({
      sessionID: id,
      status: "running",
      runID: run.id,
    });
    expect(result.content).toContain(`Sent the follow-up to ${id}`);
    expect((await w.store.getWorker(run.id, id))?.state).toBe("running");

    Object.assign(w.ctx.session, {
      prompt: io(() => {
        throw new Error("session busy");
      }),
    });
    await w.store.updateWorker(run.id, id, (worker) => ({
      ...worker,
      state: "idle",
    }));
    expect(
      await message(
        w.workers().spawn(spawnInput({ sessionID: id }), w.context),
      ),
    ).toContain("session busy");
    expect((await w.store.getWorker(run.id, id))?.state).toBe("idle");

    for (const state of ["removed", "lost"] as const) {
      await w.store.updateWorker(run.id, id, (worker) => ({
        ...worker,
        state,
      }));
      expect(
        await message(
          w.workers().spawn(spawnInput({ sessionID: id }), w.context),
        ),
      ).toContain(`is ${state}. Start a fresh one`);
    }
  });

  await test("a follow-up to an independent worker never reuses a model the run rejected, from the session, its agent or the record", async () => {
    const rejected = "anthropic/claude-opus-5-5#high";
    const ref = {
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "high",
    };

    const viaSession = world(fx);
    const a = await withWorker(viaSession, {
      linked: false,
      state: "idle",
      model: rejected,
    });
    Object.assign(must(viaSession.sessions.get(a.id)), { model: ref });
    expect(
      await message(
        viaSession
          .workers()
          .spawn(
            spawnInput({ sessionID: a.id, exclude: [rejected] }),
            viaSession.context,
          ),
      ),
    ).toContain("was already rejected");

    const viaAgent = world(fx, {
      agents: { general: { id: "general", mode: "subagent", model: ref } },
    });
    const b = await withWorker(viaAgent, { linked: false, state: "idle" });
    expect(
      await message(
        viaAgent
          .workers()
          .spawn(
            spawnInput({ sessionID: b.id, exclude: [rejected] }),
            viaAgent.context,
          ),
      ),
    ).toContain("was already rejected");
    await viaAgent.store.updateWorker(b.run.id, b.id, (worker) => ({
      ...worker,
      directory: fx.project,
    }));
    expect(
      await message(
        viaAgent
          .workers()
          .spawn(
            spawnInput({ sessionID: b.id, exclude: [rejected] }),
            viaAgent.context,
          ),
      ),
    ).toContain("was already rejected");
    expect(viaAgent.log.prompted).toEqual([]);

    const viaRecord = world(fx);
    const c = await withWorker(viaRecord, {
      linked: false,
      state: "idle",
      model: rejected,
    });
    expect(
      await message(
        viaRecord
          .workers()
          .spawn(
            spawnInput({ sessionID: c.id, exclude: [rejected] }),
            viaRecord.context,
          ),
      ),
    ).toContain("was already rejected");
    expect((await viaRecord.store.getWorker(c.run.id, c.id))?.state).toBe(
      "idle",
    );

    const unrelated = world(fx);
    const d = await withWorker(unrelated, {
      linked: false,
      state: "idle",
      model: "openai/gpt-6-terra#low",
    });
    await unrelated
      .workers()
      .spawn(
        spawnInput({ sessionID: d.id, exclude: [rejected] }),
        unrelated.context,
      );
    expect(unrelated.log.prompted).toHaveLength(1);
  });

  await test("a native follow-up with a rejected model falls back to the agent's location, the caller's model, then the record", async () => {
    const rejected = "anthropic/claude-opus-5-5#high";
    const ref = {
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "high",
    };

    const caller = world(fx, { parentModel: ref });
    const a = await withWorker(caller, { state: "idle" });
    expect(
      await message(
        caller
          .workers()
          .spawn(
            spawnInput({ sessionID: a.id, exclude: [rejected] }),
            caller.context,
          ),
      ),
    ).toContain("was already rejected");

    const record = world(fx);
    const b = await withWorker(record, { state: "idle", model: rejected });
    expect(
      await message(
        record
          .workers()
          .spawn(
            spawnInput({ sessionID: b.id, exclude: [rejected] }),
            record.context,
          ),
      ),
    ).toContain("was already rejected");
    expect((await record.store.getWorker(b.run.id, b.id))?.state).toBe("idle");

    const located = world(fx, {
      agents: { general: { id: "general", mode: "subagent", model: ref } },
    });
    const c = await withWorker(located, {
      state: "idle",
      directory: fx.project,
    });
    expect(
      await message(
        located
          .workers()
          .spawn(
            spawnInput({ sessionID: c.id, exclude: [rejected] }),
            located.context,
          ),
      ),
    ).toContain("was already rejected");
  });
});
