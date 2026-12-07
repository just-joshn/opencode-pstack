import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "expect";
import {
  describeRun,
  keys,
  registerRunTool,
  reportedProgress,
  RunStore,
  workerBoundary,
  type AutomationRecord,
  type RunHooks,
  type RunInput,
} from "../../plugins/pstack/src/run-state.ts";
import { errorText } from "../../plugins/pstack/src/values.ts";
import {
  type HarnessSession,
  type PermissionCall,
  toolContext,
  toolHarness,
} from "./recording-context.ts";
import { MemoryStorage, workerRecord } from "./fakes.ts";

const automationRecord = (
  id: string,
  extra: Partial<AutomationRecord> = {},
): AutomationRecord => ({
  id,
  purpose: "wake",
  state: "armed",
  created: 1,
  updated: 1,
  ...extra,
});

function makeHooks(overrides: Partial<RunHooks> = {}) {
  const calls: string[] = [];
  const scheduled: {
    purpose: string | undefined;
    sessionID: string;
    status: string;
  }[] = [];
  const hooks: RunHooks = {
    opened: (run) => {
      calls.push(`opened:${run.status}`);
      return Promise.resolve();
    },
    closed: (run) => {
      calls.push(`closed:${run.status}`);
      return Promise.resolve();
    },
    held: (run) => {
      calls.push(`held:${run.status}`);
      return Promise.resolve([]);
    },
    recordAutomation: (run, automationID, purpose) => {
      calls.push(`record:${run.status}:${automationID}:${purpose}`);
      return Promise.resolve();
    },
    disarmAutomation: (run, automationID, reason) => {
      calls.push(`disarm:${run.status}:${automationID}:${reason}`);
      return Promise.resolve();
    },
    schedule: (run, input, context) => {
      scheduled.push({
        purpose: input.purpose,
        sessionID: context.sessionID,
        status: run.status,
      });
      return Promise.resolve({
        content: "scheduled",
        metadata: { automationID: "aut_new" },
      });
    },
    auditWorkers: () => {
      calls.push("audit");
      return Promise.resolve({ descendants: [], unreachable: [] });
    },
    forget: (sessionID) => {
      calls.push(`forget:${sessionID ?? "all"}`);
    },
    ...overrides,
  };
  return { hooks, calls, scheduled };
}

async function setup(
  options: {
    readonly hooks?: Partial<RunHooks>;
    readonly sessions?: readonly HarnessSession[];
    readonly onPermission?: (call: PermissionCall) => Promise<void> | void;
  } = {},
) {
  const harness = toolHarness({
    sessions: [
      { id: "ses_owner" },
      { id: "ses_worker", parentID: "ses_owner" },
      { id: "ses_stranger" },
      ...(options.sessions ?? []),
    ],
    ...(options.onPermission ? { onPermission: options.onPermission } : {}),
  });
  const store = new RunStore(harness.storage);
  const spy = makeHooks(options.hooks);
  await registerRunTool(harness.ctx, store, spy.hooks);
  const execute = harness.tool<RunInput>();
  const call = (sessionID: string, input: RunInput) =>
    execute(input, toolContext(sessionID));
  const started = await call("ses_owner", {
    action: "start",
    goal: "ship it",
  });
  const runID = String(started.metadata?.["runID"]);
  spy.calls.length = 0;
  return { ...harness, store, call, runID, ...spy };
}

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return errorText(error);
  }
  throw new Error("Expected the call to be rejected.");
};

await test("start opens a run, links the session to it, notifies the hooks and keeps persistent mode", async () => {
  const harness = toolHarness({ sessions: [{ id: "ses_owner" }] });
  const store = new RunStore(harness.storage);
  const spy = makeHooks();
  await registerRunTool(harness.ctx, store, spy.hooks);
  await store.putMode("ses_owner", { mode: "persistent" });

  const result = await harness.tool<RunInput>()(
    {
      action: "start",
      goal: "ship it",
      playbook: "playbooks/feature.md",
      predicate: "all green",
      scope: "src",
      phase: "plan",
    },
    toolContext("ses_owner"),
  );

  const runID = String(result.metadata?.["runID"]);
  const run = await store.getRun(runID);
  expect(run).toMatchObject({
    sessionID: "ses_owner",
    status: "active",
    goal: "ship it",
    playbook: "playbooks/feature.md",
    predicate: "all green",
    scope: "src",
    phase: "plan",
  });
  expect(await store.getMode("ses_owner")).toMatchObject({
    mode: "persistent",
    runID,
  });
  expect(result.content).toBe(
    [
      `Run ${runID} (active), owned by session ses_owner`,
      "goal: ship it",
      "playbook: playbooks/feature.md",
      "predicate: all green",
      "scope: src",
      "phase: plan",
      "idle continuation: off, round 0",
    ].join("\n"),
  );
  expect(spy.calls).toEqual(["opened:active", "forget:ses_owner"]);
  expect(harness.permissionCalls).toEqual([
    {
      sessionID: "ses_owner",
      agent: "general",
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
      action: "pstack_run",
      resources: ["start"],
      save: ["start"],
    },
  ]);
});

await test("start is refused while a run is open, inside a worker, and under a parent's run", async () => {
  const { call, runID, sessions } = await setup();
  sessions.set("ses_marked", {
    id: "ses_marked",
    metadata: { pstack: { parentID: "ses_elsewhere" } },
  });

  expect(await rejection(call("ses_owner", { action: "start" }))).toBe(
    `Run ${runID} is still active in this session. Complete, stop or pause it, or update it.`,
  );
  const parentOwns =
    "The parent owns this run. Update the recorded worker instead of starting another run.";
  expect(await rejection(call("ses_worker", { action: "start" }))).toBe(
    parentOwns,
  );
  expect(await rejection(call("ses_marked", { action: "start" }))).toBe(
    parentOwns,
  );
});

