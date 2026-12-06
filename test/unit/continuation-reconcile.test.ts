import { mock, test } from "node:test";
import { expect } from "expect";
import { Message } from "@opencode/ai";
import type {
  SessionContext,
  SessionPrompt,
} from "@opencode/plugin/promise/session";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Effect } from "effect";
import {
  Continuation,
  continuationText,
} from "../../plugins/pstack/src/continuation.ts";
import { RunStore } from "../../plugins/pstack/src/run-state.ts";
import { fakeCtx, MemoryStorage } from "./fakes.ts";
import { io, must, stub } from "./strict.ts";

type FakeAutomation = NonNullable<
  Parameters<typeof fakeCtx>[0]["automations"]
>[number];

const promptTo = (session: string): NonNullable<FakeAutomation["action"]> => ({
  type: "prompt",
  to: { session },
});

const automation = (id: string, session = "ses_owner"): FakeAutomation => ({
  id,
  sessionID: "ses_owner",
  trigger: { type: "every" },
  action: promptTo(session),
});

async function setup(
  options: {
    readonly sessions?: readonly string[];
    readonly automations?: FakeAutomation[];
    readonly cleanupStopped?: (run: { id: string }) => Promise<void>;
  } = {},
) {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const created = await store.createRun("ses_owner", { goal: "ship it" });
  await store.putMode("ses_owner", { mode: "one-shot", runID: created.id });
  const run = must(
    await store.updateRun(created.id, (current) => ({
      ...current,
      wake: { ...current.wake, idle: true },
    })),
  );
  const fake = fakeCtx({
    storage,
    sessions: (options.sessions ?? ["ses_owner"]).map((id) => ({ id })),
    automations: options.automations ?? [automation("aut_a")],
  });
  return {
    ...fake,
    store,
    run,
    continuation: new Continuation(fake.ctx, store, options.cleanupStopped),
  };
}

const toolContext = (call: () => Effect.Effect<{ output: unknown }>) =>
  stub<ToolContext>({ signal: new AbortController().signal, tool: { call } }, [
    "signal",
    "tool",
  ]);

const quietWarnings = () => mock.method(console, "warn", () => undefined);

await test("a wake recorded after its run closed is deleted instead of armed", async () => {
  const { continuation, store, run, deleted } = await setup();
  await store.updateRun(run.id, (current) => ({
    ...current,
    status: "complete",
  }));
  await expect(continuation.record(run, "aut_a", "heartbeat")).rejects.toThrow(
    `Run ${run.id} is no longer active`,
  );
  expect(deleted).toEqual(["aut_a"]);
  expect(await store.listAutomations(run.id)).toEqual([]);
});

await test("an automation another session owns, or that already ended, cannot be recorded as a wake", async () => {
  const { continuation, run } = await setup({
    automations: [
      { ...automation("aut_other"), sessionID: "ses_other" },
      { ...automation("aut_elsewhere", "ses_other") },
      { ...automation("aut_done"), status: "done" },
    ],
  });
  await expect(continuation.record(run, "aut_other", "x")).rejects.toThrow(
    "No automation aut_other owned by this session",
  );
  await expect(continuation.record(run, "aut_elsewhere", "x")).rejects.toThrow(
    "must be a prompt to the original owner session",
  );
  await expect(continuation.record(run, "aut_done", "x")).rejects.toThrow(
    "has already ended",
  );
});

await test("an automation another run already armed cannot be recorded against this run", async () => {
  const { continuation, store, run } = await setup();
  await continuation.record(run, "aut_a", "heartbeat");
  const other = await store.createRun("ses_owner");
  await expect(continuation.record(other, "aut_a", "again")).rejects.toThrow(
    `Automation aut_a belongs to run ${run.id}`,
  );
});

