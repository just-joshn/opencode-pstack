import { test } from "node:test";
import { expect } from "expect";
import { keys, RunStore } from "../../plugins/pstack/src/run-state.ts";
import { fakeCtx, MemoryStorage, workerRecord } from "./fakes.ts";

await test("a decision made on stale run state is dropped instead of overwriting the newer state", async () => {
  const store = new RunStore(new MemoryStorage());
  const run = await store.createRun("ses_owner", { goal: "g" });
  const paused = await store.updateRun(run.id, (current) => ({
    ...current,
    status: "paused",
  }));
  expect(paused?.status).toBe("paused");
  expect(
    await store.updateRun(
      run.id,
      (current) => ({ ...current, wake: { ...current.wake, round: 9 } }),
      run,
    ),
  ).toBeUndefined();
  expect((await store.getRun(run.id))?.wake.round).toBe(0);
  expect(
    await store.updateRun("run_missing", (current) => current),
  ).toBeUndefined();
});

await test("a session's run is found through its mode, its worker record, its metadata or its ancestors", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  await store.putMode("ses_owner", { mode: "one-shot", runID: run.id });
  await store.putWorker(
    workerRecord(run.id, { id: "ses_worker", parentID: "ses_owner" }),
  );
  const { ctx } = fakeCtx({
    storage,
    sessions: [
      { id: "ses_owner" },
      { id: "ses_worker", parentID: "ses_owner" },
      { id: "ses_grandchild", parentID: "ses_worker" },
      { id: "ses_marked", metadata: { pstack: { runID: run.id } } },
      { id: "ses_stranger" },
    ],
  });
  for (const sessionID of [
    "ses_owner",
    "ses_worker",
    "ses_grandchild",
    "ses_marked",
  ])
    expect((await store.runForSession(ctx, sessionID))?.id).toBe(run.id);
  expect(await store.runForSession(ctx, "ses_stranger")).toBeUndefined();
  expect(await store.runForSession(ctx, "ses_gone")).toBeUndefined();
  expect(
    (await new RunStore(storage).workerForSession("ses_worker"))?.runID,
  ).toBe(run.id);
});

await test("clearing a mode with no run removes its record", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  await store.putMode("ses_a", { mode: "persistent" });
  expect(storage.data.has(keys.mode("ses_a"))).toBe(true);
  await store.putMode("ses_a", { mode: null });
  expect(storage.data.has(keys.mode("ses_a"))).toBe(false);
});

await test("fresh spawns share a new run after the old run closes", async () => {
  const store = new RunStore(new MemoryStorage());
  const old = await store.ensureRun("ses_owner");
  await store.putMode("ses_owner", { mode: "one-shot", runID: old.id });
  await store.updateRun(old.id, (run) => ({ ...run, status: "complete" }));
  const [first, second] = await Promise.all([
    store.ensureRun("ses_owner"),
    store.ensureRun("ses_owner"),
  ]);
  expect(first).toEqual(second);
  expect(first.id).not.toBe(old.id);
  expect(first.status).toBe("active");
  expect(await store.getMode("ses_owner")).toMatchObject({
    mode: null,
    runID: first.id,
  });
  expect((await store.getRun(old.id))?.status).toBe("complete");
});

await test("a grant record left by an earlier release is ignored and removed with its run", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  await storage.set(`run:${run.id}:grant`, {
    grants: [
      {
        action: "merge",
        items: ["#1"],
        sessionID: "ses_owner",
        granted: 1,
        boot: "earlier-process",
      },
    ],
  });
  await storage.set(`run:${run.id}`, {
    ...(await store.getRun(run.id)),
    grant: { action: "merge" },
  });

  expect((await store.getRun(run.id))?.status).toBe("active");
  expect((await store.allRuns()).map((entry) => entry.id)).toEqual([run.id]);
  expect(await store.listWorkers(run.id)).toEqual([]);
  await store.deleteRun(run.id);
  expect(
    [...storage.data.keys()].filter((key) => key.startsWith(`run:${run.id}`)),
  ).toEqual([]);
});

await test("scans page through every record, and deleting a run removes all of its keys", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  const other = await store.createRun("ses_other");
  for (let index = 0; index < 450; index++)
    await store.putWorker(
      workerRecord(run.id, {
        id: `ses_w${String(index).padStart(4, "0")}`,
        parentID: "ses_owner",
      }),
    );
  await store.putVerdict(run.id, {
    id: "v1",
    patch: "p",
    head: "h",
    verifier: "ses_v",
    result: "PASS",
    evidence: "e",
    sessionID: "ses_owner",
    created: 1,
  });
  await store.putAutomation(run.id, {
    id: "aut_1",
    purpose: "p",
    state: "armed",
    created: 1,
    updated: 1,
  });
  expect(await store.listWorkers(run.id)).toHaveLength(450);
  expect((await store.allRuns()).map((entry) => entry.id).toSorted()).toEqual(
    [run.id, other.id].toSorted(),
  );
  await store.deleteRun(run.id);
  expect(
    [...storage.data.keys()].filter((key) => key.startsWith(`run:${run.id}`)),
  ).toEqual([]);
  expect(await store.getRun(other.id)).toBeDefined();
  expect(await store.workerForSession("ses_w0001")).toBeUndefined();
});

