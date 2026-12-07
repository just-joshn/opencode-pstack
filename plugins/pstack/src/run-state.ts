/**
 * Plugin storage and session metadata. These record names are this plugin's, not V2 APIs.
 *
 *   session:<id>:mode          one-shot or persistent mode, run ID, pinned upstream revision
 *   run:<id>                   goal, playbook path, done predicate, scope, phase, checkpoint, wake policy
 *   run:<id>:worker:<id>       native session ID, parent, host, role, model, brief, branch, exact SHA, state
 *   run:<id>:verdict:<id>      covered patch, head, independent verifier and evidence; `origin: "verifier"` marks one
 *                              the verifier's own session recorded
 *   run:<id>:automation:<id>   native automation ID, purpose, lifecycle
 *
 * `ctx.storage` is plugin-scoped JSON without compare-and-set, so every loop-driven write re-reads first and applies
 * only to the state it was decided on, the way OpenCode's own goal plugin does. The session transcript stays in
 * OpenCode's history; this store holds pointers and lifecycle, not the run's story.
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Schema } from "effect";
import {
  checkMergeReadiness,
  gitHub,
  MergeTarget,
  publishReview,
  validateMergeTarget,
} from "./forge.ts";
import {
  type CancellableRequest,
  type Ctx,
  getSessionIfFound,
  type Session,
} from "./host-session.ts";
import { PstackRpc, UPSTREAM_REVISION } from "./rpc.js";
import { isRecord, nonEmptyString } from "./values.ts";

/**
 * Identifies this server process, so state an earlier process left behind is recognizable. OpenCode re-evaluates a
 * plugin's module when its files change, and may load it once per location, so a module-level random ID would change
 * without a restart. The process ID and the process start time do not.
 */
export const boot = () =>
  `${String(process.pid)}-${String(Math.round(performance.timeOrigin))}`;

const RunStatus = Schema.Literals([
  "queued",
  "active",
  "paused",
  "blocked",
  "held",
  "complete",
  "stopped",
]);
export type RunStatus = typeof RunStatus.Type;
export const OPEN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "active",
  "paused",
  "blocked",
  "held",
]);
export const RELEASE_ACTION = "pstack_release";

const optionalText = Schema.optionalKey(Schema.String);
const optionalFlag = Schema.optionalKey(Schema.Boolean);
const optionalNumber = Schema.optionalKey(Schema.Finite);
const optionalTexts = Schema.optionalKey(Schema.Array(Schema.String));
const optionalTrue = Schema.optionalKey(Schema.Literal(true));
const timestamps = { created: Schema.Finite, updated: Schema.Finite };

const Mode = Schema.Literals(["one-shot", "persistent"]);
export type Mode = typeof Mode.Type;
const ModeRecord = Schema.Struct({
  mode: Schema.NullOr(Mode),
  runID: optionalText,
  revision: Schema.String,
  updated: Schema.Finite,
});
type ModeRecord = typeof ModeRecord.Type;

const QueuedTask = Schema.Struct({
  runID: Schema.String,
  inboxID: optionalText,
});
export type QueuedTask = typeof QueuedTask.Type;
const QueuedRecord = Schema.Struct({ tasks: Schema.Array(QueuedTask) });

const Verification = Schema.Struct({
  head: Schema.String,
  check: Schema.String,
  patch: optionalText,
  remote: optionalTrue,
  target: Schema.optionalKey(MergeTarget),
});
export type Verification = typeof Verification.Type;
const isMergeTarget = Schema.is(MergeTarget);

const RunRecord = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  mirrored: optionalTrue,
  status: RunStatus,
  stopCleanupPending: optionalTrue,
  reason: optionalText,
  goal: optionalText,
  playbook: optionalText,
  predicate: optionalText,
  scope: optionalText,
  phase: optionalText,
  checkpoint: optionalText,
  trail: optionalText,
  verify: Schema.optionalKey(Verification),
  rejectedModels: optionalTexts,
  wake: Schema.Struct({
    idle: Schema.Boolean,
    round: Schema.Finite,
    quiet: optionalText,
    last: optionalNumber,
  }),
  boot: Schema.String,
  revision: Schema.String,
  ...timestamps,
});
export type RunRecord = typeof RunRecord.Type;

const Placement = Schema.Literals([
  "here",
  "worktree",
  "directory",
  "independent",
  "host",
]);
const WorkerState = Schema.Literals([
  "pending",
  "placed",
  "running",
  "idle",
  "failed",
  "interrupted",
  "lost",
  "removed",
]);
export type WorkerState = typeof WorkerState.Type;

const WorkerRecord = Schema.Struct({
  id: Schema.String,
  runID: Schema.String,
  parentID: Schema.String,
  agent: Schema.String,
  description: Schema.String,
  role: optionalText,
  seat: optionalNumber,
  model: optionalText,
  notes: optionalTexts,
  placement: Placement,
  linked: Schema.Boolean,
  host: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      url: Schema.String,
    }),
  ),
  directory: optionalText,
  projectID: optionalText,
  ref: optionalText,
  branch: optionalText,
  sha: optionalText,
  verifier: optionalTrue,
  verification: Schema.optionalKey(Verification),
  readOnly: optionalFlag,
  createdWorktree: optionalFlag,
  state: WorkerState,
  reason: optionalText,
  boot: optionalText,
  stuckAfter: optionalText,
  deadline: optionalNumber,
  trail: optionalText,
  phase: optionalText,
  checkpoint: optionalText,
  receipts: optionalTexts,
  relayed: optionalTexts,
  relayedThrough: optionalNumber,
  ...timestamps,
});
export type WorkerRecord = typeof WorkerRecord.Type;

const VerdictResult = Schema.Literals(["PASS", "PASS+NOTES", "FAIL"]);
const VerdictRecord = Schema.Struct({
  id: Schema.String,
  patch: Schema.String,
  head: Schema.String,
  verifier: Schema.String,
  result: VerdictResult,
  evidence: Schema.String,
  sessionID: Schema.String,
  origin: Schema.optionalKey(Schema.Literal("verifier")),
  check: optionalText,
  reviewID: optionalNumber,
  reviewTarget: Schema.optionalKey(MergeTarget),
  created: Schema.Finite,
});
export type VerdictRecord = typeof VerdictRecord.Type;

const HostedReceipt = Schema.Struct({
  id: Schema.String,
  runID: Schema.String,
  sessionID: Schema.String,
  head: Schema.String,
  check: Schema.String,
  patch: Schema.String,
  result: VerdictResult,
  evidence: Schema.String,
  reviewID: optionalNumber,
  reviewTarget: Schema.optionalKey(MergeTarget),
  created: Schema.Finite,
});
export type HostedReceipt = typeof HostedReceipt.Type;
export const isHostedReceipt = Schema.is(HostedReceipt);

const AutomationRecord = Schema.Struct({
  id: Schema.String,
  purpose: Schema.String,
  trigger: Schema.optionalKey(Schema.Literals(["timer", "event"])),
  state: Schema.Literals(["armed", "disarmed"]),
  deletePending: optionalTrue,
  reason: optionalText,
  ...timestamps,
});
export type AutomationRecord = typeof AutomationRecord.Type;