await test("start opens a fresh run once the previous one is complete", async () => {
  const { call, runID, store } = await setup();
  await call("ses_owner", {
    action: "complete",
    reason: "predicate met",
  });

  const second = await call("ses_owner", { action: "start", goal: "again" });

  const secondID = String(second.metadata?.["runID"]);
  expect(secondID).not.toBe(runID);
  expect((await store.getRun(runID))?.status).toBe("complete");
  expect(await store.getMode("ses_owner")).toMatchObject({ runID: secondID });
});

await test("the owner updates only the fields it names, and lookups by run ID fail clearly", async () => {
  const { call, runID, store } = await setup();

  const result = await call("ses_owner", {
    action: "update",
    phase: "build",
    checkpoint: "abc123",
    trail: "trail.md",
  });

  expect(result.content).toContain("phase: build");
  expect(result.content).toContain("checkpoint: abc123");
  expect(result.content).toContain("goal: ship it");
  expect(await store.getRun(runID)).toMatchObject({
    goal: "ship it",
    phase: "build",
    checkpoint: "abc123",
    trail: "trail.md",
  });
  const named = await call("ses_owner", {
    action: "update",
    run: runID,
    goal: "new goal",
  });
  expect(named.content).toContain("goal: new goal");
  expect(
    await rejection(
      call("ses_owner", { action: "update", run: "run_missing" }),
    ),
  ).toBe("No pstack run run_missing.");
  expect(await rejection(call("ses_stranger", { action: "update" }))).toBe(
    "No pstack run in this session. Start one with action start.",
  );
  expect(
    await rejection(
      call("ses_stranger", { action: "update", run: runID, goal: "hijack" }),
    ),
  ).toBe(
    `Session ses_stranger is neither the owner nor a recorded worker of run ${runID}.`,
  );
  expect((await store.getRun(runID))?.goal).toBe("new goal");
});

await test("a recorded worker updates its own record and its receipts stay unique", async () => {
  const { call, runID, store } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );

  const first = await call("ses_worker", {
    action: "update",
    phase: "red",
    branch: "feat",
    receipt: "r0",
    goal: "ignored by workers",
  });
  await call("ses_worker", { action: "update", receipt: "r0" });
  await call("ses_worker", { action: "update", receipt: "r1" });

  expect(first.content).toBe(
    `Recorded for worker ses_worker in run ${runID}: {"phase":"red","branch":"feat"}`,
  );
  expect(await store.getWorker(runID, "ses_worker")).toMatchObject({
    phase: "red",
    branch: "feat",
    receipts: ["r0", "r1"],
  });
  expect((await store.getRun(runID))?.goal).toBe("ship it");
});

await test("a mirrored run belongs to no session, so even its recorded owner is only a worker of it", async () => {
  const { call, store, runID } = await setup();
  const mirrored = await store.mirrorRun("run_remote", "ses_owner");

  expect(await store.mirrorRun("run_remote", "ses_other")).toEqual(mirrored);
  expect(mirrored).toMatchObject({
    id: "run_remote",
    sessionID: "ses_owner",
    mirrored: true,
    status: "active",
  });
  expect(
    await rejection(
      call("ses_owner", { action: "update", run: "run_remote", phase: "x" }),
    ),
  ).toBe(
    "Session ses_owner is neither the owner nor a recorded worker of run run_remote.",
  );
  await store.putWorker(
    workerRecord("run_remote", { id: "ses_stranger", parentID: "ses_owner" }),
  );
  const result = await call("ses_stranger", {
    action: "update",
    run: "run_remote",
    phase: "mirror",
  });
  expect(result.content).toContain("phase");
  expect((await store.getWorker("run_remote", "ses_stranger"))?.phase).toBe(
    "mirror",
  );
  expect((await store.getRun(runID))?.phase).toBeUndefined();
});

await test("a remote worker's update is written to its own session metadata, merged with earlier progress", async () => {
  const { call, runID, sessions, updates } = await setup();
  sessions.set("ses_remote", {
    id: "ses_remote",
    metadata: {
      keep: "me",
      pstack: { parentID: "ses_owner", runID, remote: true },
      "pstack-progress": {
        phase: "old",
        checkpoint: "c0",
        receipts: ["r0", 7],
        ignored: "x",
      },
    },
  });

  const result = await call("ses_remote", {
    action: "update",
    phase: "new",
    receipt: "r1",
  });

  expect(updates).toHaveLength(1);
  expect(updates[0]).toEqual({
    sessionID: "ses_remote",
    metadata: {
      keep: "me",
      pstack: { parentID: "ses_owner", runID, remote: true },
      "pstack-progress": {
        phase: "new",
        checkpoint: "c0",
        receipts: ["r0", "r1"],
      },
    },
  });
  expect(result.content).toContain(
    `Recorded for remote worker ses_remote in run ${runID}`,
  );
  expect(
    await rejection(
      call("ses_remote", {
        action: "update",
        run: "run_other",
        phase: "x",
      }),
    ),
  ).toBe("No pstack run run_other.");
});

