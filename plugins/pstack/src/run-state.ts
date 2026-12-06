/**
 * Plugin storage and session metadata. These record names are this plugin's, not V2 APIs.
 *
 *   session:<id>:mode          one-shot or persistent mode, run ID, pinned upstream revision
 *   run:<id>                   goal, playbook path, done predicate, scope, phase, checkpoint, wake policy
 *   run:<id>:worker:<id>       native session ID, parent, host, role, model, brief, branch, exact SHA, state
 *   run:<id>:verdict:<id>      covered patch, head, independent verifier and evidence
 *   run:<id>:automation:<id>   native automation ID, purpose, lifecycle
 *
 * `ctx.storage` is plugin-scoped JSON without compare-and-set, so every loop-driven write re-reads first and applies
 * only to the state it was decided on, the way OpenCode's own goal plugin does. The session transcript stays in
 * OpenCode's history; this store holds pointers and lifecycle, not the run's story.
 */
import { randomUUID } from "node:crypto";
import { isSessionNotFoundError } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Schema } from "effect";
import { UPSTREAM_REVISION } from "./rpc.js";

export type Ctx = Plugin.Context;
export interface CancellableRequest {
  readonly signal: AbortSignal;
}

/**
 * Identifies this server process, so state an earlier process left behind is recognizable. OpenCode re-evaluates a
 * plugin's module when its files change, and may load it once per location, so a module-level random ID would change
 * without a restart. The process ID and the process start time do not.
 */
export const boot = () =>
  `${String(process.pid)}-${String(Math.round(performance.timeOrigin))}`;

export type Mode = "one-shot" | "persistent";

export interface ModeRecord {
  readonly mode: Mode | null;
  readonly runID?: string;
  /** The run's task was admitted with `queue` delivery, and OpenCode has not delivered it yet. */
  readonly queued?: boolean;
  readonly revision: string;
  readonly updated: number;
}

export const RUN_STATUSES = [
  "active",
  "paused",
  "blocked",
  "held",
  "complete",
  "stopped",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const OPEN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "active",
  "paused",
  "blocked",
  "held",
]);
export const RELEASE_ACTION = "pstack_release";

export interface RunRecord {
  readonly id: string;
  readonly sessionID: string;
  readonly mirrored?: true;
  readonly status: RunStatus;
  readonly stopCleanupPending?: true;
  readonly reason?: string;
  readonly goal?: string;
  readonly playbook?: string;
  readonly predicate?: string;
  readonly scope?: string;
  readonly phase?: string;
  readonly checkpoint?: string;
  readonly trail?: string;
  readonly rejectedModels?: readonly string[];
  readonly wake: {
    readonly idle: boolean;
    readonly round: number;
    readonly quiet?: string;
    readonly last?: number;
  };
  readonly boot: string;
  readonly revision: string;
  readonly created: number;
  readonly updated: number;
}

const PLACEMENTS = [
  "here",
  "worktree",
  "directory",
  "independent",
  "host",
] as const;
export type Placement = (typeof PLACEMENTS)[number];
const WORKER_STATES = [
  "pending",
  "placed",
  "running",
  "idle",
  "failed",
  "interrupted",
  "lost",
  "removed",
] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

const isOneOf = <T extends string>(
  values: readonly T[],
  value: unknown,
): value is T => values.some((item) => item === value);

export function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

export interface WorkerRecord {
  readonly id: string;
  readonly runID: string;
  readonly parentID: string;
  readonly agent: string;
  readonly description: string;
  readonly role?: string;
  readonly seat?: number;
  readonly model?: string;
  readonly notes?: readonly string[];
  readonly placement: Placement;
  /** True for a native child of `parentID`, whose reports OpenCode delivers itself. */
  readonly linked: boolean;
  readonly host?: { readonly name: string; readonly url: string };
  readonly directory?: string;
  readonly projectID?: string;
  readonly ref?: string;
  readonly branch?: string;
  readonly sha?: string;
  readonly readOnly?: boolean;
  readonly createdWorktree?: boolean;
  readonly state: WorkerState;
  readonly reason?: string;
  readonly boot?: string;
  readonly stuckAfter?: string;
  readonly deadline?: number;
  readonly trail?: string;
  readonly phase?: string;
  readonly checkpoint?: string;
  readonly receipts?: readonly string[];
  readonly relayed?: readonly string[];
  readonly relayedThrough?: number;
  readonly created: number;
  readonly updated: number;
}

export interface VerdictRecord {
  readonly id: string;
  readonly patch: string;
  readonly head: string;
  readonly verifier: string;
  readonly result: "PASS" | "PASS+NOTES" | "FAIL";
  readonly evidence: string;
  readonly sessionID: string;
  readonly created: number;
}

export interface AutomationRecord {
  readonly id: string;
  readonly purpose: string;
  readonly trigger?: "timer" | "event";
  readonly state: "armed" | "disarmed";
  readonly deletePending?: true;
  readonly reason?: string;
  readonly created: number;
  readonly updated: number;
}