export const keys = {
  mode: (sessionID: string) => `session:${sessionID}:mode`,
  queued: (sessionID: string) => `session:${sessionID}:queued`,
  modelsEntry: (sessionID: string) => `session:${sessionID}:models-entry`,
  hold: (sessionID: string) => `session:${sessionID}:worker-hold`,
  workerRun: (sessionID: string) => `session:${sessionID}:worker-run`,
  workerIndexVersion: "worker-index:version",
  run: (runID: string) => `run:${runID}`,
  worker: (runID: string, workerID: string) =>
    `run:${runID}:worker:${workerID}`,
  workers: (runID: string) => `run:${runID}:worker:`,
  verdict: (runID: string, id: string) => `run:${runID}:verdict:${id}`,
  verdicts: (runID: string) => `run:${runID}:verdict:`,
  receipt: (runID: string, sessionID: string) =>
    `run:${runID}:receipt:${sessionID}`,
  automation: (runID: string, id: string) => `run:${runID}:automation:${id}`,
  automations: (runID: string) => `run:${runID}:automation:`,
};

export const newRunID = () =>
  `run_${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;

const isModeRecord = Schema.is(ModeRecord);
const isQueuedRecord = Schema.is(QueuedRecord);
const isRunRecord = Schema.is(RunRecord);
export const isWorkerRecord: (value: unknown) => value is WorkerRecord =
  Schema.is(WorkerRecord);
const isVerdictRecord = Schema.is(VerdictRecord);
const isAutomationRecord = Schema.is(AutomationRecord);

const isHoldRecord = (value: unknown): value is { held: boolean } =>
  isRecord(value) && typeof value["held"] === "boolean";

export function workerScope(metadata: Record<string, unknown> | undefined) {
  const marker = metadata?.["pstack"];
  if (!isRecord(marker) || typeof marker["parentID"] !== "string")
    return undefined;
  const depth =
    typeof marker["depth"] === "number" ? marker["depth"] : undefined;
  const remote =
    typeof marker["remote"] === "boolean"
      ? marker["remote"]
      : depth !== undefined;
  const verifier = marker["verifier"];
  return {
    parentID: marker["parentID"],
    ...(typeof marker["runID"] === "string" ? { runID: marker["runID"] } : {}),
    ...(isRecord(verifier) && typeof verifier["head"] === "string"
      ? { verifierHead: verifier["head"] }
      : {}),
    ...(isRecord(verifier) && typeof verifier["check"] === "string"
      ? { verifierCheck: verifier["check"] }
      : {}),
    ...(isRecord(verifier) && isMergeTarget(verifier["target"])
      ? { verifierTarget: verifier["target"] }
      : {}),
    ...(typeof marker["ownerID"] === "string"
      ? { ownerID: marker["ownerID"] }
      : {}),
    ...(typeof marker["directory"] === "string"
      ? { directory: marker["directory"] }
      : {}),
    ...(depth !== undefined ? { depth } : {}),
    remote,
    readOnly: marker["readOnly"] === true,
    held: marker["held"] === true,
  };
}

export async function workerBoundary(
  ctx: Ctx,
  store: RunStore,
  session: Session | undefined,
) {
  let scope: ReturnType<typeof workerScope>;
  let current = session;
  for (let depth = 0; current && depth < 64; depth++) {
    const marker = workerScope(current.metadata);
    const local =
      marker?.remote === true
        ? {
            ...marker,
            held: (await store.workerHold(current.id))?.held ?? marker.held,
          }
        : marker;
    if (local) {
      const directory = scope?.directory ?? local.directory;
      scope = scope
        ? {
            ...scope,
            ...(directory === undefined ? {} : { directory }),
            readOnly: scope.readOnly || local.readOnly,
            held: scope.held || local.held,
          }
        : local;
    }
    const parentID: string | undefined =
      current.parentID ??
      (local?.remote === true ? undefined : local?.parentID);
    if (
      typeof parentID !== "string" ||
      parentID === "" ||
      parentID === current.id
    )
      break;
    current = await getSessionIfFound(ctx, parentID);
  }
  return scope;
}

type Storage = Ctx["storage"];
type JsonValue = Parameters<Storage["set"]>[1];

const toJson = (value: object): JsonValue => {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  if (!Schema.is(Schema.Json)(parsed))
    throw new Error("Run state is not JSON-serializable.");
  return parsed;
};

// OpenCode can evaluate this module again per location or on reload, and every copy reads and writes the same
// plugin-scoped storage. The queue therefore lives on the server process, not in this module, so the copies share one
// writer per key. It does not span OpenCode servers: `ctx.storage` has no compare-and-set to build that on.
const writeQueue = Symbol.for(`${PstackRpc.id}/run-store-writes`);
const server = globalThis as typeof globalThis & {
  [writeQueue]?: Map<string, Promise<unknown>>;
};
const pendingWrites = server[writeQueue] ?? new Map<string, Promise<unknown>>();
server[writeQueue] = pendingWrites;

function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingWrites.get(key);
  const next = previous ? previous.then(operation, operation) : operation();
  pendingWrites.set(key, next);
  return next.finally(() => {
    if (pendingWrites.get(key) === next) pendingWrites.delete(key);
  });
}

export class RunStore {
  private workerIndexReady = false;

  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage;
  }

  private async read<T>(
    key: string,
    is: (value: unknown) => value is T,
  ): Promise<T | undefined> {
    const value = await this.storage.get(key);
    return is(value) ? value : undefined;
  }

  private write(key: string, value: object) {
    return this.storage.set(key, toJson(value));
  }

  private async scan<T>(
    prefix: string,
    is: (value: unknown) => value is T,
  ): Promise<{ key: string; value: T }[]> {
    const entries: { key: string; value: T }[] = [];
    let after: string | undefined;
    do {
      const page = await this.storage.scan({
        prefix,
        limit: 200,
        ...(typeof after === "string" && after !== "" ? { after } : {}),
      });
      for (const entry of page.entries)
        if (is(entry.value))
          entries.push({ key: entry.key, value: entry.value });
      after = page.next;
    } while (after !== undefined);
    return entries;
  }

  getMode(sessionID: string) {
    return this.read(keys.mode(sessionID), isModeRecord);
  }

  async putMode(
    sessionID: string,
    record: Omit<ModeRecord, "revision" | "updated">,
  ) {
    const value: ModeRecord = {
      ...record,
      revision: UPSTREAM_REVISION,
      updated: Date.now(),
    };
    if (value.mode === null && value.runID === undefined)
      return this.storage.remove(keys.mode(sessionID));
    return this.write(keys.mode(sessionID), value);
  }

  async removeMode(sessionID: string) {
    await this.storage.remove(keys.queued(sessionID));
    await this.storage.remove(keys.mode(sessionID));
  }

  async getQueued(sessionID: string): Promise<readonly QueuedTask[]> {
    return (
      (await this.read(keys.queued(sessionID), isQueuedRecord))?.tasks ?? []
    );
  }

  putQueued(sessionID: string, tasks: readonly QueuedTask[]) {
    return tasks.length === 0
      ? this.storage.remove(keys.queued(sessionID))
      : this.write(keys.queued(sessionID), { tasks });
  }

  markModelsEntry(sessionID: string) {
    return this.write(keys.modelsEntry(sessionID), { marked: Date.now() });
  }

  clearModelsEntry(sessionID: string) {
    return this.storage.remove(keys.modelsEntry(sessionID));
  }

  async modelsEntrySessions() {
    return (await this.scan("session:", isRecord))
      .filter((entry) => entry.key.endsWith(":models-entry"))
      .map((entry) =>
        entry.key.slice("session:".length, -":models-entry".length),
      );
  }

  withModeChange<T>(sessionID: string, operation: () => Promise<T>) {
    return serialize(keys.mode(sessionID), operation);
  }

  withVerificationChange<T>(runID: string, operation: () => Promise<T>) {
    return serialize(`run:${runID}:verification`, operation);
  }

  async workerHold(sessionID: string) {
    const value = await this.storage.get(keys.hold(sessionID));
    if (value === undefined || isHoldRecord(value)) return value;
    throw new Error(`Invalid worker hold record for session ${sessionID}.`);
  }

  putWorkerHold(sessionID: string, held: boolean) {
    return this.write(keys.hold(sessionID), { held });
  }

  getRun(runID: string) {
    return this.read(keys.run(runID), isRunRecord);
  }

  async createRun(
    sessionID: string,
    fields: Partial<
      Pick<
        RunRecord,
        "goal" | "playbook" | "predicate" | "scope" | "phase" | "verify"
      >
    > & { status?: "queued" } = {},
  ) {
    const now = Date.now();
    const run: RunRecord = {
      id: newRunID(),
      sessionID,
      status: "active",
      ...fields,
      wake: { idle: false, round: 0 },
      boot: boot(),
      revision: UPSTREAM_REVISION,
      created: now,
      updated: now,
    };
    await this.write(keys.run(run.id), run);
    return run;
  }

  ensureRun(sessionID: string) {
    return this.withModeChange(sessionID, async () => {
      const mode = await this.getMode(sessionID);
      const existing =
        typeof mode?.runID === "string" && mode.runID !== ""
          ? await this.getRun(mode.runID)
          : undefined;
      if (existing && OPEN_STATUSES.has(existing.status)) return existing;
      const run = await this.createRun(sessionID);
      await this.putMode(sessionID, {
        mode: mode?.mode === "persistent" ? "persistent" : null,
        runID: run.id,
      });
      return run;
    });
  }

  mirrorRun(runID: string, ownerID: string) {
    return serialize(keys.run(runID), async () => {
      const existing = await this.getRun(runID);
      if (existing) return existing;
      const now = Date.now();
      const run: RunRecord = {
        id: runID,
        sessionID: ownerID,
        mirrored: true,
        status: "active",
        wake: { idle: false, round: 0 },
        boot: boot(),
        revision: UPSTREAM_REVISION,
        created: now,
        updated: now,
      };
      await this.write(keys.run(runID), run);
      return run;
    });
  }

  updateRun(
    runID: string,
    change: (run: RunRecord) => RunRecord,
    expected?: Pick<RunRecord, "updated" | "status">,
  ) {
    return serialize(keys.run(runID), async () => {
      const current = await this.getRun(runID);
      if (!current) return undefined;
      if (
        expected &&
        (current.updated !== expected.updated ||
          current.status !== expected.status)
      )
        return undefined;
      const next = {
        ...change(current),
        id: current.id,
        updated: Math.max(Date.now(), current.updated + 1),
      };
      await this.write(keys.run(runID), next);
      return next;
    });
  }

  async runForSession(
    ctx: Ctx,
    sessionID: string,
    request?: CancellableRequest,
  ): Promise<RunRecord | undefined> {
    let current: string | undefined = sessionID;
    for (let depth = 0; current !== undefined && depth < 16; depth++) {
      request?.signal.throwIfAborted();
      const mode = await this.getMode(current);
      const modeRun = nonEmptyString(mode?.runID)
        ? await this.getRun(mode.runID)
        : undefined;
      if (modeRun) return modeRun;
      const worker = await this.workerForSession(current);
      if (worker) return this.getRun(worker.runID);
      const session: Session | undefined = await getSessionIfFound(
        ctx,
        current,
        request,
      );
      const marker = session?.metadata?.["pstack"];
      const markedRun =
        isRecord(marker) && typeof marker["runID"] === "string"
          ? await this.getRun(marker["runID"])
          : undefined;
      if (markedRun) return markedRun;
      current = session?.parentID;
    }
    return undefined;
  }

  async putWorker(worker: WorkerRecord) {
    const lookup = keys.workerRun(worker.id);
    await serialize(lookup, async () => {
      await this.storage.set(lookup, worker.runID);
      await this.write(keys.worker(worker.runID, worker.id), worker);
    });
  }

  getWorker(runID: string, workerID: string) {
    return this.read(keys.worker(runID, workerID), isWorkerRecord);
  }

  updateWorker(
    runID: string,
    workerID: string,
    change: (worker: WorkerRecord) => WorkerRecord,
  ) {
    return serialize(keys.worker(runID, workerID), async () => {
      const current = await this.getWorker(runID, workerID);
      if (!current) return undefined;
      const next = change(current);
      if (next === current) return current;
      const updated = {
        ...next,
        id: current.id,
        runID: current.runID,
        updated: Date.now(),
      };
      await this.write(keys.worker(runID, workerID), updated);
      return updated;
    });
  }

  async listWorkers(runID: string) {
    return (await this.scan(keys.workers(runID), isWorkerRecord)).map(
      (entry) => entry.value,
    );
  }

  private async loadWorkerIndex() {
    await serialize(keys.workerIndexVersion, async () => {
      if ((await this.storage.get(keys.workerIndexVersion)) === 1) return;
      for (const { key, value } of await this.scan("run:", isWorkerRecord)) {
        if (key !== keys.worker(value.runID, value.id)) continue;
        const lookup = keys.workerRun(value.id);
        await serialize(lookup, async () => {
          if (
            (await this.storage.get(lookup)) === undefined &&
            (await this.getWorker(value.runID, value.id))
          )
            await this.storage.set(lookup, value.runID);
        });
      }
      await this.storage.set(keys.workerIndexVersion, 1);
    });
    this.workerIndexReady = true;
  }

  async workerForSession(sessionID: string): Promise<WorkerRecord | undefined> {
    if (!this.workerIndexReady) await this.loadWorkerIndex();
    const runID = await this.storage.get(keys.workerRun(sessionID));
    return nonEmptyString(runID) ? this.getWorker(runID, sessionID) : undefined;
  }

  async recordRejectedModel(runID: string, model: string) {
    return this.updateRun(runID, (current) => {
      const rejected = current.rejectedModels ?? [];
      return rejected.includes(model)
        ? current
        : { ...current, rejectedModels: [...rejected, model] };
    });
  }

  async putVerdict(runID: string, verdict: VerdictRecord) {
    await this.write(keys.verdict(runID, verdict.id), verdict);
  }

  putReceipt(receipt: HostedReceipt) {
    const key = keys.receipt(receipt.runID, receipt.sessionID);
    return serialize(key, () => this.write(key, receipt));
  }

  getReceipt(runID: string, sessionID: string) {
    return this.read(keys.receipt(runID, sessionID), isHostedReceipt);
  }

  attachReceiptReview(
    receipt: HostedReceipt,
    reviewID: number,
    reviewTarget: MergeTarget,
  ) {
    const key = keys.receipt(receipt.runID, receipt.sessionID);
    return serialize(key, async () => {
      const latest = await this.getReceipt(receipt.runID, receipt.sessionID);
      if (latest?.id !== receipt.id)
        throw new Error(
          "A newer verifier verdict replaced this one while publishing its review.",
        );
      await this.write(key, { ...latest, reviewID, reviewTarget });
    });
  }

  async listVerdicts(runID: string) {
    return (await this.scan(keys.verdicts(runID), isVerdictRecord)).map(
      (entry) => entry.value,
    );
  }

  async putAutomation(runID: string, automation: AutomationRecord) {
    await this.write(keys.automation(runID, automation.id), automation);
  }

  armAutomation(runID: string, automation: AutomationRecord) {
    return serialize(keys.run(runID), async () => {
      if ((await this.getRun(runID))?.status !== "active")
        throw new Error(`Run ${runID} is no longer active.`);
      const recorded = await this.listAutomations(runID);
      if (
        recorded.some(
          (entry) => entry.id === automation.id && entry.state === "disarmed",
        )
      )
        throw new Error(`Automation ${automation.id} was already disarmed.`);
      if (
        recorded.some(
          (entry) =>
            entry.state === "armed" &&
            entry.trigger === automation.trigger &&
            entry.id !== automation.id,
        )
      )
        throw new Error(
          `This run already has an armed ${String(automation.trigger)}. Disarm it before replacing it.`,
        );
      await this.putAutomation(runID, automation);
    });
  }

  async listAutomations(runID: string) {
    return (await this.scan(keys.automations(runID), isAutomationRecord)).map(
      (entry) => entry.value,
    );
  }

  async allRuns() {
    return (await this.scan("run:", isRunRecord))
      .filter((entry) => /^run:[^:]+$/.test(entry.key))
      .map((entry) => entry.value);
  }

  async allModes() {
    return (await this.scan("session:", isModeRecord))
      .filter((entry) => entry.key.endsWith(":mode"))
      .map((entry) => ({
        sessionID: entry.key.slice("session:".length, -":mode".length),
        record: entry.value,
      }));
  }

  async deleteRun(runID: string) {
    for (const worker of await this.listWorkers(runID)) {
      const lookup = keys.workerRun(worker.id);
      await serialize(lookup, async () => {
        await this.storage.remove(keys.worker(runID, worker.id));
        if ((await this.storage.get(lookup)) === runID)
          await this.storage.remove(lookup);
      });
    }
    for (const entry of await this.scan(`run:${runID}:`, isRecord))
      await this.storage.remove(entry.key);
    await this.storage.remove(keys.run(runID));
  }
}

const RUN_ACTIONS = [
  "start",
  "update",
  "status",
  "wake",
  "schedule",
  "automation",
  "verdict",
  "merge",
  "merge-ready",
  "pause",
  "resume",
  "block",
  "complete",
  "stop",
  "hold",
  "release",
] as const;

const TriggerInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("at"),
    at: Schema.String,
    tz: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("every"),
    every: Schema.String,
    tz: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("cron"),
    cron: Schema.String,
    tz: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("event"),
    server: Schema.String,
    event: Schema.String,
    args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
]);

const RunInput = Schema.Struct({
  action: Schema.Literals(RUN_ACTIONS).annotate({
    description: [
      "start: open a run for this session; a /poteto-mode task already has one, so record its goal and predicate with update instead. update: record goal, playbook, predicate, scope, phase, checkpoint or trail (a worker records its own).",
      "status: the run, its workers, automations, verdicts. wake: arm or disarm the idle continuation (idle).",
      "schedule: create a native timer or authorized MCP watch bound to this run (trigger, purpose). automation: record a native automation bound to this session, or disarm one. verdict: the owner records a verdict from a worker's evidence; a verifier worker records its own with patch, head, result and evidence.",
      "merge-ready: check the pinned GitHub PR and independent review, then report readiness for an operator handoff. merge: direct merges are unavailable because the forge cannot pin the base on the write.",
      "pause, resume, block (dead end, with reason), complete (predicate met, with evidence in reason), stop, hold (zero writes for workers), release.",
    ].join(" "),
  }),
  run: Schema.optionalKey(Schema.String).annotate({
    description: "The run ID. Defaults to this session's run.",
  }),
  goal: Schema.optionalKey(Schema.String),
  playbook: Schema.optionalKey(Schema.String).annotate({
    description: "The playbook file the run follows.",
  }),
  predicate: Schema.optionalKey(Schema.String).annotate({
    description: "The checkable done predicate.",
  }),
  scope: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.String),
  checkpoint: Schema.optionalKey(Schema.String).annotate({
    description: "Where things stand, such as a code-ready head SHA.",
  }),
  trail: Schema.optionalKey(Schema.String).annotate({
    description: "Path of the show-me-your-work decision trail.",
  }),
  verify: Schema.optionalKey(Verification).annotate({
    description:
      "Require independent verification at the full head SHA with the expected shell check. patch optionally pins its patch-id; remote requires a separate host. Merge readiness requires a pinned target. Update the requirement when the head changes; it cannot be removed.",
  }),
  branch: Schema.optionalKey(Schema.String).annotate({
    description:
      "For a worker update: the worker's current branch, if it changed.",
  }),
  receipt: Schema.optionalKey(Schema.String).annotate({
    description:
      "For a worker update: a durable push receipt (branch, new head SHA and the observed forge result).",
  }),
  idle: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "For wake: continue the run each time it goes idle with work left.",
  }),
  automation: Schema.optionalKey(Schema.String).annotate({
    description: "A native automation ID (aut_...).",
  }),
  trigger: Schema.optionalKey(TriggerInput),
  purpose: Schema.optionalKey(Schema.String),
  wakePrompt: Schema.optionalKey(Schema.String).annotate({
    description:
      "Instructions for each scheduled wake, such as a frozen PR list. The owner also gets the latest run predicate and stop state.",
  }),
  expires: Schema.optionalKey(Schema.String),
  disarm: Schema.optionalKey(Schema.Boolean),
  patch: Schema.optionalKey(Schema.String).annotate({
    description: "For verdict: the git patch-id the verdict covers.",
  }),
  head: Schema.optionalKey(Schema.String).annotate({
    description: "For verdict: the head SHA the verifier ran.",
  }),
  verifier: Schema.optionalKey(Schema.String).annotate({
    description: "For verdict: the verifier's session ID. Never the author.",
  }),
  result: Schema.optionalKey(VerdictResult),
  evidence: Schema.optionalKey(Schema.String).annotate({
    description:
      "For a verifier's verdict, the ID of a finished shell check in that session. For an owner's manual verdict, describe the evidence.",
  }),
  review: Schema.optionalKey(Schema.String).annotate({
    description:
      "For a verifier verdict on a pinned GitHub PR: the public scenario and evidence summary to post as a PR review.",
  }),
  reason: Schema.optionalKey(Schema.String),
});
export type RunInput = typeof RunInput.Type;

export interface RunHooks {
  readonly opened: (run: RunRecord) => Promise<void>;
  readonly closed: (run: RunRecord) => Promise<void>;
  readonly held: (run: RunRecord) => Promise<readonly string[]>;
  readonly completed?: (run: RunRecord) => Promise<readonly string[]>;
  readonly paused?: (run: RunRecord) => Promise<readonly string[]>;
  readonly recordAutomation: (
    run: RunRecord,
    automationID: string,
    purpose: string,
  ) => Promise<void>;
  readonly disarmAutomation: (
    run: RunRecord,
    automationID: string,
    reason: string,
  ) => Promise<void>;
  readonly schedule: (
    run: RunRecord,
    input: RunInput,
    context: ToolContext,
  ) => Promise<{ content: string; metadata: { automationID: string } }>;
  readonly auditWorkers: (
    run: RunRecord,
    signal: AbortSignal,
  ) => Promise<{
    descendants: readonly WorkerRecord[];
    unreachable: readonly string[];
  }>;
  readonly hostedVerdict?: (
    input: RunInput,
    context: ToolContext,
  ) => Promise<{ content: string } | undefined>;
  readonly hostedVerdicts?: (
    run: RunRecord,
    signal: AbortSignal,
  ) => Promise<{
    verdicts: readonly VerdictRecord[];
    failures: readonly string[];
  }>;
  readonly forget: (sessionID?: string) => void;
}

const CLOSING_ACTIONS = {
  pause: { status: "paused" },
  block: {
    status: "blocked",
    missingReason: "block needs the dead end in reason.",
  },
  complete: {
    status: "complete",
    missingReason: "complete needs the predicate evidence in reason.",
  },
  stop: { status: "stopped" },
  hold: { status: "held" },
} as const satisfies Record<
  string,
  { status: RunStatus; missingReason?: string }
>;

const OWNER_ONLY = {
  wake: "Only the run's owner session arms or disarms its continuation.",
  schedule: "Only the active run's owner can schedule a wake.",
  automation: "Only the run's owner can record or disarm a wake.",
  merge: "Only the run's owner can evaluate merge readiness.",
  "merge-ready": "Only the run's owner can evaluate merge readiness.",
  pause: "Only the run's owner session can pause it.",
  block: "Only the run's owner session can block it.",
  complete: "Only the run's owner session can complete it.",
  stop: "Only the run's owner session can stop it.",
  hold: "Only the run's owner session can hold it.",
  resume: "Only the run's owner session resumes it.",
  release: "Only the run's owner session releases it.",
} satisfies Record<
  Exclude<RunInput["action"], "start" | "update" | "status" | "verdict">,
  string
>;

const RUN_FIELDS = [
  "goal",
  "playbook",
  "predicate",
  "scope",
  "phase",
  "checkpoint",
  "trail",
] as const;
const WORKER_FIELDS = ["phase", "checkpoint", "trail", "branch"] as const;

export function reportedProgress(
  metadata: Record<string, unknown> | undefined,
): Partial<Pick<WorkerRecord, (typeof WORKER_FIELDS)[number] | "receipts">> {
  const value = metadata?.["pstack-progress"];
  if (!isRecord(value)) return {};
  const values = Object.fromEntries(
    WORKER_FIELDS.flatMap((field) =>
      typeof value[field] === "string" ? [[field, value[field]]] : [],
    ),
  );
  const receipts = Array.isArray(value["receipts"])
    ? value["receipts"].filter(
        (receipt): receipt is string => typeof receipt === "string",
      )
    : [];
  return { ...values, receipts };
}

function pick<K extends string>(
  input: Partial<Record<K, string | undefined>>,
  fields: readonly K[],
) {
  const picked: Partial<Record<K, string>> = {};
  for (const field of fields) {
    const value = input[field];
    if (value !== undefined) picked[field] = value;
  }
  return picked;
}

export function describeRun(run: RunRecord) {
  return [
    `Run ${run.id} (${run.status}${nonEmptyString(run.reason) ? `: ${run.reason}` : ""}), owned by session ${run.sessionID}`,
    ...RUN_FIELDS.flatMap((field) =>
      (run[field] ?? "") !== "" ? [`${field}: ${String(run[field])}`] : [],
    ),
    ...(run.verify
      ? [
          `verification required: head ${run.verify.head}${nonEmptyString(run.verify.check) ? `, check ${run.verify.check}` : ""}${nonEmptyString(run.verify.patch) ? `, patch ${run.verify.patch}` : ""}`,
        ]
      : []),
    `idle continuation: ${run.wake.idle ? "armed" : "off"}, round ${String(run.wake.round)}${nonEmptyString(run.wake.quiet) ? ` (quiet: ${run.wake.quiet})` : ""}`,
  ].join("\n");
}

function describeWorker(entry: WorkerRecord) {
  const details: [prefix: string, value: string | undefined][] = [
    [", ", entry.model],
    [", role ", entry.role],
    [", ", entry.directory],
    [", branch ", entry.branch],
    [" at ", entry.sha],
    [
      ", deadline ",
      typeof entry.deadline === "number"
        ? new Date(entry.deadline).toISOString()
        : undefined,
    ],
    [", phase ", entry.phase],
    [", checkpoint ", entry.checkpoint],
    [", trail ", entry.trail],
  ];
  return [
    `- ${entry.id} ${entry.agent} "${entry.description}" ${entry.state}`,
    nonEmptyString(entry.reason) ? ` (${entry.reason})` : "",
    `, ${entry.placement}`,
    entry.host ? ` on ${entry.host.name}` : "",
    `, parent ${entry.parentID}`,
    ...details.map(([prefix, value]) =>
      nonEmptyString(value) ? `${prefix}${value}` : "",
    ),
    `, updated ${new Date(entry.updated).toISOString()}`,
  ].join("");
}

async function runStatus(
  store: RunStore,
  hooks: RunHooks,
  run: RunRecord,
  owner: boolean,
  signal: AbortSignal,
) {
  const audit = owner
    ? await hooks.auditWorkers(run, signal)
    : { descendants: [], unreachable: [] };
  const [workers, automations, local, hosted] = await Promise.all([
    store.listWorkers(run.id),
    store.listAutomations(run.id),
    store.listVerdicts(run.id),
    owner && run.verify ? hooks.hostedVerdicts?.(run, signal) : undefined,
  ]);
  const verdicts = [...local, ...(hosted?.verdicts ?? [])];
  const allWorkers = [...workers, ...audit.descendants];
  const lines = [
    describeRun(run),
    `workers: ${allWorkers.length === 0 ? "none" : ""}`,
    ...allWorkers.map(describeWorker),
    ...allWorkers.flatMap((entry) =>
      (entry.receipts ?? []).map(
        (receipt) => `  ${entry.id} reported receipt: ${receipt}`,
      ),
    ),
    ...(audit.unreachable.length > 0
      ? [
          `Worker records not confirmed on their hosts: ${audit.unreachable.join(", ")}`,
        ]
      : []),
    `automations: ${automations.length === 0 ? "none" : ""}`,
    ...automations.map(
      (entry) =>
        `- ${entry.id} ${entry.state}: ${entry.purpose}${nonEmptyString(entry.reason) ? ` (${entry.reason})` : ""}`,
    ),
    `verdicts: ${verdicts.length === 0 ? "none" : ""}`,
    ...verdicts.map(
      (entry) =>
        `- ${entry.result}${entry.origin === "verifier" ? " (recorded by the verifier)" : ""} for patch ${entry.patch} at ${entry.head} by ${entry.verifier}: ${entry.evidence}${entry.reviewID === undefined ? "" : ` (GitHub review ${String(entry.reviewID)})`}`,
    ),
    ...(hosted && hosted.failures.length > 0
      ? [`No current receipt from: ${hosted.failures.join("; ")}.`]
      : []),
  ];
  return { content: lines.join("\n"), metadata: { runID: run.id } };
}

async function requireRunWorker(
  store: RunStore,
  run: RunRecord,
  sessionID: string,
) {
  const worker = await store.workerForSession(sessionID);
  if (worker?.runID !== run.id)
    throw new Error(
      `Session ${sessionID} is neither the owner nor a recorded worker of run ${run.id}.`,
    );
  return worker;
}

function appendReceipt(
  receipts: readonly string[] | undefined,
  receipt: string | undefined,
) {
  return [
    ...new Set([
      ...(receipts ?? []),
      ...(receipt === undefined ? [] : [receipt]),
    ]),
  ];
}

const HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const MERGE_PLAYBOOKS = new Set(["shipping.md", "autopilot-full.md"]);

function parseVerification(input: Verification): Verification {
  const head = input.head.trim().toLowerCase();
  if (!HEAD.test(head)) throw new Error("verify needs a full commit SHA.");
  const check = input.check.trim();
  if (check === "") throw new Error("verify needs the expected shell command.");
  const patch = input.patch?.trim();
  return {
    head,
    check,
    ...(nonEmptyString(patch) ? { patch } : {}),
    ...(input.remote === true ? { remote: true as const } : {}),
    ...(input.target === undefined
      ? {}
      : { target: validateMergeTarget(input.target, head) }),
  };
}

function sameTarget(a: MergeTarget | undefined, b: MergeTarget | undefined) {
  return a === undefined || b === undefined
    ? a === b
    : a.forge === b.forge &&
        a.repository === b.repository &&
        a.pullRequest === b.pullRequest &&
        a.baseRef === b.baseRef &&
        a.baseHead === b.baseHead;
}

export function matchesVerification(
  run: RunRecord,
  worker: WorkerRecord,
): boolean {
  const need = run.verify;
  if (!need || worker.sha?.toLowerCase() !== need.head) return false;
  const assigned = worker.verification;
  return (
    assigned === undefined ||
    (assigned.check === need.check && sameTarget(assigned.target, need.target))
  );
}

function matchingVerdicts(
  run: RunRecord & { verify: Verification },
  workers: readonly WorkerRecord[],
  verdicts: readonly VerdictRecord[],
) {
  const need = run.verify;
  const counted = new Map<string, VerdictRecord>();
  let other = 0;
  for (const verdict of verdicts.toSorted(
    (a, b) =>
      a.created - b.created ||
      Number(a.result === "FAIL") - Number(b.result === "FAIL"),
  )) {
    const worker = workers.find((entry) => entry.id === verdict.verifier);
    if (
      verdict.origin !== "verifier" ||
      verdict.sessionID !== verdict.verifier ||
      verdict.verifier === run.sessionID ||
      worker?.verifier !== true ||
      (need.remote === true && worker.host === undefined)
    )
      continue;
    if (
      verdict.head !== need.head ||
      !matchesVerification(run, worker) ||
      verdict.check !== need.check ||
      (nonEmptyString(need.patch) && verdict.patch !== need.patch)
    ) {
      other++;
      continue;
    }
    counted.set(verdict.verifier, verdict);
  }
  return { latest: [...counted.values()], other };
}

function unmetVerification(
  run: RunRecord,
  workers: readonly WorkerRecord[],
  verdicts: readonly VerdictRecord[],
) {
  const need = run.verify;
  if (!need) return undefined;
  const { latest, other } = matchingVerdicts(
    { ...run, verify: need },
    workers,
    verdicts,
  );
  if (latest.some((entry) => entry.result === "FAIL"))
    return `Run ${run.id} cannot complete: a verifier recorded FAIL at ${need.head}.`;
  if (latest.length > 0) return undefined;
  return [
    `Run ${run.id} requires a passing verdict recorded by an independent verifier${need.remote === true ? " on a separate host" : ""} at ${need.head}${nonEmptyString(need.patch) ? ` (patch ${need.patch})` : ""}.`,
    other > 0
      ? `${String(other)} verifier verdict${other === 1 ? "" : "s"} cover another head, check, or patch. Verify the current one.`
      : "None is on file. The owner's own verdict does not count. A spawned verifier records its own with action verdict.",
  ].join(" ");
}

export async function executedCheck(
  ctx: Ctx,
  sessionID: string,
  evidence: string,
  result: VerdictRecord["result"],
  head: string,
  signal: AbortSignal,
) {
  const transcript = await ctx.session.context({ sessionID }, { signal });
  const check = transcript
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .find(
      (part) =>
        part.type === "tool" && part.name === "shell" && part.id === evidence,
    );
  if (
    check?.type !== "tool" ||
    check.state.status !== "completed" ||
    check.state.metadata?.["pstackVerifierHead"] !== head ||
    typeof check.state.metadata["exit"] !== "number" ||
    (result !== "FAIL" && check.state.metadata["exit"] !== 0)
  )
    return undefined;
  const command = isRecord(check.state.input)
    ? check.state.input["command"]
    : undefined;
  return nonEmptyString(command) ? command.trim() : undefined;
}

export const CHECK_MISMATCH =
  "The verifier's shell command did not match the required check.";
export const SHELL_CHECK_REQUIRED =
  "A verifier must cite a finished shell check from its own session; a pass needs exit code zero.";

export async function publishVerdictReview(
  ctx: Ctx,
  context: ToolContext,
  target: MergeTarget | undefined,
  verdict: Pick<VerdictRecord, "id" | "head" | "result">,
  summary: string | undefined,
) {
  if (summary === undefined) return undefined;
  if (target?.forge !== "github" || !nonEmptyString(summary))
    throw new Error(
      "Posting a review requires a pinned GitHub PR and a public evidence summary.",
    );
  await ctx.permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    source: { type: "tool", messageID: context.messageID, id: context.id },
    action: "pstack_review",
    resources: [
      `${target.repository}#${String(target.pullRequest)} at ${verdict.head}`,
    ],
    save: [],
  });
  return publishReview(target, verdict, summary, context.signal);
}