await test("a run keeps one armed timer and one armed event watch, each replaced only after it is disarmed", async () => {
  const { continuation, store, run, automations } = await setup({
    automations: [],
  });
  let next = 0;
  let kind = "every";
  const context = toolContext(() => {
    const id = `aut_new_${String(++next)}`;
    automations.push({ ...automation(id), trigger: { type: kind } });
    return Effect.succeed({ output: { id } });
  });

  await continuation.schedule(
    run,
    {
      action: "schedule",
      trigger: { type: "every", every: "1 hour" },
      purpose: "timer",
    },
    context,
  );
  await expect(
    continuation.schedule(
      run,
      {
        action: "schedule",
        trigger: { type: "cron", cron: "0 * * * *" },
        purpose: "second timer",
      },
      context,
    ),
  ).rejects.toThrow("already has an armed timer");
  expect(next).toBe(1);

  kind = "event";
  await continuation.schedule(
    run,
    {
      action: "schedule",
      trigger: { type: "event", server: "ci", event: "done" },
      purpose: "watch",
    },
    context,
  );
  expect(await store.listAutomations(run.id)).toMatchObject([
    { id: "aut_new_1", trigger: "timer", state: "armed" },
    { id: "aut_new_2", trigger: "event", state: "armed" },
  ]);

  await continuation.disarmOne(run, "aut_new_1", "replaced");
  kind = "every";
  await continuation.schedule(
    run,
    {
      action: "schedule",
      trigger: { type: "every", every: "2 hours" },
      purpose: "new timer",
    },
    context,
  );
  expect(
    (await store.listAutomations(run.id)).filter(
      (entry) => entry.state === "armed",
    ),
  ).toHaveLength(2);
});

await test("a scheduling call that returns no automation ID is reported, and nothing is recorded", async () => {
  const { continuation, store, run } = await setup({ automations: [] });
  for (const output of [{}, { id: "" }, { id: 7 }, "no id"]) {
    await expect(
      continuation.schedule(
        run,
        {
          action: "schedule",
          trigger: { type: "every", every: "1 hour" },
          purpose: "ghost",
        },
        toolContext(() => Effect.succeed({ output })),
      ),
    ).rejects.toThrow("did not return an automation ID");
  }
  expect(await store.listAutomations(run.id)).toEqual([]);
});

await test("a queued idle continuation survives only while its run is active, armed for idle and owned by the session", async () => {
  const { continuation, store, run } = await setup();
  const turn = (
    sessionID: string,
    metadata: Record<string, unknown> = {
      source: "pstack",
      runID: run.id,
      round: 1,
    },
  ) =>
    stub<SessionContext>(
      {
        sessionID,
        messages: [Object.assign(Message.user("Continue."), { metadata })],
        tools: {
          shell: { description: "Run shell", input: { type: "object" } },
        },
      },
      ["sessionID", "messages", "tools"],
    );

  const own = turn("ses_owner");
  await continuation.checkQueuedWake(own);
  expect(own.messages).toHaveLength(1);
  expect(Object.keys(own.tools)).toEqual(["shell"]);

  const foreign = turn("ses_somewhere_else");
  await continuation.checkQueuedWake(foreign);
  expect(JSON.stringify(foreign.messages)).toContain(
    "This queued pstack wake was cancelled",
  );
  expect(foreign.tools).toEqual({});

  const unknown = turn("ses_owner", {
    source: "pstack",
    runID: "run_missing",
    round: 1,
  });
  await continuation.checkQueuedWake(unknown);
  expect(unknown.tools).toEqual({});

  await store.updateRun(run.id, (current) => ({
    ...current,
    status: "held",
  }));
  const held = turn("ses_owner");
  await continuation.checkQueuedWake(held);
  expect(held.tools).toEqual({});
});

await test("a recorded wake that no longer exists cannot be disarmed by name", async () => {
  const { continuation, run } = await setup();
  await expect(continuation.disarmOne(run, "aut_nope", "gone")).rejects.toThrow(
    `Run ${run.id} has no recorded automation aut_nope`,
  );
});

await test("disarming a wake twice deletes it once", async () => {
  const { continuation, store, run, deleted } = await setup();
  await continuation.record(run, "aut_a", "heartbeat");
  await continuation.disarmOne(run, "aut_a", "first");
  await continuation.disarmOne(run, "aut_a", "second");
  expect(deleted).toEqual(["aut_a"]);
  expect(await store.listAutomations(run.id)).toMatchObject([
    { id: "aut_a", state: "disarmed", reason: "first" },
  ]);
});

await test("a stop whose cleanup keeps failing stays pending at startup, and finishes once cleanup works", async () => {
  const warn = quietWarnings();
  try {
    let healthy = false;
    const cleaned: string[] = [];
    const { continuation, store, run } = await setup({
      cleanupStopped: io((stopped) => {
        if (!healthy) throw new Error("worker cleanup offline");
        cleaned.push(stopped.id);
      }),
    });
    await store.updateRun(run.id, (current) => ({
      ...current,
      status: "stopped",
      stopCleanupPending: true,
    }));
    await continuation.reconcile();
    expect(warn.mock.callCount()).toBe(1);
    expect((await store.getRun(run.id))?.stopCleanupPending).toBe(true);
    expect(cleaned).toEqual([]);

    healthy = true;
    await continuation.reconcile();
    expect(cleaned).toEqual([run.id]);
    expect((await store.getRun(run.id))?.stopCleanupPending).toBeUndefined();
  } finally {
    warn.mock.restore();
  }
});