await test("status lists workers, automations and verdicts with their state", async () => {
  const unreachableDescendant = workerRecord("run_x", {
    id: "ses_descendant",
    parentID: "ses_worker",
    description: "nested",
  });
  let audits = 0;
  const { call, runID, store } = await setup({
    hooks: {
      auditWorkers: () => {
        audits++;
        return Promise.resolve({
          descendants: [unreachableDescendant],
          unreachable: ["ses_gone", "ses_lost"],
        });
      },
    },
  });
  await store.putWorker(
    workerRecord(runID, {
      id: "ses_w1",
      parentID: "ses_owner",
      description: "build",
      state: "failed",
      reason: "oops",
      placement: "host",
      host: { name: "box", url: "http://box" },
      model: "p/m",
      role: "bug-fix",
      directory: "/r/wt",
      branch: "b",
      sha: "abc",
      deadline: 2000,
      phase: "p1",
      checkpoint: "c1",
      trail: "t.md",
      receipts: ["r1", "r2"],
    }),
  );
  await store.putAutomation(
    runID,
    automationRecord("aut_1", { purpose: "poll" }),
  );
  await store.putAutomation(
    runID,
    automationRecord("aut_2", { state: "disarmed", reason: "done" }),
  );
  await store.putVerdict(runID, {
    id: "v1",
    patch: "patch1",
    head: "h1",
    verifier: "ses_w1",
    result: "PASS+NOTES",
    evidence: "all green",
    sessionID: "ses_owner",
    created: 1,
  });
  const live = (await call("ses_owner", { action: "status" })).content;

  expect(audits).toBe(1);
  const lines = live.split("\n");
  expect(lines[0]).toBe(`Run ${runID} (active), owned by session ses_owner`);
  expect(lines).toContain(
    '- ses_w1 general "build" failed (oops), host on box, parent ses_owner, p/m, role bug-fix, /r/wt, branch b at abc, deadline 1970-01-01T00:00:02.000Z, phase p1, checkpoint c1, trail t.md, updated 1970-01-01T00:00:00.001Z',
  );
  expect(lines).toContain(
    '- ses_descendant general "nested" running, here, parent ses_worker, updated 1970-01-01T00:00:00.001Z',
  );
  expect(lines).toContain("  ses_w1 reported receipt: r1");
  expect(lines).toContain("  ses_w1 reported receipt: r2");
  expect(lines).toContain(
    "Worker records not confirmed on their hosts: ses_gone, ses_lost",
  );
  expect(lines).toContain("- aut_1 armed: poll");
  expect(lines).toContain("- aut_2 disarmed: wake (done)");
  expect(lines).toContain(
    "- PASS+NOTES for patch patch1 at h1 by ses_w1: all green",
  );
});

await test("status of an empty run says none for every section, and a worker's view skips the host audit", async () => {
  const { call, runID, store, calls } = await setup();

  const owner = await call("ses_owner", { action: "status" });
  expect(owner.metadata).toEqual({ runID });
  expect(owner.content.split("\n").slice(-3)).toEqual([
    "workers: none",
    "automations: none",
    "verdicts: none",
  ]);

  calls.length = 0;
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );
  const worker = await call("ses_worker", { action: "status" });
  expect(worker.content).toContain('- ses_worker general "worker" running');
  expect(calls).toEqual([]);
});

await test("only the owner arms the idle continuation, and only on an active run", async () => {
  const { call, runID, store } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );

  expect(
    await rejection(call("ses_worker", { action: "wake", idle: true })),
  ).toBe("Only the run's owner session arms or disarms its continuation.");
  expect(await rejection(call("ses_owner", { action: "wake" }))).toBe(
    "wake needs idle: true or false.",
  );
  const armed = await call("ses_owner", { action: "wake", idle: true });
  expect(armed.content).toContain("idle continuation: armed, round 0");
  expect((await store.getRun(runID))?.wake.idle).toBe(true);
  const disarmed = await call("ses_owner", { action: "wake", idle: false });
  expect(disarmed.content).toContain("idle continuation: off");

  await call("ses_owner", { action: "pause" });
  expect(
    await rejection(call("ses_owner", { action: "wake", idle: true })),
  ).toBe(`Run ${runID} is paused. Resume it before arming its continuation.`);
  const stillOff = await call("ses_owner", { action: "wake", idle: false });
  expect(stillOff.content).toContain("idle continuation: off");
});

await test("schedule needs an active owner run, a trigger and a purpose, then hands over to the scheduling hook", async () => {
  const { call, runID, scheduled, store } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );
  const trigger = { type: "at", at: "in 5 minutes" } as const;

  expect(
    await rejection(
      call("ses_worker", { action: "schedule", trigger, purpose: "p" }),
    ),
  ).toBe("Only the active run's owner can schedule a wake.");
  const needs = "schedule needs a trigger and a purpose.";
  expect(
    await rejection(call("ses_owner", { action: "schedule", purpose: "p" })),
  ).toBe(needs);
  expect(
    await rejection(call("ses_owner", { action: "schedule", trigger })),
  ).toBe(needs);
  expect(
    await rejection(
      call("ses_owner", { action: "schedule", trigger, purpose: "   " }),
    ),
  ).toBe(needs);

  const result = await call("ses_owner", {
    action: "schedule",
    trigger,
    purpose: "poll CI",
  });
  expect(result).toEqual({
    content: "scheduled",
    metadata: { automationID: "aut_new" },
  });
  expect(scheduled).toEqual([
    { purpose: "poll CI", sessionID: "ses_owner", status: "active" },
  ]);

  await call("ses_owner", { action: "pause" });
  expect(
    await rejection(
      call("ses_owner", { action: "schedule", trigger, purpose: "p" }),
    ),
  ).toBe("Only the active run's owner can schedule a wake.");
  expect(runID).toBeTruthy();
});

await test("automation records and disarms wakes for the owner only, and a closed run takes no new wake", async () => {
  const { call, calls, runID, store } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );

  expect(
    await rejection(
      call("ses_worker", { action: "automation", automation: "aut_1" }),
    ),
  ).toBe("Only the run's owner can record or disarm a wake.");
  expect(await rejection(call("ses_owner", { action: "automation" }))).toBe(
    "automation needs the automation ID.",
  );
  const recorded = await call("ses_owner", {
    action: "automation",
    automation: "aut_1",
    purpose: "poll",
  });
  expect(recorded.content).toContain("Recorded aut_1 for run");
  await call("ses_owner", { action: "automation", automation: "aut_2" });
  const disarmed = await call("ses_owner", {
    action: "automation",
    automation: "aut_1",
    disarm: true,
  });
  expect(disarmed.content).toContain("Disarmed aut_1 for run");
  await call("ses_owner", {
    action: "automation",
    automation: "aut_2",
    disarm: true,
    reason: "no longer needed",
  });
  expect(calls).toEqual([
    "record:active:aut_1:poll",
    "record:active:aut_2:wake",
    "disarm:active:aut_1:disarmed by the run",
    "disarm:active:aut_2:no longer needed",
  ]);

  await call("ses_owner", { action: "pause" });
  expect(
    await rejection(
      call("ses_owner", { action: "automation", automation: "aut_3" }),
    ),
  ).toMatch(/is paused; it takes no new wakes\.$/);
  const lateDisarm = await call("ses_owner", {
    action: "automation",
    automation: "aut_3",
    disarm: true,
  });
  expect(lateDisarm.content).toContain("Disarmed aut_3");
});