export const keys = {
  mode: (sessionID: string) => `session:${sessionID}:mode`,
  modelsEntry: (sessionID: string) => `session:${sessionID}:models-entry`,
  hold: (sessionID: string) => `session:${sessionID}:worker-hold`,
  run: (runID: string) => `run:${runID}`,
  worker: (runID: string, workerID: string) =>
    `run:${runID}:worker:${workerID}`,
  workers: (runID: string) => `run:${runID}:worker:`,
  verdict: (runID: string, id: string) => `run:${runID}:verdict:${id}`,
  verdicts: (runID: string) => `run:${runID}:verdict:`,
  automation: (runID: string, id: string) => `run:${runID}:automation:${id}`,
  automations: (runID: string) => `run:${runID}:automation:`,
};

export const newRunID = () =>
  `run_${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isModeRecord = (value: unknown): value is ModeRecord =>
  isRecord(value) &&
  (value["mode"] === null ||
    value["mode"] === "one-shot" ||
    value["mode"] === "persistent") &&
  typeof value["revision"] === "string" &&
  typeof value["updated"] === "number";

function isRunRecord(value: unknown): value is RunRecord {
  if (!isRecord(value)) return false;
  const wake = value["wake"];
  return (
    typeof value["id"] === "string" &&
    typeof value["sessionID"] === "string" &&
    typeof value["status"] === "string" &&
    isRecord(wake) &&
    typeof wake["idle"] === "boolean" &&
    typeof wake["round"] === "number" &&
    typeof value["boot"] === "string" &&
    typeof value["created"] === "number" &&
    typeof value["updated"] === "number"
  );
}

export const isWorkerRecord = (value: unknown): value is WorkerRecord =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["runID"] === "string" &&
  typeof value["parentID"] === "string" &&
  typeof value["agent"] === "string" &&
  typeof value["description"] === "string" &&
  isOneOf(PLACEMENTS, value["placement"]) &&
  typeof value["linked"] === "boolean" &&
  isOneOf(WORKER_STATES, value["state"]) &&
  typeof value["created"] === "number" &&
  typeof value["updated"] === "number";

const isVerdictRecord = (value: unknown): value is VerdictRecord =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["patch"] === "string" &&
  typeof value["head"] === "string" &&
  typeof value["verifier"] === "string" &&
  typeof value["result"] === "string" &&
  typeof value["evidence"] === "string" &&
  typeof value["sessionID"] === "string" &&
  typeof value["created"] === "number";

const isAutomationRecord = (value: unknown): value is AutomationRecord =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["purpose"] === "string" &&
  typeof value["state"] === "string" &&
  typeof value["created"] === "number" &&
  typeof value["updated"] === "number";

const isHoldRecord = (value: unknown): value is { held: boolean } =>
  isRecord(value) && typeof value["held"] === "boolean";

export const errorText = (error: unknown) =>
  error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && "message" in error
      ? String(error.message)
      : String(error);

export async function getSessionIfFound(
  ctx: Ctx,
  sessionID: string,
  request?: CancellableRequest,
) {
  try {
    return await ctx.session.get({ sessionID }, request);
  } catch (error) {
    if (isSessionNotFoundError(error)) return undefined;
    throw error;
  }
}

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
  return {
    parentID: marker["parentID"],
    ...(typeof marker["runID"] === "string" ? { runID: marker["runID"] } : {}),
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

type Session = Awaited<ReturnType<Ctx["session"]["get"]>>;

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
const pendingWrites = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingWrites.get(key);
  const next = previous ? previous.then(operation, operation) : operation();
  pendingWrites.set(key, next);
  return next.finally(() => {
    if (pendingWrites.get(key) === next) pendingWrites.delete(key);
  });
}

export class RunStore {
  private readonly workerIndex = new Map<
    string,
    { runID: string; workerID: string }
  >();
  private workerScan: Promise<void> | undefined;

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

  async scan<T>(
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

  removeMode(sessionID: string) {
    return this.storage.remove(keys.mode(sessionID));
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

  workerHold(sessionID: string) {
    return this.read(keys.hold(sessionID), isHoldRecord);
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
      Pick<RunRecord, "goal" | "playbook" | "predicate" | "scope" | "phase">
    > = {},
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
    await this.write(keys.worker(worker.runID, worker.id), worker);
    this.workerIndex.set(worker.id, {
      runID: worker.runID,
      workerID: worker.id,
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
      await this.putWorker(updated);
      return updated;
    });
  }

  async listWorkers(runID: string) {
    return (await this.scan(keys.workers(runID), isWorkerRecord)).map(
      (entry) => entry.value,
    );
  }

  private scanWorkers(): Promise<void> {
    if (this.workerScan) return this.workerScan;
    const scan = (async () => {
      for (const entry of await this.scan("run:", isWorkerRecord)) {
        if (!entry.key.includes(":worker:")) continue;
        this.workerIndex.set(entry.value.id, {
          runID: entry.value.runID,
          workerID: entry.value.id,
        });
      }
    })().finally(() => {
      if (this.workerScan === scan) this.workerScan = undefined;
    });
    this.workerScan = scan;
    return scan;
  }

  async workerForSession(sessionID: string): Promise<WorkerRecord | undefined> {
    const indexed = this.workerIndex.get(sessionID);
    if (indexed) {
      const worker = await this.getWorker(indexed.runID, indexed.workerID);
      if (worker) return worker;
      this.workerIndex.delete(sessionID);
    }
    const inFlight = this.workerScan;
    if (inFlight) {
      await inFlight;
      const found = this.workerIndex.get(sessionID);
      if (found) {
        const worker = await this.getWorker(found.runID, found.workerID);
        if (worker) return worker;
      }
    }
    await this.scanWorkers();
    const found = this.workerIndex.get(sessionID);
    return found ? this.getWorker(found.runID, found.workerID) : undefined;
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
    for (const entry of await this.scan(`run:${runID}:`, isRecord))
      await this.storage.remove(entry.key);
    await this.storage.remove(keys.run(runID));
    for (const [sessionID, indexed] of this.workerIndex)
      if (indexed.runID === runID) this.workerIndex.delete(sessionID);
  }
}

export const RUN_ACTIONS = [
  "start",
  "update",
  "status",
  "wake",
  "schedule",
  "automation",
  "verdict",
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

export const RunInput = Schema.Struct({
  action: Schema.Literals(RUN_ACTIONS).annotate({
    description: [
      "start: open a run for this session; a /poteto-mode task already has one, so record its goal and predicate with update instead. update: record goal, playbook, predicate, scope, phase, checkpoint or trail (a worker records its own).",
      "status: the run, its workers, automations, verdicts. wake: arm or disarm the idle continuation (idle).",
      "schedule: create a native timer or authorized MCP watch bound to this run (trigger, purpose). automation: record a native automation bound to this session, or disarm one. verdict: record an independent verifier's verdict.",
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
  result: Schema.optionalKey(Schema.Literals(["PASS", "PASS+NOTES", "FAIL"])),
  evidence: Schema.optionalKey(Schema.String),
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
  verdict:
    "The run's owner records independent verdicts from the workers' evidence.",
  pause: "Only the run's owner session can pause it.",
  block: "Only the run's owner session can block it.",
  complete: "Only the run's owner session can complete it.",
  stop: "Only the run's owner session can stop it.",
  hold: "Only the run's owner session can hold it.",
  resume: "Only the run's owner session resumes it.",
  release: "Only the run's owner session releases it.",
} satisfies Record<
  Exclude<RunInput["action"], "start" | "update" | "status">,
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
  const [workers, automations, verdicts] = await Promise.all([
    store.listWorkers(run.id),
    store.listAutomations(run.id),
    store.listVerdicts(run.id),
  ]);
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
        `- ${entry.result} for patch ${entry.patch} at ${entry.head} by ${entry.verifier}: ${entry.evidence}`,
    ),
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

async function recordVerdict(
  store: RunStore,
  run: RunRecord,
  input: RunInput,
  sessionID: string,
) {
  const { patch, head, verifier, result, evidence } = input;
  if (
    !nonEmptyString(patch) ||
    !nonEmptyString(head) ||
    !nonEmptyString(verifier) ||
    !result ||
    !nonEmptyString(evidence)
  )
    throw new Error(
      "verdict needs patch, head, verifier, result and evidence.",
    );
  if (verifier === sessionID)
    throw new Error(
      "A session cannot record itself as an independent verifier.",
    );
  if (!(await store.listWorkers(run.id)).some((entry) => entry.id === verifier))
    throw new Error(
      `${verifier} is not a recorded worker of this run. Check the verifier's evidence before recording a verdict.`,
    );
  const id = `${patch.slice(0, 16)}-${Date.now().toString(36)}`;
  await store.putVerdict(run.id, {
    id,
    patch,
    head,
    verifier,
    result,
    evidence,
    sessionID,
    created: Date.now(),
  });
  return {
    content: `Recorded ${result} for patch ${patch} at ${head} from ${verifier} in run ${run.id}.`,
  };
}

export function registerRunTool(ctx: Ctx, store: RunStore, hooks: RunHooks) {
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
      const run = await store.createRun(
        context.sessionID,
        pick(input, ["goal", "playbook", "predicate", "scope", "phase"]),
      );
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
    if (worker && action !== "update" && action !== "status")
      throw new Error(OWNER_ONLY[action]);
    signal.throwIfAborted();

    switch (action) {
      case "update": {
        if (!worker) {
          const next = await store.updateRun(run.id, (current) => ({
            ...current,
            ...pick(input, RUN_FIELDS),
          }));
          return { content: describeRun(next ?? run) };
        }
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
      case "verdict":
        return recordVerdict(store, run, input, context.sessionID);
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
    if (!OPEN_STATUSES.has(run.status) && status !== run.status)
      throw new Error(`Run ${run.id} is already ${run.status}.`);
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