await test("startup treats a run whose session was deleted as stopped, removes its wakes and its mode", async () => {
  const { continuation, store, run, deleted } = await setup({
    sessions: [],
  });
  await continuation.record(run, "aut_a", "heartbeat");
  const runs = await continuation.reconcile();
  expect(runs).toMatchObject([{ id: run.id, status: "stopped" }]);
  expect((await store.getRun(run.id))?.reason).toBe("its session was deleted");
  expect((await store.getRun(run.id))?.wake.idle).toBe(false);
  expect(deleted).toEqual(["aut_a"]);
  expect(await store.getMode("ses_owner")).toBeUndefined();
  expect((await store.getRun(run.id))?.stopCleanupPending).toBeUndefined();
});

await test("a deleted session's cleanup failure is logged at startup and retried at the next one", async () => {
  const warn = quietWarnings();
  try {
    const { continuation, ctx, store, run } = await setup({ sessions: [] });
    await continuation.record(run, "aut_a", "heartbeat");
    const remove = ctx.experimental.automation.delete;
    ctx.experimental.automation.delete = io(() => {
      throw new Error("backend unavailable");
    });
    await continuation.reconcile();
    expect(warn.mock.callCount()).toBe(1);
    expect(await store.getRun(run.id)).toMatchObject({
      status: "stopped",
      stopCleanupPending: true,
    });

    ctx.experimental.automation.delete = remove;
    await continuation.reconcile();
    expect((await store.getRun(run.id))?.stopCleanupPending).toBeUndefined();
    expect(await store.listAutomations(run.id)).toMatchObject([
      { id: "aut_a", state: "disarmed" },
    ]);
  } finally {
    warn.mock.restore();
  }
});

await test("startup finishes a wake deletion an earlier process began, and logs one that still fails", async () => {
  const warn = quietWarnings();
  try {
    const { continuation, ctx, store, run, deleted } = await setup();
    await store.putAutomation(run.id, {
      id: "aut_a",
      purpose: "heartbeat",
      trigger: "timer",
      state: "disarmed",
      reason: "run complete",
      deletePending: true,
      created: 1,
      updated: 1,
    });
    const remove = ctx.experimental.automation.delete;
    ctx.experimental.automation.delete = io(() => {
      throw new Error("backend unavailable");
    });
    await continuation.reconcile();
    expect(warn.mock.callCount()).toBe(1);
    expect((await store.listAutomations(run.id))[0]?.deletePending).toBe(true);

    ctx.experimental.automation.delete = remove;
    await continuation.reconcile();
    expect(deleted).toEqual(["aut_a"]);
    expect((await store.listAutomations(run.id))[0]).toMatchObject({
      state: "disarmed",
      reason: "run complete",
    });
    expect(
      (await store.listAutomations(run.id))[0]?.deletePending,
    ).toBeUndefined();
  } finally {
    warn.mock.restore();
  }
});

await test("startup disarms the wakes of a run that is no longer active, and logs a failure to", async () => {
  const warn = quietWarnings();
  try {
    const { continuation, ctx, store, run, deleted } = await setup();
    await continuation.record(run, "aut_a", "heartbeat");
    await store.updateRun(run.id, (current) => ({
      ...current,
      status: "complete",
    }));
    const remove = ctx.experimental.automation.delete;
    ctx.experimental.automation.delete = io(() => {
      throw new Error("backend unavailable");
    });
    await continuation.reconcile();
    expect(warn.mock.callCount()).toBeGreaterThan(0);
    expect(deleted).toEqual([]);

    ctx.experimental.automation.delete = remove;
    await continuation.reconcile();
    expect(deleted).toEqual(["aut_a"]);
    expect(await store.listAutomations(run.id)).toMatchObject([
      { id: "aut_a", state: "disarmed", reason: "run complete" },
    ]);
  } finally {
    warn.mock.restore();
  }
});