await test("verdicts need every field, an independent verifier that is a recorded worker, and the owner", async () => {
  const { call, runID, store } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_verifier", parentID: "ses_owner" }),
  );
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );
  const fields = {
    patch: "0123456789abcdef0123",
    head: "deadbeef",
    verifier: "ses_verifier",
    result: "FAIL",
    evidence: "tests red",
  } as const;
  const full = { action: "verdict", ...fields } as const;

  expect(await rejection(call("ses_worker", full))).toBe(
    "A verifier records its own verdict. Omit verifier, or name this session.",
  );
  const missing = "verdict needs patch, head, verifier, result and evidence.";
  const incomplete: RunInput[] = [
    { action: "verdict", ...fields, patch: "" },
    { action: "verdict", ...fields, head: "" },
    { action: "verdict", ...fields, verifier: "" },
    { action: "verdict", ...fields, evidence: "" },
    {
      action: "verdict",
      head: "h",
      verifier: "ses_verifier",
      result: "PASS",
      evidence: "e",
    },
    {
      action: "verdict",
      patch: "p",
      verifier: "ses_verifier",
      result: "PASS",
      evidence: "e",
    },
    { action: "verdict", patch: "p", head: "h", result: "PASS", evidence: "e" },
    {
      action: "verdict",
      patch: "p",
      head: "h",
      verifier: "ses_verifier",
      evidence: "e",
    },
    {
      action: "verdict",
      patch: "p",
      head: "h",
      verifier: "ses_verifier",
      result: "PASS",
    },
  ];
  for (const input of incomplete)
    expect(await rejection(call("ses_owner", input))).toBe(missing);
  expect(
    await rejection(call("ses_owner", { ...full, verifier: "ses_owner" })),
  ).toBe("A session cannot record itself as an independent verifier.");
  expect(
    await rejection(call("ses_owner", { ...full, verifier: "ses_nobody" })),
  ).toBe(
    "ses_nobody is not a recorded worker of this run. Check the verifier's evidence before recording a verdict.",
  );
  expect(await store.listVerdicts(runID)).toEqual([]);

  const result = await call("ses_owner", full);

  expect(result.content).toBe(
    `Recorded FAIL for patch 0123456789abcdef0123 at deadbeef from ses_verifier in run ${runID}.`,
  );
  const [verdict] = await store.listVerdicts(runID);
  expect(verdict).toMatchObject({
    patch: "0123456789abcdef0123",
    head: "deadbeef",
    verifier: "ses_verifier",
    result: "FAIL",
    evidence: "tests red",
    sessionID: "ses_owner",
  });
});

const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const MOVED_HEAD = "9".repeat(40);
const PATCH = "0123456789abcdef0123";
const CHECK = "node --test";
const TARGET = {
  forge: "github",
  repository: "example/project",
  pullRequest: 1,
  baseRef: "main",
  baseHead: MOVED_HEAD,
} as const;
const receipt = (extra: Partial<RunInput> = {}): RunInput => ({
  action: "verdict",
  patch: PATCH,
  head: HEAD,
  result: "PASS",
  evidence: "check-passed",
  ...extra,
});

async function verificationRun(
  verify: RunInput["verify"] = { head: HEAD, check: CHECK },
  onPermission?: (call: PermissionCall) => Promise<void> | void,
) {
  const world = await setup({
    ...(onPermission ? { onPermission } : {}),
    sessions: [
      {
        id: "ses_verifier",
        parentID: "ses_owner",
        ...(verify.target && {
          metadata: {
            pstack: {
              parentID: "ses_owner",
              verifier: { target: verify.target },
            },
          },
        }),
      },
      { id: "ses_second", parentID: "ses_owner" },
      { id: "ses_author", parentID: "ses_owner" },
    ],
  });
  Object.assign(world.ctx.session, {
    context: ({ sessionID }: { sessionID: string }) =>
      Promise.resolve([
        {
          type: "assistant",
          content: [
            ["check-passed", 0],
            ["check-failed", 1],
            ["unrelated-command", 0],
            ...(sessionID === "ses_second"
              ? [["another-workers-check", 0]]
              : []),
          ].map(([id, exit]) => ({
            type: "tool",
            id,
            name: "shell",
            state: {
              status: "completed",
              input: { command: id === "unrelated-command" ? "true" : CHECK },
              metadata: {
                exit,
                pstackVerifierHead:
                  sessionID === "ses_second" ? MOVED_HEAD : HEAD,
              },
            },
          })),
        },
      ]),
  });
  await world.call("ses_owner", { action: "update", verify });
  for (const [id, sha] of [
    ["ses_verifier", HEAD],
    ["ses_second", MOVED_HEAD],
    ["ses_author", undefined],
  ] as const)
    await world.store.putWorker(
      workerRecord(world.runID, {
        id,
        parentID: "ses_owner",
        ...(sha === undefined ? {} : { verifier: true, sha }),
      }),
    );
  const complete = () =>
    world.call("ses_owner", { action: "complete", reason: "all checks pass" });
  return { ...world, complete };
}

