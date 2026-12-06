import {
  after as afterAll,
  before as beforeAll,
  describe,
  mock,
  test,
} from "node:test";
import { expect } from "expect";
import type {
  RunRecord,
  WorkerRecord,
} from "../../plugins/pstack/src/run-state.ts";
import { workerRecord } from "./fakes.ts";
import {
  type Fixture,
  fixture,
  spawnInput,
  world,
  type WorldOptions,
} from "./workers-world.ts";
import {
  addFixtureRemote,
  BOX,
  type HostScript,
  remoteHost,
  remoteWorkerWorld,
  useRemoteHosts,
} from "./workers-remote-host.ts";
import {
  errorMessage as message,
  io,
  must,
  text,
  toResult,
  until,
} from "./strict.ts";

let fx: Fixture;
let sha: string;
const signal = new AbortController().signal;

await describe("hosted and remote worker bookkeeping", async () => {
  beforeAll(async () => {
    fx = await fixture();
    sha = await addFixtureRemote(fx);
  });
  afterAll(async () => {
    await fx.dispose();
  });

  async function remoteWorld(
    script: Partial<HostScript> = {},
    options: WorldOptions = {},
  ) {
    const t = remoteWorkerWorld(fx, { sha, ...script }, options, 300);
    const { w, workers } = t;
    const spawned = await toResult(
      workers.spawn(spawnInput({ host: "box", ref: "main", sha }), w.context),
    );
    const sessionID = text(spawned.metadata["sessionID"]);
    const runID = text(spawned.metadata["runID"]);
    const record = async () => must(await w.store.getWorker(runID, sessionID));
    return {
      ...t,
      sessionID,
      runID,
      record,
      setState: (state: WorkerRecord["state"]) =>
        w.store.updateWorker(runID, sessionID, (worker) => ({
          ...worker,
          state,
        })),
      followUp: (extra: Record<string, unknown> = {}) =>
        workers.spawn(
          spawnInput({ sessionID, prompt: "next step", ...extra }),
          w.context,
        ),
    };
  }

  await test("a follow-up reaches a remote worker's host after resuming its descendants, and sends the prompt as written", async () => {
    const t = await remoteWorld();
    try {
      await t.setState("idle");
      const before = t.host.prompts.length;
      const result = await toResult(t.followUp());
      expect(result.metadata).toEqual({
        sessionID: t.sessionID,
        status: "running",
        runID: t.runID,
      });
      expect(result.content).toContain(`Sent the follow-up to ${t.sessionID}`);
      expect(t.host.controls.at(-1)).toEqual({
        sessionID: t.sessionID,
        runID: t.runID,
        action: "resume",
      });
      expect(t.host.prompts.slice(before)).toEqual([
        { sessionID: t.sessionID, text: "next step" },
      ]);
      expect((await t.record()).state).toBe("running");
      expect(
        t.w.log.permissions.filter((p) => p.action === "subagent").length,
      ).toBe(2);
    } finally {
      t.done();
    }
  });

  await test("a remote follow-up that cannot resume descendants, or whose run was held meanwhile, sends nothing and restores the worker's state", async () => {
    const t = await remoteWorld();
    try {
      await t.setState("idle");
      const before = t.host.prompts.length;
      t.host.state.controlFailures = ["leaf: unreachable"];
      expect(await message(t.followUp())).toContain(
        "Could not resume descendants of " +
          t.sessionID +
          ": leaf: unreachable",
      );
      expect(t.host.prompts).toHaveLength(before);
      expect((await t.record()).state).toBe("idle");

      t.host.state.controlFailures = [];
      let calls = 0;
      t.host.state.onControl = async () => {
        calls++;
        if (calls === 1)
          await t.w.store.updateRun(t.runID, (run) => ({
            ...run,
            status: "held",
          }));
      };
      const held = await message(t.followUp());
      expect(held).toBe(`Run ${t.runID} is no longer active.`);
      expect(t.host.controls.map((c) => c["action"]).slice(-2)).toEqual([
        "resume",
        "hold",
      ]);
      expect(t.host.prompts).toHaveLength(before);
      expect((await t.record()).state).toBe("idle");
    } finally {
      t.done();
    }
  });

  await test("a hold that fails to restore after a mid-flight stop is reported next to the original error", async () => {
    const t = await remoteWorld();
    try {
      await t.setState("idle");
      let calls = 0;
      t.host.state.onControl = async () => {
        calls++;
        if (calls === 1)
          await t.w.store.updateRun(t.runID, (run) => ({
            ...run,
            status: "held",
          }));
        if (calls === 2) throw new Error("broker cold");
      };
      const error = await message(t.followUp());
      expect(error).toContain(`Run ${t.runID} is no longer active.`);
      expect(error).toContain("broker cold");

      await t.setState("idle");
      await t.w.store.updateRun(t.runID, (run) => ({
        ...run,
        status: "active",
      }));
      calls = 0;
      t.host.state.controlFailures = ["leaf: still running"];
      t.host.state.onControl = async () => {
        calls++;
        if (calls === 1)
          await t.w.store.updateRun(t.runID, (run) => ({
            ...run,
            status: "held",
          }));
      };
      const failed = await message(t.followUp());
      expect(failed).toContain("is no longer active");
      expect(failed).toContain("leaf: still running");
    } finally {
      t.done();
    }
  });

  await test("a remote follow-up to a worker that is gone, or whose host is no longer configured, is refused", async () => {
    const t = await remoteWorld();
    try {
      await t.setState("removed");
      expect(await message(t.followUp())).toContain(
        "is removed. Start a fresh one",
      );
      await t.setState("lost");
      expect(await message(t.followUp())).toContain(
        "is lost. Start a fresh one",
      );
      await t.setState("idle");
      const stray = t.w.workers({ hosts: [] });
      expect(
        await message(
          stray.spawn(spawnInput({ sessionID: t.sessionID }), t.w.context),
        ),
      ).toContain(
        "Host box for worker " +
          t.sessionID +
          " is no longer configured at its original URL",
      );
      expect((await t.record()).state).toBe("idle");

      await t.w.store.updateWorker(t.runID, t.sessionID, (worker) => ({
        ...worker,
        directory: "",
      }));
      expect(await message(t.followUp({ exclude: ["x/y#z"] }))).toBeDefined();
    } finally {
      t.done();
    }
  });

  await test("a remote follow-up keeps a legacy per-role agent name off the host by switching back to the base agent", async () => {
    const t = await remoteWorld();
    try {
      await t.setState("idle");
      await t.w.store.updateWorker(t.runID, t.sessionID, (worker) => ({
        ...worker,
        role: "swarm workers",
        seat: 2,
      }));
      must(t.host.sessions.get(t.sessionID)).agent =
        "pstack-general-swarm-workers-2";
      await t.followUp();
      expect(t.host.calls).toContain("session.switchAgent");
      expect(must(t.host.sessions.get(t.sessionID)).agent).toBe("general");

      await t.setState("idle");
      must(t.host.sessions.get(t.sessionID)).agent = "poteto-agent";
      const switches = t.host.calls.filter(
        (c) => c === "session.switchAgent",
      ).length;
      await t.followUp();
      expect(
        t.host.calls.filter((c) => c === "session.switchAgent"),
      ).toHaveLength(switches);
    } finally {
      t.done();
    }
  });

  await test("a remote follow-up refuses a model the run rejected, whether the session, the host's agent or the record names it", async () => {
    const rejected = "anthropic/claude-opus-5-5#high";
    const t = await remoteWorld({
      agentModel: {
        providerID: "anthropic",
        id: "claude-opus-5-5",
        variant: "high",
      },
    });
    try {
      await t.setState("idle");
      expect(await message(t.followUp({ exclude: [rejected] }))).toContain(
        "was already rejected",
      );

      delete must(t.host.sessions.get(t.sessionID)).model;
      expect(await message(t.followUp({ exclude: [rejected] }))).toContain(
        "was already rejected",
      );
    } finally {
      t.done();
    }
  });

  await test("a remote follow-up falls back to the recorded model when neither the session nor the host's agent names one", async () => {
    const t = await remoteWorld();
    try {
      await t.setState("idle");
      delete must(t.host.sessions.get(t.sessionID)).model;
      must(t.host.sessions.get(t.sessionID)).agent = "pstack-general-bug-fix-1";
      await t.w.store.updateWorker(t.runID, t.sessionID, (worker) => ({
        ...worker,
        role: "bug-fix",
        seat: 1,
        model: "openai/gpt-6-terra#low",
      }));
      expect(
        await message(t.followUp({ exclude: ["openai/gpt-6-terra#low"] })),
      ).toContain("was already rejected");
      expect((await t.record()).state).toBe("idle");
      expect(t.host.prompts).toHaveLength(1);
    } finally {
      t.done();
    }
  });

  await test("an unreachable or mismatched remote session cannot supply a worker's transcript", async () => {
    const t = await remoteWorld();
    try {
      t.host.messages.set(t.sessionID, [{ id: "m1", type: "user" }]);
      expect(await t.workers.remoteContext(await t.record())).toEqual([
        { id: "m1", type: "user" },
      ]);
      expect(
        await message(
          t.workers.remoteContext({
            ...(await t.record()),
            runID: "run_other",
          }),
        ),
      ).toContain("no longer matches the recorded worker");
      expect(
        await message(
          t.workers.remoteContext({
            ...(await t.record()),
            directory: "/elsewhere",
          }),
        ),
      ).toContain("no longer matches the recorded worker");
    } finally {
      t.done();
    }
  });

  await test("a worker on a host nothing answers at fails with the connection error", async () => {
    const w = world(fx, {
      hosts: [
        {
          name: "down",
          url: "http://127.0.0.1:1",
          directory: "/srv",
          headers: { authorization: "Bearer test" },
        },
      ],
    });
    const run = await w.store.ensureRun("ses_parent");
    const record = workerRecord(run.id, {
      id: "ses_down",
      placement: "host",
      linked: false,
      host: { name: "down", url: "http://127.0.0.1:1" },
      directory: "/srv/wt",
    });
    await expect(w.workers().remoteContext(record)).rejects.toBeDefined();
    const progress = await w
      .workers()
      .refreshRemoteProgress({ ...run }, signal);
    expect(progress.unreachable).toEqual([]);
    await w.store.putWorker(record);
    const reached = await w.workers().refreshRemoteProgress(run, signal);
    expect(reached).toEqual({ descendants: [], unreachable: ["ses_down"] });
  });

  async function hosted(options: WorldOptions = {}) {
    const w = world(fx, {
      hosts: [
        BOX,
        { name: "leaf", url: "https://leaf.invalid", directory: "/srv/leaf" },
      ],
      callerMetadata: {
        pstack: {
          parentID: "ses_owner",
          ownerID: "ses_owner",
          runID: "run_hosted",
          remote: true,
          depth: 1,
        },
      },
      ...options,
    });
    const run: RunRecord = await w.store.mirrorRun("run_hosted", "ses_owner");
    return { w, run };
  }

  const nativeChild = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    parentID: "ses_parent",
    agent: "general",
    title: "native",
    location: { directory: fx.project },
    time: {
      created: Date.now() + 1,
      updated: Date.now() + 1,
      busy: 5,
      idle: 1,
    },
    ...extra,
  });

  await test("a hosted worker's tree lists its local children, native sessions it did not record and its remote descendants, and refuses a session that is not its own", async () => {
    const { w, run } = await hosted();
    const leaf = remoteHost({ sha });
    const spy = useRemoteHosts({
      "https://leaf.invalid": leaf,
      [BOX.url]: remoteHost({ sha }),
    });
    try {
      await w.store.putWorker(
        workerRecord(run.id, { id: "ses_local_child", state: "idle" }),
      );
      await w.store.putWorker(
        workerRecord(run.id, { id: "ses_gone", state: "removed" }),
      );
      await w.store.putWorker(
        workerRecord(run.id, {
          id: "ses_leaf",
          placement: "host",
          linked: false,
          host: { name: "leaf", url: "https://leaf.invalid" },
          directory: "/srv/leaf/wt",
        }),
      );
      w.sessions.set("ses_native", nativeChild("ses_native", { metadata: {} }));
      w.sessions.set(
        "ses_other_run",
        nativeChild("ses_other_run", {
          metadata: { pstack: { parentID: "ses_parent", runID: "run_else" } },
        }),
      );
      w.sessions.set(
        "ses_same_run",
        nativeChild("ses_same_run", {
          agent: undefined,
          title: undefined,
          metadata: { pstack: { parentID: "ses_parent", runID: "run_hosted" } },
          time: { created: Date.now() + 1, updated: 5, busy: 0, idle: 3 },
        }),
      );
      leaf.sessions.set("ses_leaf", {
        id: "ses_leaf",
        location: { directory: "/srv/leaf/wt" },
        metadata: {
          pstack: { parentID: "ses_parent", runID: "run_hosted" },
          "pstack-progress": {
            phase: "verify",
            checkpoint: "abc123",
            receipts: ["r1", 3],
          },
        },
      });
      leaf.state.treeWorkers = [
        {
          id: "ses_grandchild",
          runID: "run_hosted",
          parentID: "ses_leaf",
          agent: "general",
          description: "g",
          placement: "here",
          linked: true,
          state: "running",
          created: 1,
          updated: 1,
        },
      ];
      leaf.state.treeUnreachable = ["ses_unreachable"];

      const tree = await w
        .workers()
        .hostedTree("ses_parent", "run_hosted", signal);
      const byID = new Map(tree.workers.map((worker) => [worker.id, worker]));
      expect([...byID.keys()].toSorted()).toEqual([
        "ses_grandchild",
        "ses_leaf",
        "ses_local_child",
        "ses_native",
        "ses_same_run",
      ]);
      expect(byID.get("ses_native")).toMatchObject({
        agent: "general",
        description: "native",
        state: "running",
        placement: "here",
        linked: true,
      });
      expect(byID.get("ses_same_run")).toMatchObject({
        agent: "unknown",
        description: "native child",
        state: "idle",
      });
      expect(byID.get("ses_grandchild")?.host).toEqual({
        name: "leaf",
        url: "https://leaf.invalid",
      });
      expect(tree.unreachable).toEqual(["ses_unreachable"]);
      expect(await w.store.getWorker("run_hosted", "ses_leaf")).toMatchObject({
        phase: "verify",
        checkpoint: "abc123",
        receipts: ["r1"],
      });

      leaf.state.treeWorkers = leaf.state.treeWorkers.map((child) => ({
        ...child,
        runID: "run_other",
      }));
      const foreign = await w
        .workers()
        .hostedTree("ses_parent", "run_hosted", signal);
      expect(foreign.workers.map((worker) => worker.id)).not.toContain(
        "ses_grandchild",
      );
      expect(foreign.unreachable).toContain("ses_leaf");

      expect(
        await message(
          w.workers().hostedTree("ses_parent", "run_other", signal),
        ),
      ).toContain("not a worker of this run at this host location");
      expect(
        await message(
          w.workers().hostedTree("ses_missing", "run_hosted", signal),
        ),
      ).toContain("Session not found");
      Object.assign(must(w.sessions.get("ses_parent")), {
        location: { directory: "/elsewhere" },
      });
      expect(
        await message(
          w.workers().hostedTree("ses_parent", "run_hosted", signal),
        ),
      ).toContain("not a worker of this run at this host location");
    } finally {
      spy.mock.restore();
    }
  });

  await test("holding a hosted worker interrupts it and every descendant, and reports each failure by session", async () => {
    const { w, run } = await hosted();
    const leaf = remoteHost({ sha });
    const spy = useRemoteHosts({
      "https://leaf.invalid": leaf,
      [BOX.url]: remoteHost({ sha }),
    });
    try {
      await w.store.putWorker(workerRecord(run.id, { id: "ses_local_child" }));
      await w.store.putWorker(
        workerRecord(run.id, {
          id: "ses_leaf",
          placement: "host",
          linked: false,
          host: { name: "leaf", url: "https://leaf.invalid" },
          directory: "/srv/leaf/wt",
        }),
      );
      leaf.state.jobs = [{ id: "job_1" }, { id: "job_2" }];
      const workers = w.workers();
      const held = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "hold",
          notice: "Stand down.",
        },
        signal,
      );
      expect(held.failures).toEqual([]);
      expect(await w.store.workerHold("ses_parent")).toMatchObject({
        held: true,
      });
      expect(w.log.interrupted.map((i) => i.sessionID).toSorted()).toEqual([
        "ses_local_child",
        "ses_parent",
      ]);
      expect(w.log.synthetic.map((s) => s.text)).toEqual([
        "Stand down.",
        "Stand down.",
      ]);
      expect(leaf.controls).toEqual([
        {
          sessionID: "ses_leaf",
          runID: "run_hosted",
          action: "hold",
          notice: "Stand down.",
        },
      ]);
      expect(leaf.state.cancelled).toEqual(["job_1", "job_2"]);

      leaf.fail("rpc.controlWorker");
      const failing = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "hold",
        },
        signal,
      );
      expect(failing.failures).toEqual(["ses_leaf: rpc.controlWorker failed"]);

      Object.assign(w.ctx.session, {
        interrupt: io(() => {
          throw new Error("interrupt unavailable");
        }),
      });
      const rootFailing = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "hold",
        },
        signal,
      );
      expect(rootFailing.failures).toContain(
        "ses_parent: interrupt unavailable",
      );

      Object.assign(w.ctx.session, {
        list: io(() => {
          throw new Error("listing unavailable");
        }),
      });
      const treeFailing = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "hold",
        },
        signal,
      );
      expect(treeFailing.failures).toContain(
        "ses_parent descendants: listing unavailable",
      );
    } finally {
      spy.mock.restore();
    }
  });

  await test("resuming a hosted worker clears its holds, and a failed descendant keeps a worker that was already held under hold", async () => {
    const { w, run } = await hosted();
    const leaf = remoteHost({ sha });
    const spy = useRemoteHosts({
      "https://leaf.invalid": leaf,
      [BOX.url]: remoteHost({ sha }),
    });
    try {
      await w.store.putWorker(workerRecord(run.id, { id: "ses_local_child" }));
      await w.store.putWorker(
        workerRecord(run.id, {
          id: "ses_leaf",
          placement: "host",
          linked: false,
          host: { name: "leaf", url: "https://leaf.invalid" },
          directory: "/srv/leaf/wt",
        }),
      );
      const workers = w.workers();
      await w.store.putWorkerHold("ses_parent", true);
      await w.store.putWorkerHold("ses_local_child", true);
      const resumed = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "resume",
        },
        signal,
      );
      expect(resumed.failures).toEqual([]);
      expect(await w.store.workerHold("ses_parent")).toEqual({ held: false });
      expect(await w.store.workerHold("ses_local_child")).toEqual({
        held: false,
      });
      expect(must(leaf.controls.at(-1))["action"]).toBe("resume");

      await w.store.putWorkerHold("ses_parent", true);
      leaf.state.controlFailures = ["deep: stuck"];
      const failed = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "resume",
        },
        signal,
      );
      expect(failed.failures).toEqual([
        "deep: stuck",
        "restore hold: deep: stuck",
      ]);
      expect(await w.store.workerHold("ses_parent")).toMatchObject({
        held: true,
      });
      expect(leaf.controls.map((c) => c["action"]).slice(-2)).toEqual([
        "resume",
        "hold",
      ]);

      leaf.state.controlFailures = [];
      leaf.fail("rpc.controlWorker");
      const rejected = await workers.controlHostedWorker(
        {
          sessionID: "ses_parent",
          runID: "run_hosted",
          action: "resume",
        },
        signal,
      );
      expect(rejected.failures[0]).toBe("ses_leaf: rpc.controlWorker failed");
      expect(
        rejected.failures.some((failure) =>
          failure.startsWith("restore hold: ses_leaf"),
        ),
      ).toBe(true);
    } finally {
      spy.mock.restore();
    }
  });

  await test("a run's remote workers report progress, and an unreachable or mismatched one is named instead of trusted", async () => {
    const t = await remoteWorld();
    try {
      must(t.host.sessions.get(t.sessionID)).metadata = {
        pstack: { parentID: "ses_parent", runID: t.runID },
        "pstack-progress": { phase: "build", receipts: ["a", "b"] },
      };
      t.host.state.treeWorkers = [
        {
          id: "ses_child_remote",
          runID: t.runID,
          parentID: t.sessionID,
          agent: "general",
          description: "c",
          placement: "here",
          linked: true,
          state: "idle",
          created: 1,
          updated: 1,
        },
      ];
      const run = must(await t.w.store.getRun(t.runID));
      const first = await t.workers.refreshRemoteProgress(run, signal);
      expect(first.unreachable).toEqual([]);
      expect(first.descendants).toMatchObject([
        { id: "ses_child_remote", host: { name: "box" } },
      ]);
      expect(await t.record()).toMatchObject({
        phase: "build",
        receipts: ["a", "b"],
      });
      const stamp = (await t.record()).updated;
      await t.workers.refreshRemoteProgress(run, signal);
      expect((await t.record()).updated).toBe(stamp);

      must(t.host.sessions.get(t.sessionID)).metadata = {
        pstack: { parentID: "ses_parent", runID: "run_other" },
      };
      expect(
        (await t.workers.refreshRemoteProgress(run, signal)).unreachable,
      ).toEqual([t.sessionID]);
      must(t.host.sessions.get(t.sessionID)).metadata = {
        pstack: { parentID: "ses_parent", runID: t.runID },
      };
      must(t.host.sessions.get(t.sessionID)).location = { directory: "/moved" };
      expect(
        (await t.workers.refreshRemoteProgress(run, signal)).unreachable,
      ).toEqual([t.sessionID]);

      await t.setState("removed");
      expect(await t.workers.refreshRemoteProgress(run, signal)).toEqual({
        descendants: [],
        unreachable: [],
      });
    } finally {
      t.done();
    }
  });

  await test("stopping a run interrupts local workers and holds remote ones, announcing the stop to each", async () => {
    const t = await remoteWorld();
    try {
      await t.w.store.putWorker(
        workerRecord(t.runID, {
          id: "ses_local_runner",
          linked: false,
          state: "running",
        }),
      );
      t.w.sessions.set("ses_local_runner", {
        id: "ses_local_runner",
        projectID: "prj",
        location: { directory: fx.project },
      });
      t.host.state.jobs = [{ id: "job_x" }];
      const run = must(await t.w.store.getRun(t.runID));
      const failures = await t.workers.halt(run, "The run stopped.");
      expect(failures).toEqual([]);
      expect(t.w.log.interrupted.map((entry) => entry.sessionID)).toContain(
        "ses_local_runner",
      );
      expect(t.w.log.synthetic.map((entry) => entry.text)).toContain(
        "The run stopped.",
      );
      expect(t.host.controls.at(-1)).toMatchObject({
        action: "hold",
        notice: "The run stopped.",
      });
      expect(t.host.state.cancelled).toEqual(["job_x"]);

      t.host.fail("rpc.controlWorker");
      const failed = await t.workers.halt(run, "again");
      expect(failed).toEqual([`${t.sessionID}: rpc.controlWorker failed`]);
      expect(t.host.calls).toContain("session.interrupt");

      t.host.fail("session.interrupt");
      expect(await t.workers.halt(run, "third")).toEqual([
        `${t.sessionID}: rpc.controlWorker failed (session.interrupt failed)`,
      ]);
    } finally {
      t.done();
    }
  });

  await test("interrupting a running run cancels the jobs of its remote workers directly and reports what fails", async () => {
    const t = await remoteWorld();
    try {
      t.host.state.jobs = [{ id: "job_1" }, { id: "job_2" }];
      const run = must(await t.w.store.getRun(t.runID));
      expect(await t.workers.interruptRunning(run)).toEqual([]);
      expect(t.host.state.cancelled).toEqual(["job_1", "job_2"]);
      expect(t.host.controls.filter((c) => c["action"] === "hold")).toEqual([]);

      t.host.fail("job.list");
      expect(await t.workers.interruptRunning(run)).toEqual([
        `${t.sessionID}: job.list failed`,
      ]);
      t.host.heal("job.list");
      await t.setState("idle");
      expect(await t.workers.interruptRunning(run)).toEqual([]);
    } finally {
      t.done();
    }
  });

  await test("a dropped event stream reconnects with a warning, and a watch on a removed worker does not start", async () => {
    const warn = mock.method(console, "warn", () => undefined);
    const t = await remoteWorld();
    try {
      expect(t.host.state.streams).toBe(1);
      t.host.fail("stream");
      t.host.push({
        id: "evt_x",
        created: 1,
        type: "session.execution.succeeded",
        data: { sessionID: "ses_nobody" },
      });
      await until(() => t.host.state.streams === 2);
      expect(
        warn.mock.calls.some((call) =>
          String(call.arguments[0]).includes("will reconnect"),
        ),
      ).toBe(true);

      await t.setState("removed");
      const gone = { ...(await t.record()), id: "ses_unwatched" };
      await t.w.store.putWorker(gone);
      const before = t.host.state.streams;
      await t.workers.watchRemote(gone);
      expect(t.host.state.streams).toBe(before);
      await t.workers.watchRemote({ ...gone, id: "ses_never_recorded" });
      expect(t.host.state.streams).toBe(before);
    } finally {
      t.done();
      warn.mock.restore();
    }
  });

  await test("reconciling at startup watches the remote workers that were still running or idle, and leaves failed ones alone", async () => {
    const host = remoteHost({ sha });
    const w = world(fx, { hosts: [BOX] });
    const spy = useRemoteHosts({ [BOX.url]: host });
    const workers = w.workers({ watchTimeout: 300 });
    try {
      const run = await w.store.ensureRun("ses_parent");
      for (const [id, state] of [
        ["ses_r1", "running"],
        ["ses_r2", "idle"],
        ["ses_r3", "failed"],
      ] as const)
        await w.store.putWorker(
          workerRecord(run.id, {
            id,
            state,
            placement: "host",
            linked: false,
            host: { name: "box", url: BOX.url },
            directory: "/srv/host-wt",
          }),
        );
      await workers.reconcile([run]);
      expect(host.state.streams).toBe(2);
    } finally {
      workers.dispose();
      spy.mock.restore();
    }
  });
});