await test("startup disarms a recorded wake OpenCode no longer lists or reports done, and keeps the rest armed", async () => {
  const { continuation, ctx, store, run, automations } = await setup({
    automations: [
      automation("aut_timer"),
      { ...automation("aut_watch"), trigger: { type: "event" } },
    ],
  });
  await continuation.record(run, "aut_timer", "heartbeat");
  await continuation.record(run, "aut_watch", "watch");
  const states = async () =>
    Object.fromEntries(
      (await store.listAutomations(run.id)).map((entry) => [
        entry.id,
        [entry.state, entry.reason],
      ]),
    );

  const list = ctx.experimental.automation.list;
  ctx.experimental.automation.list = io(() => {
    throw new Error("automation backend unavailable");
  });
  const warn = quietWarnings();
  try {
    await continuation.reconcile();
    expect(warn.mock.callCount()).toBe(1);
    expect(String(warn.mock.calls[0]?.arguments[0])).toContain(run.id);
    expect(warn.mock.calls[0]?.arguments[1]).toMatchObject({
      message: "automation backend unavailable",
    });
  } finally {
    warn.mock.restore();
  }
  expect(await states()).toEqual({
    aut_timer: ["armed", undefined],
    aut_watch: ["armed", undefined],
  });
  ctx.experimental.automation.list = list;

  automations.splice(
    automations.findIndex((entry) => entry.id === "aut_timer"),
    1,
  );
  await continuation.reconcile();
  expect(await states()).toEqual({
    aut_timer: ["disarmed", "it no longer exists"],
    aut_watch: ["armed", undefined],
  });

  Object.assign(must(automations[0]), { status: "done" });
  await continuation.reconcile();
  expect(await states()).toEqual({
    aut_timer: ["disarmed", "it no longer exists"],
    aut_watch: ["disarmed", "it no longer exists"],
  });
});

await test("a wake that cannot be deleted or confirmed gone reports both failures, and disarm keeps each cause", async () => {
  const { continuation, ctx, store, run } = await setup();
  await continuation.record(run, "aut_a", "heartbeat");
  ctx.experimental.automation.delete = io(() => {
    throw new Error("delete refused");
  });
  ctx.experimental.automation.list = io(() => {
    throw new Error("list unavailable");
  });
  const failure = await continuation.disarm(run, "done").then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({
    message: "Could not delete aut_a.",
    errors: [{ message: expect.stringContaining("delete refused") }],
  });
  expect(failure).toMatchObject({
    errors: [{ message: expect.stringContaining("list unavailable") }],
  });
  expect((await store.listAutomations(run.id))[0]?.deletePending).toBe(true);
});

await test("a deleted session's cleanup failures are reported even when removing its mode also fails", async () => {
  const { continuation, ctx, store, run } = await setup({ sessions: [] });
  await continuation.record(run, "aut_a", "heartbeat");
  ctx.experimental.automation.delete = io(() => {
    throw new Error("delete refused");
  });
  store.removeMode = io(() => {
    throw new Error("mode storage offline");
  });
  const failure = await continuation.sessionDeleted("ses_owner").then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({
    errors: [
      { message: expect.stringContaining("Cleanup failed for run") },
      { message: "mode storage offline" },
    ],
  });
});

await test("startup ignores mirrored runs and runs without recorded wakes", async () => {
  const { continuation, store, run } = await setup();
  const mirrored = await store.mirrorRun("run_remote", "ses_remote_owner");
  const runs = await continuation.reconcile();
  expect(runs.map((entry) => entry.id).toSorted()).toEqual(
    [run.id, mirrored.id].toSorted(),
  );
  expect((await store.getRun(run.id))?.status).toBe("active");
  expect((await store.getRun(mirrored.id))?.status).toBe("active");
});

await test("a session with no pstack mode, or whose mode names a missing run, is never continued", async () => {
  const { continuation, synthetic, store, run } = await setup();
  await continuation.idle("ses_unmoded", []);
  await store.putMode("ses_unmoded", {
    mode: "one-shot",
    runID: "run_missing",
  });
  await continuation.idle("ses_unmoded", []);
  await store.putMode("ses_owner", { mode: "one-shot" });
  await continuation.idle("ses_owner", []);
  expect(synthetic).toEqual([]);
  expect((await store.getRun(run.id))?.wake.round).toBe(0);
});