await test("a verifier records its own verdict, and the record says so", async () => {
  const { call, store, runID } = await verificationRun();

  const result = await call("ses_verifier", receipt());

  expect(result.content).toBe(
    `Recorded PASS for patch ${PATCH} at ${HEAD} from ses_verifier in run ${runID}.`,
  );
  expect(await store.listVerdicts(runID)).toMatchObject([
    {
      verifier: "ses_verifier",
      sessionID: "ses_verifier",
      origin: "verifier",
      head: HEAD,
    },
  ]);
  expect((await call("ses_verifier", { action: "status" })).content).toContain(
    "PASS (recorded by the verifier) for patch",
  );
  expect(
    await rejection(call("ses_verifier", receipt({ verifier: "ses_second" }))),
  ).toBe(
    "A verifier records its own verdict. Omit verifier, or name this session.",
  );
  expect(await rejection(call("ses_verifier", receipt({ evidence: "" })))).toBe(
    "verdict needs patch, head, result and evidence.",
  );
  expect(await rejection(call("ses_author", receipt()))).toBe(
    "This worker was not spawned as a verifier.",
  );
  for (const evidence of [
    "another-workers-check",
    "check-failed",
    "tests passed",
  ])
    expect(
      await rejection(call("ses_verifier", receipt({ evidence }))),
    ).toContain("a finished shell check from its own session");
  expect(
    await rejection(
      call("ses_verifier", receipt({ evidence: "unrelated-command" })),
    ),
  ).toContain("shell command did not match the required check");
  expect(
    await rejection(call("ses_stranger", receipt({ run: runID }))),
  ).toContain("neither the owner nor a recorded worker");
  expect(await store.listVerdicts(runID)).toHaveLength(1);
});

await test("a pending review permission does not block completion using the recorded verifier receipt", async () => {
  const asked = Promise.withResolvers<undefined>();
  const approval = Promise.withResolvers<undefined>();
  const { call, complete } = await verificationRun(
    { head: HEAD, check: CHECK, target: TARGET },
    (permission) => {
      if (permission.action !== "pstack_review") return;
      asked.resolve(undefined);
      return approval.promise;
    },
  );
  const publication = rejection(
    call("ses_verifier", receipt({ review: "Observed check result." })),
  );
  try {
    await asked.promise;
    const result = await Promise.race([
      complete(),
      delay(2_000, undefined, { ref: false }).then(() => {
        throw new Error("Completion waited on the pending review prompt.");
      }),
    ]);
    expect(result.content).toContain("(complete: all checks pass)");
  } finally {
    approval.reject(new Error("Review declined."));
    expect(await publication).toBe("Review declined.");
  }
});

await test("the owner's own record of a verdict never satisfies a required verification", async () => {
  const { call, complete, store, runID } = await verificationRun();
  const refusal = `Run ${runID} requires a passing verdict recorded by an independent verifier at ${HEAD}. None is on file.`;
  expect(await rejection(complete())).toContain(refusal);

  await call("ses_owner", receipt({ verifier: "ses_verifier" }));
  expect(await rejection(complete())).toContain(refusal);

  await store.putVerdict(runID, {
    id: "forged",
    patch: PATCH,
    head: HEAD,
    verifier: "ses_verifier",
    result: "PASS",
    evidence: "claimed by the owner",
    sessionID: "ses_owner",
    origin: "verifier",
    created: Date.now(),
  });
  expect(await rejection(complete())).toContain(refusal);
  expect((await store.getRun(runID))?.status).toBe("active");
});

await test("a verifier receipt completes the run only at the required head and patch", async () => {
  const { call, complete, store, runID } = await verificationRun({
    head: HEAD,
    check: CHECK,
    patch: PATCH,
  });
  const other = "f".repeat(40);

  for (const head of [other, HEAD.slice(0, 7)])
    expect(await rejection(call("ses_verifier", receipt({ head })))).toContain(
      "full head of its verified checkout",
    );
  await call("ses_verifier", receipt({ patch: "someotherpatch" }));
  expect(await rejection(complete())).toContain(
    "cover another head, check, or patch",
  );
  expect((await store.getRun(runID))?.status).toBe("active");

  await call("ses_verifier", receipt());
  expect((await complete()).content).toContain("(complete: all checks pass)");
});

await test("a verifier's latest verdict stands and a moved head makes the old receipt stale", async () => {
  const { call, complete, store, runID } = await verificationRun();
  await call("ses_verifier", receipt({ result: "PASS+NOTES" }));
  await new Promise((resolve) => setTimeout(resolve, 2));
  await call(
    "ses_verifier",
    receipt({ result: "FAIL", evidence: "check-failed" }),
  );
  expect(await rejection(complete())).toContain(
    `a verifier recorded FAIL at ${HEAD}`,
  );

  await new Promise((resolve) => setTimeout(resolve, 2));
  await call("ses_verifier", receipt({ result: "PASS+NOTES" }));
  const moved = MOVED_HEAD;
  await call("ses_owner", {
    action: "update",
    verify: { head: moved, check: CHECK },
  });
  expect(await rejection(complete())).toContain(
    `at ${moved}. 3 verifier verdicts cover another head, check, or patch`,
  );
  await call("ses_second", receipt({ head: moved }));
  expect((await complete()).content).toContain("(complete:");
  expect((await store.getRun(runID))?.verify?.head).toBe(moved);
});

await test("an unverified run stays lightweight, and the requirement is typed, owner-set and permanent", async () => {
  const plain = await setup();
  expect(
    (await plain.call("ses_owner", { action: "complete", reason: "done" }))
      .content,
  ).toContain("(complete: done)");

  const { call, store, runID } = await verificationRun();
  for (const head of ["", "main", "abc12", "g".repeat(40), "a".repeat(65)])
    expect(
      await rejection(
        call("ses_owner", { action: "update", verify: { head, check: CHECK } }),
      ),
    ).toBe("verify needs a full commit SHA.");
  expect(
    await rejection(
      call("ses_verifier", {
        action: "update",
        verify: { head: HEAD, check: CHECK },
      }),
    ),
  ).toBe("Only the run's owner sets its verification.");
  expect(
    await rejection(
      call("ses_owner", {
        action: "start",
        verify: { head: "x", check: CHECK },
      }),
    ),
  ).toContain("is still active");

  await call("ses_owner", { action: "update", phase: "verify" });
  const run = await store.getRun(runID);
  expect(run?.verify).toEqual({ head: HEAD, check: CHECK });
  expect((await call("ses_owner", { action: "status" })).content).toContain(
    `verification required: head ${HEAD}`,
  );
});