async function recordVerdict(
  ctx: Ctx,
  store: RunStore,
  run: RunRecord,
  input: RunInput,
  context: ToolContext,
  worker: WorkerRecord | undefined,
) {
  const { sessionID, signal } = context;
  const { patch, head, verifier, result, evidence } = input;
  if (worker) {
    if (verifier !== undefined && verifier !== sessionID)
      throw new Error(
        "A verifier records its own verdict. Omit verifier, or name this session.",
      );
    if (worker.verifier !== true)
      throw new Error("This worker was not spawned as a verifier.");
  }
  const by = worker ? sessionID : verifier;
  if (
    !nonEmptyString(patch) ||
    !nonEmptyString(head) ||
    !nonEmptyString(by) ||
    !result ||
    !nonEmptyString(evidence)
  )
    throw new Error(
      worker
        ? "verdict needs patch, head, result and evidence."
        : "verdict needs patch, head, verifier, result and evidence.",
    );
  if (!worker) {
    if (by === sessionID)
      throw new Error(
        "A session cannot record itself as an independent verifier.",
      );
    if (!(await store.listWorkers(run.id)).some((entry) => entry.id === by))
      throw new Error(
        `${by} is not a recorded worker of this run. Check the verifier's evidence before recording a verdict.`,
      );
  }
  const recordedHead = worker ? head.trim().toLowerCase() : head;
  if (
    worker &&
    (!HEAD.test(recordedHead) || worker.sha?.toLowerCase() !== recordedHead)
  )
    throw new Error(
      "A verifier must report the full head of its verified checkout.",
    );
  let command: string | undefined;
  if (worker) {
    if (run.status !== "active")
      throw new Error("Only an active run accepts a verifier's verdict.");
    command = await executedCheck(
      ctx,
      sessionID,
      evidence,
      result,
      recordedHead,
      signal,
    );
    if (command === undefined) throw new Error(SHELL_CHECK_REQUIRED);
    if (command !== run.verify?.check) throw new Error(CHECK_MISMATCH);
  }
  signal.throwIfAborted();
  const id = randomUUID();
  const verdict: VerdictRecord = {
    id,
    patch,
    head: recordedHead,
    verifier: by,
    result,
    evidence,
    sessionID,
    ...(worker ? { origin: "verifier" as const } : {}),
    ...(command === undefined ? {} : { check: command }),
    created: Date.now(),
  };
  await store.putVerdict(run.id, verdict);
  return verdict;
}