await test("a quiet run records why once, and a run whose earlier continuation left no trace in the transcript continues", async () => {
  const { continuation, store, run, synthetic } = await setup();
  const goals = fakeCtx({
    storage: new MemoryStorage(),
    sessions: [{ id: "ses_owner" }],
    goals: { ses_owner: { status: "active" } },
  });
  const standing = new Continuation(goals.ctx, store);
  await standing.idle("ses_owner", []);
  const reason = (await store.getRun(run.id))?.wake.quiet;
  expect(reason).toContain("a native /goal is active");
  const stamp = (await store.getRun(run.id))?.updated;
  await standing.idle("ses_owner", []);
  expect((await store.getRun(run.id))?.updated).toBe(stamp);

  await store.updateRun(run.id, (current) => ({
    ...current,
    wake: { idle: true, round: 2 },
  }));
  await continuation.idle("ses_owner", []);
  expect(synthetic).toHaveLength(1);
  expect((await store.getRun(run.id))?.wake.round).toBe(3);
});

await test("scheduling twice at once admits one and refuses the other, and an expiry reaches the automation request", async () => {
  const { continuation, store, run, automations } = await setup({
    automations: [],
  });
  const requests: Record<string, unknown>[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const context = toolContext(() => {
    const request = { id: "aut_gated" };
    return Effect.promise(async () => {
      await gate;
      automations.push(automation(request.id));
      return { output: request };
    });
  });
  const hooked = stub<ToolContext>(
    {
      signal: context.signal,
      tool: {
        call: (name: string, input: Record<string, unknown>) => {
          requests.push({ tool: name, ...input });
          return context.tool.call(name, input);
        },
      },
    },
    ["signal", "tool"],
  );
  const input = {
    action: "schedule" as const,
    trigger: { type: "every" as const, every: "1 hour" },
    purpose: "gated",
    wakePrompt: "Check CI.",
    expires: "in 2 days",
  };
  const first = continuation.schedule(run, input, hooked);
  await expect(continuation.schedule(run, input, hooked)).rejects.toThrow(
    "already being scheduled",
  );
  release();
  await first;
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    tool: "automation_create",
    name: "pstack: gated",
    expires: "in 2 days",
    action: {
      type: "prompt",
      to: { session: "ses_owner" },
      prompt: `pstack wake ${run.id}\nCheck CI.`,
    },
  });
  expect(await store.listAutomations(run.id)).toMatchObject([
    { id: "aut_gated", state: "armed", purpose: "gated" },
  ]);
});

await test("recording the same wake again keeps its original creation time", async () => {
  const { continuation, store, run } = await setup();
  await continuation.record(run, "aut_a", "heartbeat");
  const [first] = await store.listAutomations(run.id);
  await continuation.record(run, "aut_a", "heartbeat, renamed");
  const [second] = await store.listAutomations(run.id);
  expect(second).toMatchObject({
    id: "aut_a",
    purpose: "heartbeat, renamed",
    created: must(first).created,
  });
});

await test("a prompt that is not a pstack wake passes through untouched, and one for an unarmed wake is refused", async () => {
  const { continuation, run } = await setup();
  await continuation.record(run, "aut_a", "heartbeat");
  const prompt = (
    text: string,
    metadata?: Record<string, unknown>,
  ): SessionPrompt =>
    stub<SessionPrompt>(
      {
        sessionID: "ses_owner",
        messageID: "msg_x",
        delivery: "steer",
        prompt: { text },
        ...(metadata ? { metadata } : {}),
      },
      ["sessionID", "messageID", "delivery", "prompt"],
    );

  const plain = prompt("hello");
  await continuation.prepareWake(plain);
  expect(plain).toEqual(prompt("hello"));

  const foreignAutomation = prompt("Check CI.", {
    automation: { id: "aut_unrelated" },
  });
  await continuation.prepareWake(foreignAutomation);
  expect(foreignAutomation.delivery).toBe("steer");
  expect(foreignAutomation.metadata).toEqual({
    automation: { id: "aut_unrelated" },
  });

  await expect(
    continuation.prepareWake(
      prompt("pstack wake run_unknown\nCheck.", {
        automation: { id: "aut_a" },
      }),
    ),
  ).rejects.toThrow("no longer armed");
});