await test("verification rejects invalid forge targets before saving the pin", async () => {
  const { call, store, runID } = await verificationRun();
  for (const verify of [
    { head: "a".repeat(64), target: TARGET },
    { head: HEAD, target: { ...TARGET, repository: "project" } },
    { head: HEAD, target: { ...TARGET, pullRequest: 0 } },
    { head: HEAD, target: { ...TARGET, baseRef: "branch.lock" } },
    { head: HEAD, target: { ...TARGET, baseHead: "main" } },
  ]) {
    await expect(
      call("ses_owner", {
        action: "update",
        verify: { ...verify, check: CHECK },
      }),
    ).rejects.toThrow("Verification needs a valid repository");
  }
  expect((await store.getRun(runID))?.verify).toEqual({
    head: HEAD,
    check: CHECK,
  });
  await call("ses_owner", {
    action: "update",
    verify: {
      head: HEAD,
      check: CHECK,
      target: { ...TARGET, baseHead: HEAD.toUpperCase() },
    },
  });
  expect((await store.getRun(runID))?.verify?.target?.baseHead).toBe(HEAD);
});

await test("start can open a run that requires verification, and legacy records without it still load", async () => {
  const harness = toolHarness({ sessions: [{ id: "ses_owner" }] });
  const store = new RunStore(harness.storage);
  await registerRunTool(harness.ctx, store, makeHooks().hooks);
  const execute = harness.tool<RunInput>();
  const started = await execute(
    {
      action: "start",
      goal: "g",
      verify: { head: HEAD, check: CHECK, patch: PATCH },
    },
    toolContext("ses_owner"),
  );
  const runID = String(started.metadata?.["runID"]);
  expect((await store.getRun(runID))?.verify).toEqual({
    head: HEAD,
    check: CHECK,
    patch: PATCH,
  });

  const legacy = await store.createRun("ses_legacy");
  await store.putVerdict(legacy.id, {
    id: "old",
    patch: "p",
    head: "h",
    verifier: "ses_v",
    result: "PASS",
    evidence: "e",
    sessionID: "ses_owner",
    created: 1,
  });
  expect((await store.getRun(legacy.id))?.verify).toBeUndefined();
  expect(await store.listVerdicts(legacy.id)).toMatchObject([{ id: "old" }]);
});

for (const [action, status] of [
  ["pause", "paused"],
  ["block", "blocked"],
  ["complete", "complete"],
  ["stop", "stopped"],
  ["hold", "held"],
] as const)
  await test(`${action} moves the run to ${status}, disarms its wake, and runs the cleanup hooks`, async () => {
    const { call, runID, store, calls } = await setup({
      hooks: {
        paused: (run) => {
          calls.push(`paused:${run.status}`);
          return Promise.resolve([]);
        },
        completed: (run) => {
          calls.push(`completed:${run.status}`);
          return Promise.resolve([]);
        },
      },
    });
    await call("ses_owner", { action: "wake", idle: true });
    calls.length = 0;

    const result = await call("ses_owner", {
      action,
      reason: "because",
    });

    expect(await store.getRun(runID)).toMatchObject({
      status,
      reason: "because",
      wake: { idle: false },
    });
    expect(result.content).toContain(`Run ${runID} (${status}: because)`);
    expect(result.content).toContain("Recorded by session ses_owner.");
    expect(result.content).not.toContain("Could not confirm");
    const cleanup = {
      pause: "paused:paused",
      block: undefined,
      complete: "completed:complete",
      stop: "held:stopped",
      hold: "held:held",
    }[action];
    expect(calls.toSorted()).toEqual(
      [
        ...(cleanup === undefined ? [] : [cleanup]),
        `closed:${status}`,
        "forget:all",
      ].toSorted(),
    );
    expect(calls.at(-1)).toBe("forget:all");
  });

await test("closing without a paused or completed hook falls back to the held hook, and block stops nothing", async () => {
  const { call, calls } = await setup();

  await call("ses_owner", { action: "pause" });
  expect(calls).toEqual(["closed:paused", "forget:all"]);
  calls.length = 0;
  await call("ses_owner", { action: "resume" });
  calls.length = 0;
  await call("ses_owner", { action: "complete", reason: "done" });
  expect(calls).toContain("held:complete");
  expect(calls).toContain("closed:complete");
});

await test("closing needs the owner, the evidence for complete and block, and rejects a run that is already finished", async () => {
  const { call, runID, store } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );

  expect(await rejection(call("ses_worker", { action: "stop" }))).toBe(
    "Only the run's owner session can stop it.",
  );
  expect(await rejection(call("ses_owner", { action: "complete" }))).toBe(
    "complete needs the predicate evidence in reason.",
  );
  expect(
    await rejection(call("ses_owner", { action: "complete", reason: "" })),
  ).toBe("complete needs the predicate evidence in reason.");
  expect(await rejection(call("ses_owner", { action: "block" }))).toBe(
    "block needs the dead end in reason.",
  );
  expect((await store.getRun(runID))?.status).toBe("active");

  await call("ses_owner", { action: "stop" });
  const again = await call("ses_owner", { action: "stop" });
  expect(again.content).toContain("(stopped)");
  expect(await rejection(call("ses_owner", { action: "pause" }))).toBe(
    `Run ${runID} is already stopped.`,
  );
});

await test("failing cleanup hooks are reported to the caller without undoing the close", async () => {
  const { call, runID, store } = await setup({
    hooks: {
      closed: () => Promise.reject(new Error("wake cleanup broke")),
      held: () =>
        Promise.resolve(["ses_w1 is unreachable", "ses_w2 is unreachable"]),
    },
  });

  const result = await call("ses_owner", { action: "stop" });

  expect((await store.getRun(runID))?.status).toBe("stopped");
  expect(result.content).toContain(
    "Could not confirm wake cleanup: Error: wake cleanup broke",
  );
  expect(result.content).toContain(
    "Could not confirm the stop for these workers:\nses_w1 is unreachable\nses_w2 is unreachable",
  );
});