export function registerRunTool(ctx: Ctx, store: RunStore, hooks: RunHooks) {
  const verificationReceipts = async (run: RunRecord, signal: AbortSignal) => {
    const [workers, local, hosted] = await Promise.all([
      store.listWorkers(run.id),
      store.listVerdicts(run.id),
      hooks.hostedVerdicts?.(run, signal),
    ]);
    const hostedIDs = new Set(
      workers.filter((worker) => worker.host).map((worker) => worker.id),
    );
    return {
      workers,
      verdicts: [
        ...local.filter((verdict) => !hostedIDs.has(verdict.verifier)),
        ...(hosted?.verdicts ?? []),
      ],
      failures: hosted?.failures ?? [],
    };
  };
  const assert = (context: ToolContext, action: string) =>
    ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      action: "pstack_run",
      resources: [action],
      save: [action],
    });

  const stopWorkers = (next: RunRecord, status: RunStatus) => {
    if (status === "held" || status === "stopped") return hooks.held(next);
    if (status === "complete") return (hooks.completed ?? hooks.held)(next);
    if (status === "paused") return hooks.paused?.(next) ?? Promise.resolve([]);
    return Promise.resolve([]);
  };

  const mergeReady = async (run: RunRecord, context: ToolContext) => {
    const playbook = basename(run.playbook ?? "");
    if (!MERGE_PLAYBOOKS.has(playbook))
      throw new Error(
        "Only Shipping and Autopilot-full check merge readiness.",
      );
    const verify = run.verify;
    const target = verify?.target;
    if (!verify || target?.forge !== "github")
      throw new Error("Merge readiness needs a pinned GitHub PR and base.");
    if (playbook === "shipping.md" && verify.remote !== true)
      throw new Error("Shipping requires verification on a separate host.");
    const assertCurrent = async () => {
      const current = await store.getRun(run.id);
      const mode = await store.getMode(context.sessionID);
      if (
        current?.status !== "active" ||
        current.updated !== run.updated ||
        mode?.runID !== run.id
      )
        throw new Error(
          "The run changed during the readiness check. Recheck its status.",
        );
      return current;
    };
    const currentReceipt = async () => {
      const current = await assertCurrent();
      const { workers, verdicts, failures } = await verificationReceipts(
        current,
        context.signal,
      );
      await assertCurrent();
      if (failures.length > 0)
        throw new Error(`No current receipt from: ${failures.join("; ")}.`);
      const { latest } = matchingVerdicts(
        { ...current, verify },
        workers,
        verdicts,
      );
      if (latest.some((entry) => entry.result === "FAIL"))
        throw new Error("A verifier reported FAIL at the required head.");
      for (const { id, reviewID, reviewTarget, result } of latest) {
        if (
          reviewID !== undefined &&
          result !== "FAIL" &&
          sameTarget(reviewTarget, target)
        )
          return { id, reviewID, result };
      }
      throw new Error(
        "Merge readiness needs an independent passing GitHub review.",
      );
    };
    const verdict = await currentReceipt();
    await checkMergeReadiness(gitHub(context.signal), target, {
      ...verdict,
      head: verify.head,
    });
    if ((await currentReceipt()).id !== verdict.id)
      throw new Error(
        "The verifier's receipt changed during the readiness check.",
      );
    return {
      content: `Merge-ready for operator handoff: ${target.repository}#${String(target.pullRequest)} at ${verify.head} into ${target.baseRef} at ${target.baseHead}. No merge was requested. Check the head and base again before landing.`,
      metadata: { ...target, head: verify.head },
    };
  };

  const close = async (
    run: RunRecord,
    status: RunStatus,
    reason: string | undefined,
    context: ToolContext,
  ) => {
    const next = await store.updateRun(
      run.id,
      (current) => ({
        ...current,
        status,
        ...(nonEmptyString(reason) && { reason }),
        wake: { ...current.wake, idle: false },
      }),
      run,
    );
    if (!next)
      throw new Error(
        `Run ${run.id} changed. Read its status before retrying.`,
      );
    const results = await Promise.allSettled([
      hooks.closed(next),
      stopWorkers(next, status),
    ]);
    const [wakeCleanup, workerCleanup] = results;
    const failures =
      workerCleanup.status === "fulfilled"
        ? workerCleanup.value
        : [String(workerCleanup.reason)];
    hooks.forget();
    return {
      content: [
        describeRun(next),
        `Recorded by session ${context.sessionID}.`,
        ...(wakeCleanup.status === "rejected"
          ? [`Could not confirm wake cleanup: ${String(wakeCleanup.reason)}`]
          : []),
        ...(failures.length > 0
          ? ["Could not confirm the stop for these workers:", ...failures]
          : []),
      ].join("\n"),
    };
  };

  const start = (input: RunInput, context: ToolContext) =>
    store.withModeChange(context.sessionID, async () => {
      const { signal } = context;
      const session = await ctx.session.get(
        { sessionID: context.sessionID },
        { signal },
      );
      const current = await store.runForSession(ctx, context.sessionID, {
        signal,
      });
      if (
        (current && current.sessionID !== context.sessionID) ||
        (await workerBoundary(ctx, store, session))
      )
        throw new Error(
          "The parent owns this run. Update the recorded worker instead of starting another run.",
        );
      if (current && OPEN_STATUSES.has(current.status))
        throw new Error(
          `Run ${current.id} is still ${current.status} in this session. Complete, stop or pause it, or update it.`,
        );
      signal.throwIfAborted();
      const run = await store.createRun(context.sessionID, {
        ...pick(input, ["goal", "playbook", "predicate", "scope", "phase"]),
        ...(input.verify && { verify: parseVerification(input.verify) }),
      });
      const mode = await store.getMode(context.sessionID);
      await store.putMode(context.sessionID, {
        mode: mode?.mode === "persistent" ? "persistent" : null,
        runID: run.id,
      });
      await hooks.opened(run);
      hooks.forget(context.sessionID);
      return { content: describeRun(run), metadata: { runID: run.id } };
    });

  const updateRemote = async (
    input: RunInput,
    { sessionID, signal }: ToolContext,
  ) => {
    const session = await ctx.session.get({ sessionID }, { signal });
    const scope = workerScope(session.metadata);
    if (
      scope?.remote !== true ||
      !nonEmptyString(scope.runID) ||
      (input.run !== undefined && scope.runID !== input.run)
    )
      return undefined;
    const progress = reportedProgress(session.metadata);
    const receipt = nonEmptyString(input.receipt) ? input.receipt : undefined;
    const update = {
      ...progress,
      ...pick(input, WORKER_FIELDS),
      receipts: appendReceipt(progress.receipts, receipt),
    };
    signal.throwIfAborted();
    await ctx.session.update({
      sessionID: session.id,
      metadata: { ...session.metadata, "pstack-progress": update },
    });
    return {
      content: `Recorded for remote worker ${session.id} in run ${scope.runID}: ${JSON.stringify(update)}`,
    };
  };

  const execute = async (input: RunInput, context: ToolContext) => {
    const { action } = input;
    const { signal } = context;
    await assert(context, action);
    signal.throwIfAborted();
    if (action === "start") return start(input, context);
    if (action === "update") {
      const remote = await updateRemote(input, context);
      if (remote) return remote;
    }
    if (action === "verdict") {
      const hosted = await hooks.hostedVerdict?.(input, context);
      if (hosted) return hosted;
    }

    const runID = nonEmptyString(input.run) ? input.run : undefined;
    const run =
      runID === undefined
        ? await store.runForSession(ctx, context.sessionID, { signal })
        : await store.getRun(runID);
    if (!run)
      throw new Error(
        runID === undefined
          ? "No pstack run in this session. Start one with action start."
          : `No pstack run ${runID}.`,
      );
    const worker =
      !run.mirrored && run.sessionID === context.sessionID
        ? undefined
        : await requireRunWorker(store, run, context.sessionID);
    if (
      worker &&
      action !== "update" &&
      action !== "status" &&
      action !== "verdict"
    )
      throw new Error(OWNER_ONLY[action]);
    signal.throwIfAborted();

    switch (action) {
      case "update": {
        if (!worker) {
          const verify = input.verify && parseVerification(input.verify);
          const next = await store.updateRun(run.id, (current) => {
            if (verify && !OPEN_STATUSES.has(current.status))
              throw new Error("A closed run cannot change its verification.");
            if (
              basename(current.playbook ?? "") === "autopilot-stack.md" &&
              input.playbook !== undefined &&
              basename(input.playbook) !== "autopilot-stack.md"
            )
              throw new Error(
                "Autopilot-stack cannot change to a merge-enabled playbook in the same run.",
              );
            return {
              ...current,
              ...pick(input, RUN_FIELDS),
              ...(verify && { verify }),
            };
          });
          return { content: describeRun(next ?? run) };
        }
        if (input.verify)
          throw new Error("Only the run's owner sets its verification.");
        const receipt = input.receipt;
        const next = await store.updateWorker(run.id, worker.id, (current) => ({
          ...current,
          ...pick(input, WORKER_FIELDS),
          ...(nonEmptyString(receipt) && {
            receipts: appendReceipt(current.receipts, receipt),
          }),
        }));
        return {
          content: `Recorded for worker ${worker.id} in run ${run.id}: ${JSON.stringify(pick(next ?? worker, WORKER_FIELDS))}`,
        };
      }
      case "status":
        return runStatus(store, hooks, run, worker === undefined, signal);
      case "wake": {
        const { idle } = input;
        if (idle === undefined)
          throw new Error("wake needs idle: true or false.");
        if (idle && run.status !== "active")
          throw new Error(
            `Run ${run.id} is ${run.status}. Resume it before arming its continuation.`,
          );
        const next = await store.updateRun(run.id, (current) => ({
          ...current,
          wake: { idle, round: current.wake.round },
        }));
        return { content: describeRun(next ?? run) };
      }
      case "schedule": {
        if (run.status !== "active") throw new Error(OWNER_ONLY.schedule);
        if (!input.trigger || (input.purpose?.trim() ?? "") === "")
          throw new Error("schedule needs a trigger and a purpose.");
        return hooks.schedule(run, input, context);
      }
      case "automation": {
        if (!nonEmptyString(input.automation))
          throw new Error("automation needs the automation ID.");
        if (input.disarm === true) {
          await hooks.disarmAutomation(
            run,
            input.automation,
            input.reason ?? "disarmed by the run",
          );
          return { content: `Disarmed ${input.automation} for run ${run.id}.` };
        }
        if (run.status !== "active")
          throw new Error(
            `Run ${run.id} is ${run.status}; it takes no new wakes.`,
          );
        await hooks.recordAutomation(
          run,
          input.automation,
          input.purpose ?? "wake",
        );
        return {
          content: `Recorded ${input.automation} for run ${run.id}. It is deleted when the run pauses, stops, holds or completes.`,
        };
      }
      case "verdict": {
        const verdict = await store.withVerificationChange(run.id, async () => {
          const current = await store.getRun(run.id);
          if (!current) throw new Error(`No pstack run ${run.id}.`);
          return recordVerdict(ctx, store, current, input, context, worker);
        });
        if (worker && input.review !== undefined) {
          const session = await ctx.session.get(
            { sessionID: context.sessionID },
            { signal },
          );
          const target = workerScope(session.metadata)?.verifierTarget;
          const reviewID = await publishVerdictReview(
            ctx,
            context,
            target,
            verdict,
            input.review,
          );
          if (reviewID !== undefined && target !== undefined)
            await store.putVerdict(run.id, {
              ...verdict,
              reviewID,
              reviewTarget: target,
            });
        }
        return {
          content: `Recorded ${verdict.result} for patch ${verdict.patch} at ${verdict.head} from ${verdict.verifier} in run ${run.id}.`,
        };
      }
      case "merge":
        throw new Error(
          "Direct merge is unsupported: GitHub cannot pin the verified base on the write. Use merge-ready for an operator handoff.",
        );
      case "merge-ready":
        return mergeReady(run, context);
      case "resume": {
        if (run.status === "held")
          throw new Error(
            `Run ${run.id} is held. The operator releases it first.`,
          );
        if (run.status !== "paused" && run.status !== "blocked")
          throw new Error(
            `Run ${run.id} is ${run.status}, so it cannot resume.`,
          );
        const next = await store.updateRun(
          run.id,
          (current) => ({
            ...current,
            status: "active",
            reason: input.reason ?? "resumed",
          }),
          run,
        );
        if (!next)
          throw new Error(
            `Run ${run.id} changed. Read its status before retrying.`,
          );
        await hooks.opened(next);
        hooks.forget();
        return { content: describeRun(next) };
      }
      case "release": {
        if (run.status !== "held")
          throw new Error(`Run ${run.id} is ${run.status}, not held.`);
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: {
            type: "tool",
            messageID: context.messageID,
            id: context.id,
          },
          action: RELEASE_ACTION,
          resources: [run.id],
          save: [],
        });
        signal.throwIfAborted();
        const next = await store.updateRun(
          run.id,
          (current) => ({
            ...current,
            status: "paused",
            reason: input.reason ?? "released by the operator",
          }),
          run,
        );
        if (!next)
          throw new Error(
            `Run ${run.id} changed while approval was pending. Read its status before retrying.`,
          );
        hooks.forget();
        return {
          content: describeRun(next),
        };
      }
      case "pause":
      case "block":
      case "complete":
      case "stop":
      case "hold":
        break;
    }
    const closing = CLOSING_ACTIONS[action];
    if ("missingReason" in closing && !nonEmptyString(input.reason))
      throw new Error(closing.missingReason);
    const { status } = closing;
    if (run.status === "held" && status !== "held" && status !== "stopped")
      throw new Error(`Run ${run.id} is held. The operator releases it first.`);
    if (!OPEN_STATUSES.has(run.status) && status !== run.status)
      throw new Error(`Run ${run.id} is already ${run.status}.`);
    if (
      status === "complete" &&
      run.status !== "complete" &&
      MERGE_PLAYBOOKS.has(basename(run.playbook ?? "")) &&
      !run.verify
    )
      throw new Error(
        "This playbook requires independent verification before completion. Pin the head and check first.",
      );
    if (status === "complete" && run.status !== "complete" && run.verify)
      return store.withVerificationChange(run.id, async () => {
        const { workers, verdicts, failures } = await verificationReceipts(
          run,
          signal,
        );
        const unmet = unmetVerification(run, workers, verdicts);
        if (unmet !== undefined || failures.length > 0)
          throw new Error(
            [
              unmet,
              failures.length > 0
                ? `No current receipt from: ${failures.join("; ")}.`
                : undefined,
            ]
              .filter(nonEmptyString)
              .join(" "),
          );
        return close(run, status, input.reason, context);
      });
    return close(run, status, input.reason, context);
  };

  return ctx.tool.transform((editor) => {
    editor.add({
      name: "run",
      description: [
        "Records and controls a pstack run: its goal, playbook, done predicate and checkpoints, its idle continuation and native automations, independent verdicts, and its lifecycle.",
        "The run is the durable record a session pickup or a supervisor reads; the decision trail and git stay authoritative for what happened.",
      ].join("\n"),
      input: RunInput,
      options: { namespace: "pstack", codemode: false },
      execute,
    });
  });
}