await test("a wake's attachments lose their mentions and an event wake carries no timer message", async () => {
  const { continuation, store, run, automations } = await setup({
    automations: [{ ...automation("aut_watch"), trigger: { type: "event" } }],
  });
  await continuation.record(run, "aut_watch", "watch");
  const file = { uri: "file:///a", mention: { start: 0, end: 1 } };
  const agent = { name: "build", mention: { start: 2, end: 3 } };
  const skill = { name: "deslop", mention: { start: 4, end: 5 } };
  const event = stub<SessionPrompt>(
    {
      sessionID: "ses_owner",
      messageID: "msg_event",
      delivery: "steer",
      metadata: { automation: { id: "aut_watch" } },
      prompt: {
        text: `pstack wake ${run.id}\nCI finished.`,
        files: [file],
        agents: [agent],
        skills: [skill],
      },
    },
    ["sessionID", "messageID", "delivery", "prompt"],
  );
  await continuation.prepareWake(event);
  expect(event.delivery).toBe("queue");
  expect(event.prompt.text.endsWith("\nCI finished.")).toBe(true);
  expect(event.prompt.text).toContain("<pstack-continuation");
  expect(file).toEqual({ uri: "file:///a" });
  expect(agent).toEqual({ name: "build" });
  expect(skill).toEqual({ name: "deslop" });
  expect(event.metadata?.["pstack-wake"]).toEqual({
    runID: run.id,
    automationID: "aut_watch",
  });
  expect(automations).toHaveLength(1);
  expect((await store.getRun(run.id))?.status).toBe("active");
});

await test("a native wake with no pstack marker is matched to the run that recorded its automation, and ignores a mirrored run's", async () => {
  const { continuation, store, run } = await setup();
  await continuation.record(run, "aut_a", "heartbeat");
  const mirror = await store.mirrorRun("run_remote_copy", "ses_owner");
  await store.putAutomation(mirror.id, {
    id: "aut_mirror",
    purpose: "remote",
    trigger: "timer",
    state: "armed",
    created: 1,
    updated: 1,
  });
  const tick = (id: string): SessionPrompt =>
    stub<SessionPrompt>(
      {
        sessionID: "ses_owner",
        messageID: "msg_native",
        delivery: "steer",
        metadata: { automation: { id } },
        prompt: { text: "Check CI." },
      },
      ["sessionID", "messageID", "delivery", "prompt"],
    );
  const own = tick("aut_a");
  await continuation.prepareWake(own);
  expect(own.metadata?.["pstack-wake"]).toMatchObject({ runID: run.id });
  const mirrored = tick("aut_mirror");
  await continuation.prepareWake(mirrored);
  expect(mirrored.metadata?.["pstack-wake"]).toBeUndefined();
  expect(mirrored.delivery).toBe("steer");
});

await test("wake bookkeeping ignores events it does not own and sessions it has not seen", () => {
  const continuation = new Continuation(
    fakeCtx({ sessions: [] }).ctx,
    new RunStore(new MemoryStorage()),
  );
  expect(() => {
    continuation.wakeEnqueued("ses_a", "msg_1");
    continuation.wakeEnqueued("ses_a", "msg_1", {});
    continuation.wakeEnqueued("ses_a", "msg_1", {
      "pstack-wake": { timerMessageID: "msg_other", automationID: "aut_a" },
    });
    continuation.wakeEnqueued("ses_a", "msg_1", {
      "pstack-wake": { timerMessageID: "msg_1", automationID: 4 },
    });
    continuation.wakeDelivered("ses_a", "msg_1");
    continuation.wakeCancelled("ses_never_seen", "msg_1");
    continuation.sessionSettled("ses_never_seen");
  }).not.toThrow();
});

await test("deleting a session whose run already closed disarms its wakes without restarting cleanup", async () => {
  const stopped: string[] = [];
  const { continuation, store, run, deleted } = await setup({
    cleanupStopped: io((record) => {
      stopped.push(record.id);
    }),
  });
  await continuation.record(run, "aut_a", "heartbeat");
  await store.updateRun(run.id, (current) => ({
    ...current,
    status: "complete",
  }));
  await continuation.sessionDeleted("ses_owner");
  expect(deleted).toEqual(["aut_a"]);
  expect(stopped).toEqual([]);
  expect((await store.getRun(run.id))?.status).toBe("complete");
  expect(await store.getMode("ses_owner")).toBeUndefined();
});

await test("a continuation names only the facts the run recorded", async () => {
  const bare = await new RunStore(new MemoryStorage()).createRun("ses_bare");
  const text = continuationText(bare);
  expect(text).not.toContain("Goal:");
  expect(text).not.toContain("Playbook:");
  expect(text).not.toContain("Done predicate:");
  expect(text).not.toContain("Phase:");
  expect(text).toContain(`<pstack-continuation run="${bare.id}" round="0">`);
});