await test("a worker cleanup that throws is listed as a failure to stop", async () => {
  const { call } = await setup({
    hooks: {
      held: () => Promise.reject(new Error("host down")),
    },
  });

  const result = await call("ses_owner", { action: "hold" });

  expect(result.content).toContain(
    "Could not confirm the stop for these workers:\nError: host down",
  );
});

await test("a run that changed between reading and closing is not overwritten", async () => {
  const { call, runID, store, storage } = await setup();
  const originalGet = storage.get.bind(storage);
  let armed = true;
  storage.get = async (key) => {
    const value = await originalGet(key);
    if (armed && key === keys.run(runID)) {
      armed = false;
      await store.updateRun(runID, (current) => ({
        ...current,
        phase: "moved",
      }));
    }
    return value;
  };

  expect(await rejection(call("ses_owner", { action: "stop" }))).toBe(
    `Run ${runID} changed. Read its status before retrying.`,
  );
  expect((await store.getRun(runID))?.status).toBe("active");

  const retry = await call("ses_owner", { action: "stop" });
  expect(retry.content).toContain("(stopped)");
});

await test("resume reactivates a paused or blocked run, but a held run waits for the operator", async () => {
  const { call, runID, store, calls } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );

  expect(await rejection(call("ses_worker", { action: "resume" }))).toBe(
    "Only the run's owner session resumes it.",
  );
  expect(await rejection(call("ses_owner", { action: "resume" }))).toBe(
    `Run ${runID} is active, so it cannot resume.`,
  );
  await call("ses_owner", { action: "pause" });
  calls.length = 0;
  const resumed = await call("ses_owner", { action: "resume" });
  expect(resumed.content).toContain(`Run ${runID} (active: resumed)`);
  expect(calls).toEqual(["opened:active", "forget:all"]);

  await call("ses_owner", { action: "block", reason: "dead end" });
  const unblocked = await call("ses_owner", {
    action: "resume",
    reason: "found a way",
  });
  expect(unblocked.content).toContain("(active: found a way)");

  await call("ses_owner", { action: "hold" });
  expect(await rejection(call("ses_owner", { action: "resume" }))).toBe(
    `Run ${runID} is held. The operator releases it first.`,
  );
  await call("ses_owner", { action: "stop" });
  expect(await rejection(call("ses_owner", { action: "resume" }))).toBe(
    `Run ${runID} is stopped, so it cannot resume.`,
  );
});

await test("resume does not overwrite a run that changed while it was being read", async () => {
  const { call, runID, store, storage } = await setup();
  await call("ses_owner", { action: "pause" });
  const originalGet = storage.get.bind(storage);
  storage.get = async (key) => {
    const value = await originalGet(key);
    if (key === keys.run(runID)) {
      storage.get = originalGet;
      await store.updateRun(runID, (current) => ({
        ...current,
        phase: "moved",
      }));
    }
    return value;
  };

  expect(await rejection(call("ses_owner", { action: "resume" }))).toBe(
    `Run ${runID} changed. Read its status before retrying.`,
  );
  expect((await store.getRun(runID))?.status).toBe("paused");
});

await test("an operator hold stays in effect until release or terminal stop", async () => {
  const { call, runID, store } = await setup();
  await call("ses_owner", { action: "hold" });
  for (const action of ["pause", "block", "complete"] as const) {
    await expect(
      call("ses_owner", { action, reason: "owner disposition" }),
    ).rejects.toThrow("The operator releases it first.");
  }
  expect((await store.getRun(runID))?.status).toBe("held");
  await call("ses_owner", { action: "stop" });
  expect((await store.getRun(runID))?.status).toBe("stopped");
});

await test("release asks the operator, then moves a held run to paused", async () => {
  const { call, runID, store, permissionCalls, calls } = await setup();
  await store.putWorker(
    workerRecord(runID, { id: "ses_worker", parentID: "ses_owner" }),
  );

  expect(await rejection(call("ses_worker", { action: "release" }))).toBe(
    "Only the run's owner session releases it.",
  );
  expect(await rejection(call("ses_owner", { action: "release" }))).toBe(
    `Run ${runID} is active, not held.`,
  );
  await call("ses_owner", { action: "hold" });
  permissionCalls.length = 0;
  calls.length = 0;

  const result = await call("ses_owner", {
    action: "release",
    reason: "operator said go",
  });

  expect(
    permissionCalls.map((entry) => [entry.action, entry.resources, entry.save]),
  ).toEqual([
    ["pstack_run", ["release"], ["release"]],
    ["pstack_release", [runID], []],
  ]);
  expect(await store.getRun(runID)).toMatchObject({
    status: "paused",
    reason: "operator said go",
  });
  expect(result.content).toContain(`Run ${runID} (paused: operator said go)`);
  expect(calls).toEqual(["forget:all"]);
  expect(await rejection(call("ses_owner", { action: "release" }))).toBe(
    `Run ${runID} is paused, not held.`,
  );
});

await test("release without a reason records the operator's release, and a refused prompt leaves the run held", async () => {
  let refuse = false;
  const { call, runID, store } = await setup({
    onPermission: (permission) => {
      if (refuse && permission.action === "pstack_release")
        throw new Error("The operator refused.");
    },
  });
  await call("ses_owner", { action: "hold" });

  refuse = true;
  expect(await rejection(call("ses_owner", { action: "release" }))).toBe(
    "The operator refused.",
  );
  expect((await store.getRun(runID))?.status).toBe("held");

  refuse = false;
  const result = await call("ses_owner", { action: "release" });
  expect(result.content).toContain("(paused: released by the operator)");
});