await test("worker lookups across RunStore instances no longer scan on hits or misses after migration", async () => {
  const storage = new MemoryStorage();
  let scans = 0;
  const originalScan = storage.scan.bind(storage);
  storage.scan = async (options) => {
    scans++;
    return originalScan(options);
  };
  const storeA = new RunStore(storage);
  const storeB = new RunStore(storage);
  const run = await storeA.createRun("ses_owner");

  expect(await storeB.workerForSession("ses_missing")).toBeUndefined();
  await storeA.putWorker(
    workerRecord(run.id, { id: "ses_cross", parentID: "ses_owner" }),
  );
  expect((await storeB.workerForSession("ses_cross"))?.runID).toBe(run.id);

  const scansBeforeHit = scans;
  expect((await storeA.workerForSession("ses_cross"))?.runID).toBe(run.id);
  expect((await storeB.workerForSession("ses_cross"))?.runID).toBe(run.id);
  expect(await storeA.workerForSession("ses_missing")).toBeUndefined();
  expect(await storeB.workerForSession("ses_missing")).toBeUndefined();
  expect(scans).toBe(scansBeforeHit);

  await storeA.deleteRun(run.id);
  expect(await storeB.workerForSession("ses_cross")).toBeUndefined();
});

await test("concurrent worker lookups do not return false negatives when scans overlap with writes", async () => {
  const storage = new MemoryStorage();
  const storeA = new RunStore(storage);
  const run = await storeA.createRun("ses_owner");
  await storage.set(
    keys.worker(run.id, "ses_existing"),
    workerRecord(run.id, { id: "ses_existing", parentID: "ses_owner" }),
  );

  let scans = 0;
  let releaseFirstScan!: () => void;
  const firstScanBlocked = new Promise<void>((resolve) => {
    releaseFirstScan = resolve;
  });
  let firstScanStarted!: () => void;
  const waitFirstScanStarted = new Promise<void>((resolve) => {
    firstScanStarted = resolve;
  });
  const originalScan = storage.scan.bind(storage);
  storage.scan = async (options) => {
    scans++;
    const result = await originalScan(options);
    if (scans === 1) {
      firstScanStarted();
      await firstScanBlocked;
    }
    return result;
  };

  const storeB = new RunStore(storage);
  const lookupExisting = storeB.workerForSession("ses_existing");
  await waitFirstScanStarted;

  const lookupExistingConcurrent = storeB.workerForSession("ses_existing");
  await storeA.putWorker(
    workerRecord(run.id, { id: "ses_written_mid_scan", parentID: "ses_owner" }),
  );
  const lookupMidScanWrite = storeB.workerForSession("ses_written_mid_scan");

  releaseFirstScan();
  expect((await lookupExisting)?.id).toBe("ses_existing");
  expect((await lookupExistingConcurrent)?.id).toBe("ses_existing");
  expect((await lookupMidScanWrite)?.id).toBe("ses_written_mid_scan");
});

await test("a stored run with malformed wake state is skipped instead of loaded", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  await storage.set(keys.run(run.id), {
    ...run,
    wake: { idle: true, round: "9" },
  });
  expect(await store.getRun(run.id)).toBeUndefined();
});

await test("run storage admits known fields with their declared types and preserves extra fields", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  for (const overrides of [
    { status: "pending" },
    { rejectedModels: [17] },
    { wake: { idle: false, round: 0, quiet: false } },
  ]) {
    await storage.set(keys.run(run.id), { ...run, ...overrides });
    expect(await store.getRun(run.id)).toBeUndefined();
  }
  const stored = { ...run, rejectedModels: ["example/model"], extra: true };
  await storage.set(keys.run(run.id), stored);
  expect(await store.getRun(run.id)).toEqual(stored);
});

await test("worker, mode, automation and verdict reads refuse malformed optional fields and states", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  const worker = workerRecord(run.id, { id: "ses_worker" });
  await storage.set(keys.worker(run.id, worker.id), {
    ...worker,
    receipts: [false],
  });
  await storage.set(keys.mode(run.sessionID), {
    mode: "one-shot",
    runID: run.id,
    revision: run.revision,
    updated: "now",
  });
  await storage.set(keys.queued(run.sessionID), { tasks: [{ runID: 7 }] });
  await storage.set(keys.automation(run.id, "aut_1"), {
    id: "aut_1",
    purpose: "wake",
    state: "ready",
    created: 1,
    updated: 2,
  });
  await storage.set(keys.verdict(run.id, "verdict_1"), {
    id: "verdict_1",
    patch: "patch",
    head: "head",
    verifier: worker.id,
    result: "UNKNOWN",
    evidence: "report",
    sessionID: run.sessionID,
    created: 1,
  });
  expect(await store.getWorker(run.id, worker.id)).toBeUndefined();
  expect(await store.getMode(run.sessionID)).toBeUndefined();
  expect(await store.getQueued(run.sessionID)).toEqual([]);
  expect(await store.listAutomations(run.id)).toEqual([]);
  expect(await store.listVerdicts(run.id)).toEqual([]);
});

await test("worker hold reads distinguish an absent record from invalid data", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  expect(await store.workerHold("ses_missing")).toBeUndefined();
  await storage.set(keys.hold("ses_worker"), { held: "yes" });
  await expect(store.workerHold("ses_worker")).rejects.toThrow(
    "Invalid worker hold record",
  );
});

await test("a stored worker with an unknown placement or state is skipped instead of loaded", async () => {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await store.createRun("ses_owner");
  await store.putWorker(
    workerRecord(run.id, { id: "ses_good", parentID: "ses_owner" }),
  );
  await storage.set(keys.worker(run.id, "ses_cloud"), {
    ...workerRecord(run.id, { id: "ses_cloud", parentID: "ses_owner" }),
    placement: "cloud",
  });
  await storage.set(keys.worker(run.id, "ses_paused"), {
    ...workerRecord(run.id, { id: "ses_paused", parentID: "ses_owner" }),
    state: "paused",
  });
  expect(await store.getWorker(run.id, "ses_cloud")).toBeUndefined();
  expect(await store.getWorker(run.id, "ses_paused")).toBeUndefined();
  expect((await store.listWorkers(run.id)).map((entry) => entry.id)).toEqual([
    "ses_good",
  ]);
});