await test("a run that changed while the release prompt was pending is not overwritten", async () => {
  const interference: { change?: () => Promise<unknown> } = {};
  const { call, runID, store } = await setup({
    onPermission: async (permission) => {
      if (permission.action === "pstack_release") await interference.change?.();
    },
  });
  await call("ses_owner", { action: "hold" });
  interference.change = () =>
    store.updateRun(runID, (current) => ({ ...current, phase: "moved" }));

  expect(await rejection(call("ses_owner", { action: "release" }))).toBe(
    `Run ${runID} changed while approval was pending. Read its status before retrying.`,
  );
  expect((await store.getRun(runID))?.status).toBe("held");
});

await test("armAutomation refuses a closed run, a disarmed ID and a second armed trigger of the same kind", async () => {
  const store = new RunStore(new MemoryStorage());
  const run = await store.createRun("ses_owner");
  const timer = (id: string, state: "armed" | "disarmed" = "armed") =>
    automationRecord(id, { trigger: "timer", state });

  await store.armAutomation(run.id, timer("aut_1"));
  await store.armAutomation(run.id, timer("aut_1"));
  await store.armAutomation(run.id, {
    ...automationRecord("aut_event"),
    trigger: "event",
  });
  await expect(store.armAutomation(run.id, timer("aut_2"))).rejects.toThrow(
    "This run already has an armed timer. Disarm it before replacing it.",
  );
  await store.putAutomation(run.id, timer("aut_1", "disarmed"));
  await expect(store.armAutomation(run.id, timer("aut_1"))).rejects.toThrow(
    "Automation aut_1 was already disarmed.",
  );
  await store.armAutomation(run.id, timer("aut_3"));
  expect(
    (await store.listAutomations(run.id)).map((entry) => entry.id).toSorted(),
  ).toEqual(["aut_1", "aut_3", "aut_event"]);

  await store.updateRun(run.id, (current) => ({
    ...current,
    status: "paused",
  }));
  await expect(store.armAutomation(run.id, timer("aut_4"))).rejects.toThrow(
    `Run ${run.id} is no longer active.`,
  );
  await expect(
    store.armAutomation("run_missing", timer("aut_5")),
  ).rejects.toThrow("Run run_missing is no longer active.");
});

await test("the remote worker hold stored by the plugin overrides the held flag in the session marker", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const harness = toolHarness({
    storage,
    sessions: [
      {
        id: "ses_remote",
        metadata: { pstack: { parentID: "ses_owner", remote: true } },
      },
      {
        id: "ses_marked_held",
        metadata: {
          pstack: { parentID: "ses_owner", remote: true, held: true },
        },
      },
      {
        id: "ses_local",
        metadata: { pstack: { parentID: "ses_owner", held: true } },
      },
    ],
  });
  const boundary = async (sessionID: string) =>
    workerBoundary(
      harness.ctx,
      store,
      await harness.ctx.session.get({ sessionID }),
    );

  expect(await boundary("ses_remote")).toMatchObject({ held: false });
  await store.putWorkerHold("ses_remote", true);
  expect(await boundary("ses_remote")).toMatchObject({ held: true });
  await store.putWorkerHold("ses_marked_held", false);
  expect(await boundary("ses_marked_held")).toMatchObject({ held: false });
  await store.putWorkerHold("ses_local", false);
  expect(await boundary("ses_local")).toMatchObject({ held: true });
});

await test("worker progress is read from session metadata, keeping only strings", () => {
  expect(reportedProgress(undefined)).toEqual({});
  expect(reportedProgress({ "pstack-progress": "nope" })).toEqual({});
  expect(reportedProgress({ "pstack-progress": ["a"] })).toEqual({});
  expect(
    reportedProgress({
      "pstack-progress": {
        phase: "p",
        checkpoint: 3,
        trail: "t",
        branch: "b",
        other: "x",
        receipts: ["a", 1, "b"],
      },
    }),
  ).toEqual({ phase: "p", trail: "t", branch: "b", receipts: ["a", "b"] });
  expect(reportedProgress({ "pstack-progress": { phase: "p" } })).toEqual({
    phase: "p",
    receipts: [],
  });
});

await test("a run describes its reason, filled fields and continuation, and errors become text", async () => {
  const store = new RunStore(new MemoryStorage());
  const run = await store.createRun("ses_owner", { goal: "g", phase: "" });

  expect(describeRun(run)).toBe(
    [
      `Run ${run.id} (active), owned by session ses_owner`,
      "goal: g",
      "idle continuation: off, round 0",
    ].join("\n"),
  );
  expect(
    describeRun({
      ...run,
      status: "blocked",
      reason: "stuck",
      wake: { idle: true, round: 3, quiet: "waiting on CI" },
    }),
  ).toBe(
    [
      `Run ${run.id} (blocked: stuck), owned by session ses_owner`,
      "goal: g",
      "idle continuation: armed, round 3 (quiet: waiting on CI)",
    ].join("\n"),
  );
  expect(errorText(new Error("boom"))).toBe("boom");
  expect(errorText({ message: "plain object" })).toBe("plain object");
  expect(errorText("text")).toBe("text");
  expect(errorText(null)).toBe("null");
  expect(errorText(42)).toBe("42");
});

await test("verdicts of a run are listed, and deleting the run removes them", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  const other = await store.createRun("ses_other");
  const verdict = (id: string) => ({
    id,
    patch: "p",
    head: "h",
    verifier: "ses_v",
    result: "PASS" as const,
    evidence: "e",
    sessionID: "ses_owner",
    created: 1,
  });
  await store.putVerdict(run.id, verdict("v1"));
  await store.putVerdict(run.id, verdict("v2"));
  await store.putVerdict(other.id, verdict("v3"));

  expect(
    (await store.listVerdicts(run.id)).map((entry) => entry.id).toSorted(),
  ).toEqual(["v1", "v2"]);
  await store.deleteRun(run.id);
  expect(await store.listVerdicts(run.id)).toEqual([]);
  expect((await store.listVerdicts(other.id)).map((entry) => entry.id)).toEqual(
    ["v3"],
  );
});
