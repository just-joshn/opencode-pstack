import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { OpenCode } from "@opencode/client";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Effect, Schema } from "effect";
import {
  BLINDING_READ_ACTIONS,
  UNCHECKED_WRITE_ACTIONS,
} from "./authorization.ts";
import {
  type CancellableRequest,
  type Ctx,
  getSessionIfFound,
  isMissingSession,
  messageID,
  newSessionID,
} from "./host-session.ts";
import {
  catalogFrom,
  EFFORTS,
  formatRef,
  isRejectedRef,
  type ModelRef,
  parseValue,
  PANEL_ROLES,
  readRoleFile,
  type Resolved,
  ResolveError,
  resolveRole,
  ROLES,
  vendorOf,
} from "./models.ts";
import { PACKAGE_ROOT } from "./paths.ts";
import { type RoleAgents, VARIANT_BASES, variantID } from "./role-agents.ts";
import { PstackRpc, release } from "./rpc.js";
import {
  boot,
  CHECK_MISMATCH,
  matchesVerification,
  executedCheck,
  publishVerdictReview,
  isHostedReceipt,
  isWorkerRecord,
  OPEN_STATUSES,
  reportedProgress,
  type RunInput,
  type RunRecord,
  type RunStore,
  SHELL_CHECK_REQUIRED,
  type VerdictRecord,
  type WorkerRecord,
  type WorkerState,
  workerBoundary,
  workerScope,
} from "./run-state.ts";
import { errorText, isRecord, nonEmptyString as filled } from "./values.ts";

const exec = promisify(execFile);
const PLACEMENT_TIMEOUT_MS = 15_000;
const PLACEMENT_RETRY_MS = 200;

const WORKTREE_TOKEN_LENGTH = 14;

function worktreeName(requested: string | undefined, workerID: string) {
  const base = (requested ?? "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "pstack"}-${workerID.slice(-WORKTREE_TOKEN_LENGTH).toLowerCase()}`;
}

function ownsWorktree(directory: string, workerID: string) {
  return path
    .basename(directory)
    .endsWith(`-${workerID.slice(-WORKTREE_TOKEN_LENGTH).toLowerCase()}`);
}

type WorktreeClient = Pick<Ctx["worktree"], "list" | "remove">;

async function reclaimWorktree(
  api: WorktreeClient,
  projectID: string,
  worker: Pick<WorkerRecord, "id" | "directory">,
) {
  if (filled(worker.directory)) {
    await api.remove({
      projectID,
      directory: worker.directory,
      force: false,
    });
    return;
  }
  for (const entry of await api.list({ projectID }))
    if (ownsWorktree(entry.directory, worker.id))
      await api.remove({ projectID, directory: entry.directory, force: false });
}

function withText<Key extends string>(key: Key, value: unknown) {
  const result: Partial<Record<Key, string>> = {};
  if (filled(value)) result[key] = value;
  return result;
}

const isGone = (worker: Pick<WorkerRecord, "state">) =>
  worker.state === "removed" || worker.state === "lost";

const isInFlight = (worker: Pick<WorkerRecord, "state">) =>
  worker.state === "running" ||
  worker.state === "pending" ||
  worker.state === "placed";

function rpcFailures(value: unknown): string[] {
  const failures = isRecord(value) ? value["failures"] : undefined;
  if (
    !Array.isArray(failures) ||
    !failures.every((failure) => typeof failure === "string")
  )
    throw new Error(
      "The remote pstack host sent a malformed controlWorker reply.",
    );
  return failures;
}

type AgentInfo = Awaited<ReturnType<Ctx["agent"]["get"]>>["data"];
type CallerSession = Awaited<ReturnType<Ctx["session"]["get"]>>;

interface LocationInventory {
  readonly agent: AgentInfo;
  readonly models: Awaited<ReturnType<Ctx["model"]["list"]>>;
}
type LocationReader = (
  agentID: string,
  signal: AbortSignal,
) => Promise<LocationInventory | undefined>;

// The 2.4.3 context's model API is location-bound, and OpenCode can evaluate a local plugin's modules again for
// another checkout. Share only the catalog readers between copies of this release in the same server process.
const locationRegistry = Symbol.for(
  `${PstackRpc.id}/${release.version}/${String(release.workerProtocol)}/worker-locations`,
);
const server = globalThis as typeof globalThis & {
  [locationRegistry]?: Map<string, LocationReader>;
};
const locationReaders =
  server[locationRegistry] ?? new Map<string, LocationReader>();
server[locationRegistry] = locationReaders;
const locationKey = (directory: string, workspaceID?: string) =>
  JSON.stringify([directory, workspaceID]);

export function registerWorkerLocation(ctx: Ctx, roleAgents?: RoleAgents) {
  const key = locationKey(ctx.location.directory, ctx.location.workspaceID);
  const read: LocationReader = async (agentID, signal) => {
    const plugins = await ctx.plugin.list(undefined, { signal });
    if (
      !plugins.data.some(
        (plugin) =>
          plugin.id === PstackRpc.id && plugin.state.status === "active",
      )
    )
      return;
    const loadAgent = async () => {
      try {
        return (await ctx.agent.get({ agentID }, { signal })).data;
      } catch (error) {
        if (!roleAgents) throw error;
        await roleAgents.refresh();
        return (await ctx.agent.get({ agentID }, { signal })).data;
      }
    };
    const [agent, models] = await Promise.all([
      loadAgent(),
      ctx.model.list(undefined, { signal }),
    ]);
    return { agent, models };
  };
  locationReaders.set(key, read);
  return () => {
    if (locationReaders.get(key) === read) locationReaders.delete(key);
  };
}

export async function readWorkerLocation(
  ctx: Ctx,
  directory: string,
  agentID: string,
  signal: AbortSignal,
) {
  // Cross-location agent reads start the destination instance, even if its registry is still cold.
  const { location } = await ctx.agent.list(
    { location: { directory } },
    { signal },
  );
  const key = locationKey(location.directory, ctx.location.workspaceID);
  const deadline = Date.now() + PLACEMENT_TIMEOUT_MS;
  for (;;) {
    signal.throwIfAborted();
    const inventory = await locationReaders.get(key)?.(agentID, signal);
    if (inventory) return inventory;
    if (Date.now() >= deadline)
      throw new Error(
        `pstack is not active in ${directory}. Load it there before starting a placed worker.`,
      );
    await delay(PLACEMENT_RETRY_MS, undefined, { signal });
  }
}

export const WORKER_RULES_PATH = path.join(
  PACKAGE_ROOT,
  "skills",
  "poteto-mode",
  "worker.md",
);

function kickoff(prompt: string, workerRules = WORKER_RULES_PATH) {
  const body = prompt.replace(
    /^Read .*\/worker\.md before anything else\.(?:\r?\n|$)/,
    "",
  );
  return `Read ${workerRules} before anything else.\nYou are a subagent spawned by another session.\n${body}`;
}

export interface HostOption {
  readonly name: string;
  readonly url: string;
  readonly directory: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface WorkerOptions {
  readonly hosts: readonly HostOption[];
  /** Mirrors `experimental.subagent_depth` for sessions OpenCode does not link as children. Defaults to 1. */
  readonly subagentDepth: number;
}

export function parseWorkerOptions(
  options: Readonly<Record<string, unknown>>,
): WorkerOptions {
  if (options["hosts"] !== undefined && !Array.isArray(options["hosts"]))
    console.warn("pstack: the hosts option must be a list; no hosts are set");
  const hosts: readonly unknown[] = Array.isArray(options["hosts"])
    ? options["hosts"]
    : [];
  const parsed: HostOption[] = [];
  for (const [index, entry] of hosts.entries()) {
    if (
      !isRecord(entry) ||
      !filled(entry["name"]) ||
      typeof entry["url"] !== "string" ||
      !filled(entry["directory"])
    ) {
      console.warn(
        `pstack: ignoring host option ${String(index)}; it needs a string name, url and directory`,
      );
      continue;
    }
    const endpoint = URL.parse(entry["url"]);
    if (
      endpoint === null ||
      (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") ||
      endpoint.username !== "" ||
      endpoint.password !== "" ||
      endpoint.search !== "" ||
      endpoint.hash !== ""
    ) {
      console.warn(
        `pstack: ignoring host option ${String(index)}; use an HTTP(S) URL without credentials, a query or fragment. Pass credentials as headers.`,
      );
      continue;
    }
    const headers = isRecord(entry["headers"])
      ? Object.fromEntries(
          Object.entries(entry["headers"]).filter(
            (pair): pair is [string, string] => typeof pair[1] === "string",
          ),
        )
      : undefined;
    parsed.push({
      name: entry["name"],
      url: entry["url"],
      directory: entry["directory"],
      ...(headers ? { headers } : {}),
    });
  }
  const configured = options["subagent_depth"];
  const depth =
    typeof configured === "number" &&
    Number.isInteger(configured) &&
    configured > 0
      ? configured
      : undefined;
  if (configured !== undefined && depth === undefined)
    console.warn("pstack: subagent_depth must be a positive integer; using 1");
  return { hosts: parsed, subagentDepth: depth ?? 1 };
}

async function git(cwd: string, args: readonly string[], signal: AbortSignal) {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    timeout: 60_000,
    signal,
  });
  return stdout.trim();
}

const gitExitedNonZero = (error: unknown, status?: number) =>
  isRecord(error) &&
  typeof error["code"] === "number" &&
  (status === undefined || error["code"] === status);

const realpathOrResolveMissing = async (directory: string) => {
  try {
    return await realpath(directory);
  } catch (error) {
    if (
      isRecord(error) &&
      (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")
    )
      return path.resolve(directory);
    throw error;
  }
};

function isInside(root: string, directory: string) {
  const relative = path.relative(root, directory);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

const commitOf = (cwd: string, ref: string, signal: AbortSignal) =>
  git(
    cwd,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    signal,
  ).catch((error: unknown) => {
    if (!gitExitedNonZero(error)) throw error;
    throw new Error(
      `${ref} does not resolve to a commit in ${cwd}. Fetch it first.`,
      { cause: error },
    );
  });

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const FULL_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const QUESTION_DENY = {
  action: "question",
  resource: "*",
  effect: "deny",
} as const;

const READ_ONLY_DENIES = [
  ...UNCHECKED_WRITE_ACTIONS,
  ...BLINDING_READ_ACTIONS,
].map((action) => ({ action, resource: "*", effect: "deny" }) as const);

interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

const workerPermissions = (
  caller: { readonly permissions?: readonly PermissionRule[] },
  readOnly: boolean,
) => [
  ...(caller.permissions ?? []),
  QUESTION_DENY,
  ...(readOnly ? READ_ONLY_DENIES : []),
];
const DURATION_MS: Readonly<Record<string, number>> = {
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
};

function deadline(stuckAfter: string | undefined, now: number) {
  if (!filled(stuckAfter)) return {};
  const match = /^(\d+(?:\.\d+)?)\s+(second|minute|hour|day)s?$/i.exec(
    stuckAfter.trim(),
  );
  const amount = match?.[1];
  const unit = match?.[2];
  const unitMs =
    unit === undefined ? undefined : DURATION_MS[unit.toLowerCase()];
  const delta =
    amount !== undefined && unitMs !== undefined ? Number(amount) * unitMs : 0;
  if (!(delta > 0) || now + delta >= 8.64e15)
    throw new Error(
      'stuckAfter must be a positive duration, such as "40 minutes".',
    );
  return { stuckAfter, deadline: now + delta };
}

function assertPlacement(input: SpawnInput) {
  const placements = [
    input.host,
    input.directory,
    input.worktree === true ? "worktree" : undefined,
  ].filter(Boolean);
  if (placements.length > 1)
    throw new Error("Choose one placement: host, directory, or worktree.");
  if (filled(input.sessionID) && placements.length > 0)
    throw new Error(
      "A follow-up reaches the child where it already runs. Omit host, directory and worktree with sessionID.",
    );
}

function withSpawnDefaults(input: SpawnInput) {
  const readOnly =
    input.role === "arena cross-judge pool" || input.readOnly === true;
  return {
    ...input,
    readOnly,
    worktree:
      input.worktree === true ||
      (!readOnly && !filled(input.host) && !filled(input.directory)),
  };
}

function pendingWorker(
  input: SpawnInput,
  ids: {
    readonly id: string;
    readonly runID: string;
    readonly parentID: string;
  },
  model?: ModelRef,
) {
  const now = Date.now();
  return {
    ...ids,
    agent: input.agent,
    description: input.description,
    ...(input.role ? { role: input.role } : {}),
    ...(input.seat !== undefined ? { seat: input.seat } : {}),
    ...(model ? { model: formatRef(model) } : {}),
    ...(input.verifier === true ? { verifier: true as const } : {}),
    ...(input.readOnly === true ? { readOnly: true } : {}),
    boot: boot(),
    state: "pending" as const,
    ...deadline(input.stuckAfter, now),
    created: now,
    updated: now,
  };
}

function workerMarker(
  runID: string,
  parentID: string,
  readOnly: boolean,
  directory?: string,
  verification?: RunRecord["verify"],
) {
  return {
    pstack: {
      runID,
      parentID,
      readOnly,
      ...(filled(directory) ? { directory } : {}),
      ...(verification === undefined ? {} : { verifier: verification }),
    },
  };
}

function repositoryKey(remoteURL: string) {
  const normalize = (name: string) =>
    name.replace(/\/+$/, "").replace(/\.git$/, "");
  if (remoteURL.includes("://")) {
    const url = new URL(remoteURL);
    if (url.protocol === "file:")
      return normalize(decodeURIComponent(url.pathname));
    return `${url.host.toLowerCase()}${normalize(url.pathname)}`;
  }
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(remoteURL);
  const host = scp?.[1];
  const pathPart = scp?.[2];
  if (host !== undefined && pathPart !== undefined)
    return `${host.toLowerCase()}/${normalize(pathPart)}`;
  return normalize(remoteURL);
}

async function qualifiedRef(
  directory: string,
  ref: string,
  signal: AbortSignal,
) {
  if (ref.startsWith("refs/")) return ref;
  const [branch, tag] = [`refs/heads/${ref}`, `refs/tags/${ref}`];
  const found = (
    await git(
      directory,
      ["for-each-ref", "--format=%(refname)", branch, tag],
      signal,
    )
  ).split("\n");
  return !found.includes(branch) && found.includes(tag) ? tag : branch;
}

async function validRemoteRef(
  directory: string,
  ref: string,
  signal: AbortSignal,
) {
  const qualified = await qualifiedRef(directory, ref, signal);
  await git(directory, ["check-ref-format", qualified], signal).catch(
    (error: unknown) => {
      if (!gitExitedNonZero(error)) throw error;
      throw new Error(
        "BLOCKED: The requested remote ref is not a valid Git ref.",
        { cause: error },
      );
    },
  );
  return qualified;
}

async function pushRepository(
  directory: string,
  ref: string,
  signal: AbortSignal,
) {
  const branch = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : undefined;
  const config = (key: string) =>
    git(directory, ["config", "--get", key], signal).catch((error: unknown) => {
      if (!gitExitedNonZero(error, 1)) throw error;
      return "";
    });
  let configured = "";
  if (branch !== undefined && branch !== "")
    configured = await config(`branch.${branch}.pushRemote`);
  if (configured === "") configured = await config("remote.pushDefault");
  if (configured === "" && branch !== undefined && branch !== "")
    configured = await config(`branch.${branch}.remote`);
  let remote: string | undefined = configured;
  if (!filled(remote)) {
    const [onlyRemote, anotherRemote] = (
      await git(directory, ["remote"], signal)
    ).split("\n");
    if (!filled(anotherRemote)) remote = onlyRemote;
  }
  if (!filled(remote) || remote === ".")
    throw new Error(
      "BLOCKED: Configure a Git push remote for the requested ref before placing a remote worker.",
    );
  try {
    return await git(
      directory,
      ["remote", "get-url", "--push", "--", remote],
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(
      "BLOCKED: Could not resolve the configured Git push remote.",
      { cause: error },
    );
  }
}

/** OpenCode recognizes a plain permission rejection by its error object and ends the step. */
async function callTool(
  context: ToolContext,
  name: string,
  input: Record<string, unknown>,
) {
  return Effect.runPromise(context.tool.call(name, input), {
    signal: context.signal,
  });
}

const textParts = (parts: readonly unknown[]) =>
  parts
    .flatMap((part) =>
      isRecord(part) &&
      part["type"] === "text" &&
      typeof part["text"] === "string"
        ? [part["text"]]
        : [],
    )
    .join("\n");

const contentText = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? textParts(content)
      : "";

export function lastReply(
  messages: readonly { readonly type: string; readonly content?: unknown }[],
) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.type !== "assistant" || !Array.isArray(message.content))
      continue;
    const text = textParts(message.content).trim();
    if (text !== "") return text;
  }
  return "";
}

export const isBusy = (time: {
  readonly busy?: number | undefined;
  readonly idle?: number | undefined;
}) => (time.busy ?? 0) > (time.idle ?? 0);

const toRef = (
  model:
    | {
        readonly id: string;
        readonly providerID: string;
        readonly variant?: string;
      }
    | undefined,
): ModelRef | undefined =>
  model
    ? {
        providerID: model.providerID,
        id: model.id,
        ...(filled(model.variant) ? { variant: model.variant } : {}),
      }
    : undefined;

function recordedModel(worker: WorkerRecord): ModelRef | undefined {
  const ref = filled(worker.model) ? parseValue(worker.model) : undefined;
  return ref?.kind === "ref" ? ref : undefined;
}

function assertModelNotExcluded(
  model: ModelRef | undefined,
  rejected: ReadonlySet<string> | undefined,
) {
  if (model && isRejectedRef(model, rejected))
    throw new Error(
      `${formatRef(model)} was already rejected in this run and will not be retried. Choose a different model.`,
    );
}

function usesLegacyRoleAgent(agent: string | undefined, worker: WorkerRecord) {
  if (!filled(worker.role)) return false;
  const role = worker.role.replaceAll(/[^a-z0-9-]+/g, "-");
  return agent === `pstack-${worker.agent}-${role}-${String(worker.seat ?? 1)}`;
}

export const SpawnInput = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The subagent to run: poteto-agent, general, explore, comment-sicko, or another subagent-mode agent.",
  }),
  description: Schema.String.annotate({
    description: "A short 3-5 word label for the task, shown to the user.",
  }),
  prompt: Schema.String.annotate({
    description:
      "The complete, standalone kickoff. Its first line is `Read <path>/worker.md before anything else.`",
  }),
  role: Schema.optionalKey(Schema.Literals(ROLES)).annotate({
    description:
      "The pstack role whose line in the role file picks the model, such as bug-fix or swarm workers.",
  }),
  seat: Schema.optionalKey(Schema.Int).annotate({
    description:
      "For a panel role (arena runners, arena cross-judge pool, interrogate reviewers): the 1-based entry in its list.",
  }),
  effort: Schema.optionalKey(Schema.Literals(EFFORTS)).annotate({
    description:
      "The level this job needs, at most xhigh. Ignored for panel seats, which keep their listed level.",
  }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      "A model the user named, a race arm, or a source-defined exception: provider/model#variant. Outside a panel, use Fable only if the user named it for this task or two Opus 5.5 xhigh runs of the same brief failed the check. This field overrides role.",
  }),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Model references (provider/model#variant) already rejected at runtime; recorded on the run and never retried.",
  }),
  sessionID: Schema.optionalKey(Schema.String).annotate({
    description:
      "Continue an existing child where it already runs, for state that is costly to move. Omit to start fresh.",
  }),
  worktree: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Place the child in a new native worktree before its first prompt.",
  }),
  name: Schema.optionalKey(Schema.String).annotate({
    description: "Name for the new worktree.",
  }),
  directory: Schema.optionalKey(Schema.String).annotate({
    description:
      "Place the child in this existing checkout of the same repository, such as a worktree you prepared.",
  }),
  host: Schema.optionalKey(Schema.String).annotate({
    description:
      "Run on a provisioned remote OpenCode host. Use auto for the first configured host or supply its name. Requires a pushed ref and full SHA; no local fallback.",
  }),
  ref: Schema.optionalKey(Schema.String).annotate({
    description:
      "The branch, tag or SHA the placed child starts from. Its HEAD is checked before the first prompt.",
  }),
  sha: Schema.optionalKey(Schema.String).annotate({
    description:
      "The exact expected commit SHA. Required with host, together with the pushed ref.",
  }),
  verifier: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether this fresh worker is designated by the run owner to verify its required head in a new worktree. Pass that full SHA.",
  }),
  readOnly: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Restrict the worker to read/search tools. Required for a judge; shell, writes, subagents and MCP are denied.",
  }),
  stuckAfter: Schema.optionalKey(Schema.String).annotate({
    description:
      'How long, from past runs of its kind, before a supervisor should treat it as stuck, such as "40 minutes".',
  }),
  run: Schema.optionalKey(Schema.String).annotate({
    description:
      "The pstack run ID from your brief. Defaults to this session's run.",
  }),
});
export type SpawnInput = typeof SpawnInput.Type;

export interface WorkerDeps {
  readonly store: RunStore;
  readonly options: WorkerOptions;
  readonly roleAgents?: RoleAgents;
  readonly ensureRun: (sessionID: string) => Promise<RunRecord>;
  readonly location: (
    directory: string,
    agentID: string,
    signal: AbortSignal,
  ) => Promise<LocationInventory>;
  readonly moveTimeout?: number;
  readonly watchTimeout?: number;
}

interface ChildIDs {
  readonly runID: string;
  readonly id: string;
}

interface Checkout {
  readonly directory: string;
  readonly sha?: string;
  readonly branch?: string;
  readonly created: boolean;
}

interface WorkerModel {
  readonly resolved: Resolved;
  readonly agent: string;
  readonly agentModel: ModelRef | undefined;
  readonly model: ModelRef | undefined;
}

const sameRef = (a: ModelRef | undefined, b: ModelRef | undefined) =>
  (a ? formatRef(a) : undefined) === (b ? formatRef(b) : undefined);

type Catalog = ReturnType<typeof catalogFrom>;
type HostClient = ReturnType<typeof OpenCode.make>;

async function cancelRunningJobs(client: HostClient, sessionID: string) {
  const jobs = await client.experimental.job.list({
    sessionID,
    descendants: true,
    status: "running",
  });
  await Promise.all(
    jobs.map((job) => client.experimental.job.cancel({ id: job.id })),
  );
}

async function workerControlFailures(
  workers: readonly WorkerRecord[],
  control: (worker: WorkerRecord) => Promise<readonly string[]>,
) {
  const results = await Promise.allSettled(workers.map(control));
  return results.flatMap((result, index) => {
    if (result.status === "fulfilled") return result.value;
    const worker = workers[index];
    return worker === undefined
      ? []
      : [`${worker.id}: ${errorText(result.reason)}`];
  });
}

const catalogHas = (catalog: Catalog, model: ModelRef) =>
  catalog.some(
    (entry) =>
      entry.providerID === model.providerID &&
      entry.id === model.id &&
      (!filled(model.variant) || entry.variants.includes(model.variant)),
  );

function assertDifferentVendor(
  catalog: Catalog,
  judge: ModelRef | undefined,
  parent: ModelRef | undefined,
) {
  const vendor = (ref: ModelRef | undefined) =>
    ref
      ? (catalog.find(
          (model) => model.providerID === ref.providerID && model.id === ref.id,
        )?.vendor ?? vendorOf(ref))
      : "unknown";
  const judgeVendor = vendor(judge);
  const ownerVendor = vendor(parent);
  if (
    judgeVendor === "unknown" ||
    ownerVendor === "unknown" ||
    judgeVendor === ownerVendor
  )
    throw new ResolveError(
      "The judge must have a confirmed different model vendor from the parent. Try the next eligible seat or skip Phase C and disclose why.",
    );
}

/**
 * Whether a role variant still matches its base's final definition apart from the model. Configuration is applied
 * after plugin transforms, so a user or project override of the base (its prompt or permissions) reaches the base but
 * not a variant copied earlier; such a worker runs as the configured base so none of its rules are lost.
 */
function sameProfile(variant: AgentInfo, base: AgentInfo) {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : isRecord(value)
        ? Object.fromEntries(
            Object.keys(value)
              .toSorted()
              .map((key) => [key, canonical(value[key])]),
          )
        : value;
  const profile = (agent: AgentInfo) => {
    const rest: Partial<AgentInfo> = { ...agent };
    for (const key of [
      "id",
      "name",
      "model",
      "description",
      "hidden",
      "mode",
    ] as const)
      Reflect.deleteProperty(rest, key);
    return JSON.stringify(canonical(rest));
  };
  return profile(variant) === profile(base);
}

export class Workers {
  private readonly remote = new Map<
    string,
    { readonly controller: AbortController; readonly listening: Promise<void> }
  >();

  private readonly ctx: Ctx;
  private readonly deps: WorkerDeps;

  constructor(ctx: Ctx, deps: WorkerDeps) {
    this.ctx = ctx;
    this.deps = deps;
  }

  registerTool() {
    return this.ctx.tool.transform((editor) => {
      editor.namespace({
        name: "pstack",
        description: "pstack runs, workers and role models.",
      });
      editor.add({
        name: "spawn",
        description: [
          "Spawns a pstack worker on its role's model. Writable local workers get an independent checkout by default. A remote worker needs a provisioned host, pushed ref and full SHA.",
          "Workers always run in the background: the call returns a sessionID at once, and the report arrives as a message when the worker goes idle. DO NOT sleep, poll, or duplicate its work.",
          "Spawn parallel workers with several calls in one message. Pass the returned sessionID to send a running or finished worker a follow-up.",
        ].join("\n"),
        input: SpawnInput,
        options: { namespace: "pstack", codemode: false },
        execute: (input, context) => this.spawn(input, context),
      });
    });
  }

  private async resolve(
    input: SpawnInput,
    parent: ModelRef | undefined,
    models = this.ctx.model.list(),
    rejected?: ReadonlySet<string>,
  ): Promise<Resolved> {
    const [roleFile, available] = await Promise.all([readRoleFile(), models]);
    try {
      const catalog = catalogFrom(available.data);
      const resolved = resolveRole({
        ...(input.role ? { role: input.role } : {}),
        ...(input.seat !== undefined ? { seat: input.seat } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(filled(input.model) ? { model: input.model } : {}),
        ...(rejected && rejected.size > 0 ? { rejected } : {}),
        roleFile,
        catalog,
        ...(parent ? { parent } : {}),
      });
      if (input.role === "arena cross-judge pool")
        assertDifferentVendor(catalog, resolved.ref, parent);
      const inheritedParent = resolved.source === "parent" ? parent : undefined;
      if (inheritedParent && !catalogHas(catalog, inheritedParent))
        throw new ResolveError(
          `The parent's model ${formatRef(inheritedParent)} is not available at the worker's location.`,
        );
      return resolved;
    } catch (error) {
      if (error instanceof ResolveError)
        throw new Error(
          `pstack_spawn could not pick a model: ${error.message}`,
          { cause: error },
        );
      throw error;
    }
  }

  private agentFor(
    input: SpawnInput,
    resolved: Resolved,
    rejected?: ReadonlySet<string>,
  ): { agent: string; model: ModelRef | undefined } {
    const { role } = input;
    if (
      input.model !== undefined ||
      (rejected && rejected.size > 0) ||
      !role ||
      !(VARIANT_BASES as readonly string[]).includes(input.agent)
    )
      return { agent: input.agent, model: resolved.ref };
    return {
      agent: variantID(
        input.agent,
        role,
        PANEL_ROLES.has(role)
          ? { seat: input.seat ?? 1 }
          : input.effort
            ? { effort: input.effort }
            : {},
      ),
      model: undefined,
    };
  }

  private async localVariant(
    input: SpawnInput,
    resolved: Resolved,
    signal: AbortSignal,
    rejected?: ReadonlySet<string>,
  ) {
    const choice = this.agentFor(input, resolved, rejected);
    const roleAgents = this.deps.roleAgents;
    if (choice.agent === input.agent) return choice;
    if (!roleAgents) return { agent: input.agent, model: resolved.ref };
    const matches = () => {
      const variant = roleAgents.get(choice.agent);
      return variant !== undefined && sameRef(variant.model, resolved.ref);
    };
    if (!matches()) await roleAgents.refresh();
    if (!matches())
      throw new Error(
        `The ${choice.agent} agent does not carry ${resolved.ref ? formatRef(resolved.ref) : "an inherited model"} at this location. Run /setup-pstack.`,
      );
    const [variant, base] = await Promise.all([
      this.ctx.agent.get({ agentID: choice.agent }, { signal }),
      this.ctx.agent.get({ agentID: input.agent }, { signal }),
    ]);
    if (!sameProfile(variant.data, base.data)) {
      resolved.notes.push(
        `${input.agent} is configured beyond the bundled profile, so the role's model is set on the session`,
      );
      return { agent: input.agent, model: resolved.ref };
    }
    return choice;
  }

  async spawn(input: SpawnInput, context: ToolContext) {
    const { signal } = context;
    signal.throwIfAborted();
    const caller = await this.ctx.session.get(
      { sessionID: context.sessionID },
      { signal },
    );
    if (filled(input.stuckAfter)) deadline(input.stuckAfter, Date.now());
    const scope = await workerBoundary(this.ctx, this.deps.store, caller);
    if (scope?.held === true)
      throw new Error("The worker is held; no workers can start or resume.");
    const run = await this.owningRun(caller, input);
    if (input.verifier === true) {
      if (scope || run.sessionID !== caller.id)
        throw new Error("Only the run owner assigns an independent verifier.");
      if (
        filled(input.sessionID) ||
        filled(input.directory) ||
        input.readOnly === true
      )
        throw new Error(
          "A completion verifier needs a fresh, tool-capable worktree.",
        );
      if (
        run.verify === undefined ||
        input.sha?.toLowerCase() !== run.verify.head
      )
        throw new Error(
          "A verifier needs the run's required full head as sha.",
        );
      if (run.verify.remote === true && !filled(input.host))
        throw new Error(
          "This run requires its verifier on a separate host. Pass host, ref and sha; there is no local fallback.",
        );
    }
    if (run.mirrored || workerScope(caller.metadata)?.depth !== undefined)
      await this.assertDepth(caller.id);
    const { owner, rejected } = await this.recordExclusions(run, input);
    assertPlacement(input);
    if (filled(input.sessionID))
      return this.continueWorker(input.sessionID, {
        input,
        context,
        caller,
        owner,
        rejected,
      });
    return this.startWorker(
      withSpawnDefaults(
        input.verifier === true && !filled(input.host)
          ? { ...input, worktree: true }
          : input,
      ),
      context,
      caller,
      owner,
      rejected,
    );
  }

  private async owningRun(caller: CallerSession, input: SpawnInput) {
    const run = await this.callerRun(caller);
    if (filled(input.run) && input.run !== run?.id)
      throw new Error(
        filled(input.sessionID)
          ? `Session ${input.sessionID} is not a worker of the current session.`
          : `Session ${caller.id} is not part of pstack run ${input.run}.`,
      );
    const fresh =
      !filled(input.run) &&
      !filled(input.sessionID) &&
      run?.sessionID === caller.id &&
      !OPEN_STATUSES.has(run.status);
    const owner = !run || fresh ? await this.deps.ensureRun(caller.id) : run;
    if (owner.status !== "active")
      throw new Error(
        `Run ${owner.id} is ${owner.status}; no workers can start or resume.`,
      );
    return owner;
  }

  private async callerRun(caller: CallerSession) {
    const run = await this.deps.store.runForSession(this.ctx, caller.id);
    const marker = workerScope(caller.metadata);
    if (!run && marker?.remote === true && filled(marker.runID))
      return this.deps.store.mirrorRun(
        marker.runID,
        marker.ownerID ?? marker.parentID,
      );
    return run;
  }

  private async recordExclusions(run: RunRecord, input: SpawnInput) {
    let owner = run;
    for (const excluded of input.exclude ?? [])
      owner =
        (await this.deps.store.recordRejectedModel(owner.id, excluded)) ??
        owner;
    const rejected = new Set([
      ...(owner.rejectedModels ?? []),
      ...(input.exclude ?? []),
    ]);
    return { owner, rejected };
  }

  private async continueWorker(
    sessionID: string,
    spawn: {
      readonly input: SpawnInput;
      readonly context: ToolContext;
      readonly caller: CallerSession;
      readonly owner: RunRecord;
      readonly rejected: ReadonlySet<string>;
    },
  ) {
    const { input, context, caller, owner, rejected } = spawn;
    const existing = await this.deps.store.getWorker(owner.id, sessionID);
    if (existing?.parentID !== caller.id)
      throw new Error(
        `Session ${sessionID} is not a worker of the current session.`,
      );
    if (!existing.linked)
      return this.followUpUnlinked(existing, input, owner, context, rejected);
    return this.resumeLinked(existing, input, owner, caller, context, rejected);
  }

  private async startWorker(
    input: SpawnInput,
    context: ToolContext,
    caller: CallerSession,
    owner: RunRecord,
    rejected: ReadonlySet<string>,
  ) {
    if (filled(input.host))
      return this.spawnOnHost(input, context, caller, owner, rejected);
    if (filled(input.directory) || input.worktree === true)
      return this.spawnPlaced(input, context, caller, owner, rejected);
    const resolved = await this.resolve(
      input,
      toRef(caller.model),
      undefined,
      rejected,
    );
    return this.spawnHere(input, context, caller, owner, resolved, rejected);
  }

  private async agentModelAt(
    directory: string | undefined,
    agent: string,
    signal: AbortSignal,
  ) {
    if (filled(directory))
      return toRef(
        (await this.deps.location(directory, agent, signal)).agent.model,
      );
    return toRef(
      (await this.ctx.agent.get({ agentID: agent }, { signal })).data.model,
    );
  }

  private async resumeLinked(
    existing: WorkerRecord,
    input: SpawnInput,
    owner: RunRecord,
    caller: CallerSession,
    context: ToolContext,
    rejected: ReadonlySet<string>,
  ) {
    if (isGone(existing))
      throw new Error(
        `Worker ${existing.id} is ${existing.state}. Start a fresh one.`,
      );
    await this.setState(existing, "running");
    try {
      const child = await this.ctx.session.get(
        { sessionID: existing.id },
        { signal: context.signal },
      );
      const legacy = usesLegacyRoleAgent(child.agent, existing);
      const agent = legacy ? existing.agent : (child.agent ?? existing.agent);
      let effective = toRef(child.model);
      if (!effective && rejected.size > 0)
        effective =
          (await this.agentModelAt(
            existing.directory,
            agent,
            context.signal,
          )) ??
          toRef(caller.model) ??
          recordedModel(existing);
      assertModelNotExcluded(effective, rejected);
      const model = await this.recordEffectiveModel(existing, effective);
      if (legacy || agent !== existing.agent)
        await this.assertSubagent(context, existing.agent);
      await this.assertActive(owner, caller.id, context.signal);
      // Switch before calling subagent so the native tool sees the same agent and retains the child's model.
      if (legacy)
        await this.ctx.session.switchAgent(
          { sessionID: existing.id, agent },
          { signal: context.signal },
        );
      const result = await callTool(context, "subagent", {
        agent,
        description: input.description,
        prompt: input.prompt,
        sessionID: existing.id,
      });
      return {
        content: contentText(result.content),
        metadata: {
          ...result.metadata,
          runID: owner.id,
          model: model ?? null,
        },
      };
    } catch (error) {
      return rethrowAfterCleanup(error, () =>
        this.setState(existing, existing.state),
      );
    }
  }

  private async spawnHere(
    input: SpawnInput,
    context: ToolContext,
    caller: CallerSession,
    run: RunRecord,
    resolved: Resolved,
    rejected?: ReadonlySet<string>,
  ) {
    const { agent, model: explicit } = await this.localVariant(
      input,
      resolved,
      context.signal,
      rejected,
    );
    const base = (
      await this.ctx.agent.get({ agentID: agent }, { signal: context.signal })
    ).data;
    if (base.mode === "primary")
      throw new Error(`${input.agent} cannot run as a subagent.`);
    const agentModel = toRef(base.model);
    const model = explicit ?? (agentModel ? undefined : toRef(caller.model));
    const effectiveModel = model ?? agentModel;
    assertModelNotExcluded(effectiveModel, rejected);
    const childID = newSessionID();
    const record: WorkerRecord = {
      ...pendingWorker(
        input,
        { id: childID, runID: run.id, parentID: caller.id },
        effectiveModel,
      ),
      notes: resolved.notes,
      placement: "here",
      linked: true,
    };
    await this.deps.store.putWorker(record);
    let result;
    try {
      await this.ctx.session.create(
        {
          id: childID,
          parentID: caller.id,
          title: input.description,
          agent,
          ...(model ? { model } : {}),
          metadata: workerMarker(run.id, caller.id, input.readOnly ?? false),
          permissions: workerPermissions(caller, input.readOnly ?? false),
        },
        { signal: context.signal },
      );
      await this.assertActive(run, caller.id, context.signal);
      await this.setState(record, "running");
      result = await callTool(context, "subagent", {
        agent,
        description: input.description,
        prompt: kickoff(input.prompt),
        sessionID: childID,
      });
    } catch (error) {
      return rethrowAfterCleanup(error, () =>
        this.abandon(record, "the native subagent could not start"),
      );
    }
    const effective = await this.readBack(childID, agentModel, resolved.notes);
    const round = await this.ctx.session.context({ sessionID: childID }).then(
      (messages) => finishedRound(messages),
      (error: unknown) => {
        resolved.notes.push(
          `Could not read ${childID}'s transcript after it started (${errorText(error)}). It is recorded as running; check it with pstack_history before relying on that.`,
        );
        return undefined;
      },
    );
    const diagnostic =
      round?.state === "failed"
        ? await this.recordRejection(
            filled(effective) ? { ...record, model: effective } : record,
            round.error,
          )
        : undefined;
    await this.deps.store.updateWorker(run.id, childID, (current) => ({
      ...current,
      ...(filled(effective) ? { model: effective } : {}),
      ...(current.state === "running" && round ? { state: round.state } : {}),
      ...(filled(diagnostic)
        ? { notes: [...(current.notes ?? []), diagnostic] }
        : {}),
    }));
    if (filled(diagnostic)) resolved.notes.push(diagnostic);
    return {
      metadata: { ...result.metadata, runID: run.id, model: effective ?? null },
      content: [
        contentText(result.content),
        this.summary(run, resolved, effective),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  private summary(
    run: RunRecord,
    resolved: Resolved,
    effective: string | undefined,
    placement?: string,
  ) {
    return [
      `pstack run: ${run.id}`,
      `Model: ${effective ?? "the agent's configured model, else the parent's"}${filled(resolved.value) ? ` (from ${resolved.source}: ${resolved.value})` : ""}`,
      ...(filled(placement) ? [`Placement: ${placement}`] : []),
      ...resolved.notes.map((note) => `Note: ${note}`),
    ].join("\n");
  }

  /**
   * The worker's model: the one set on its session, otherwise the one its agent carries (a role variant's). With
   * neither, the child inherits the parent's at run time. A model-resolve hook can still route a request elsewhere.
   */
  private async readBack(
    sessionID: string,
    agentModel: ModelRef | undefined,
    notes: string[],
  ) {
    let session;
    try {
      session = await getSessionIfFound(this.ctx, sessionID);
    } catch (error) {
      notes.push(
        `Could not read ${sessionID}'s session to confirm its model (${errorText(error)}).`,
      );
      return undefined;
    }
    const model = toRef(session?.model) ?? agentModel;
    return model ? formatRef(model) : undefined;
  }

  private async recordEffectiveModel(
    worker: WorkerRecord,
    model: ModelRef | undefined,
  ) {
    if (!model) return worker.model;
    const ref = formatRef(model);
    if (ref !== worker.model)
      await this.deps.store.updateWorker(
        worker.runID,
        worker.id,
        (current) => ({ ...current, model: ref }),
      );
    return ref;
  }

  private setState(
    worker: Pick<WorkerRecord, "runID" | "id">,
    state: WorkerState,
    reason?: string,
  ) {
    return this.deps.store.updateWorker(worker.runID, worker.id, (current) => ({
      ...current,
      state,
      ...(filled(reason) ? { reason } : {}),
    }));
  }

  private async depthOf(sessionID: string) {
    let depth = 0;
    let current = await this.ctx.session.get({ sessionID });
    while (filled(current.parentID) && depth < 64) {
      depth++;
      current = await this.ctx.session.get({ sessionID: current.parentID });
    }
    return depth + (workerScope(current.metadata)?.depth ?? 0);
  }

  /** OpenCode cannot see a session it does not link as a child, so this applies the same limit itself. */
  private async assertDepth(sessionID: string) {
    const depth = await this.depthOf(sessionID);
    if (depth >= this.deps.options.subagentDepth)
      throw new Error(
        `Subagent depth limit reached (${String(this.deps.options.subagentDepth)}). Raise experimental.subagent_depth and the pstack subagent_depth option together to allow nested workers.`,
      );
  }

  private assertSubagent(context: ToolContext, agent: string) {
    return this.ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      action: "subagent",
      resources: [agent],
      save: [agent],
    });
  }

  private async removeWorktree(
    projectID: string,
    place: { readonly directory: string; readonly created: boolean },
  ) {
    if (!place.created) return;
    await this.ctx.worktree.remove({
      projectID,
      directory: place.directory,
      force: false,
    });
  }

  private async discardCheckout(
    child: ChildIDs,
    projectID: string,
    place: { readonly directory: string; readonly created: boolean },
    reason: string,
  ) {
    if (!place.created) return;
    await this.removeWorktree(projectID, place);
    await this.setState(child, "removed", reason);
  }

  private async checkout(
    input: SpawnInput,
    caller: CallerSession,
    child: ChildIDs,
    signal: AbortSignal,
  ): Promise<Checkout> {
    const sanitized = await this.sanitizedOutput(input, caller, signal);
    if (sanitized) return sanitized;
    const parent = await git(
      caller.location.directory,
      ["rev-parse", "--show-toplevel"],
      signal,
    ).catch((error: unknown) => {
      if (!gitExitedNonZero(error)) throw error;
      return undefined;
    });
    if (!filled(parent))
      throw new Error(
        "A writable worker needs a Git checkout, or an explicitly prepared sanitized output directory for Arena or Eval.",
      );
    const parentRoot = await realpathOrResolveMissing(parent);
    const place = filled(input.directory)
      ? {
          directory: await this.preparedCheckout(
            input.directory,
            caller,
            parentRoot,
            signal,
          ),
          created: false,
          targetSha: undefined,
        }
      : await this.createdCheckout(input, caller, parentRoot, child, signal);
    try {
      return await this.verifiedCheckout(input, place, signal);
    } catch (error) {
      return rethrowAfterCleanup(error, () =>
        this.discardCheckout(
          child,
          caller.projectID,
          place,
          "its checkout could not be verified",
        ),
      );
    }
  }

  private async sanitizedOutput(
    input: SpawnInput,
    caller: { readonly location: { readonly directory: string } },
    signal: AbortSignal,
  ): Promise<Checkout | undefined> {
    const sanitizedAllowed =
      input.role === "arena runners" ||
      input.role === "interrogate reviewers" ||
      input.model !== undefined;
    if (
      !filled(input.directory) ||
      !sanitizedAllowed ||
      filled(input.ref) ||
      filled(input.sha)
    )
      return undefined;
    const directory = await realpath(
      path.resolve(caller.location.directory, input.directory),
    );
    const insideGit = await git(
      directory,
      ["rev-parse", "--show-toplevel"],
      signal,
    ).then(
      () => true,
      (error: unknown) => {
        if (!gitExitedNonZero(error)) throw error;
        return false;
      },
    );
    if (insideGit) return undefined;
    const temporaryRoots = await Promise.all(
      [tmpdir(), "/tmp"].map(realpathOrResolveMissing),
    );
    if (
      !temporaryRoots.some((root) => isInside(root, directory)) ||
      directory === caller.location.directory ||
      !(await stat(directory)).isDirectory()
    )
      throw new Error(
        "Choose a separate sanitized output directory under the system temporary directory, outside any Git checkout.",
      );
    return { directory, created: false };
  }

  private async preparedCheckout(
    requested: string,
    caller: { readonly location: { readonly directory: string } },
    parentRoot: string,
    signal: AbortSignal,
  ) {
    const directory = await realpathOrResolveMissing(
      await git(
        path.resolve(caller.location.directory, requested),
        ["rev-parse", "--show-toplevel"],
        signal,
      ),
    );
    if (directory === parentRoot)
      throw new Error(
        "The prepared directory is the caller's own checkout. Choose an independent worktree.",
      );
    const commonDir = (cwd: string) =>
      git(
        cwd,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        signal,
      );
    const [common, parentCommon] = await Promise.all([
      commonDir(directory),
      commonDir(caller.location.directory),
    ]);
    if (
      (await realpathOrResolveMissing(common)) !==
      (await realpathOrResolveMissing(parentCommon))
    )
      throw new Error(`${directory} is not a checkout of this repository.`);
    return directory;
  }

  private async createdCheckout(
    input: SpawnInput,
    caller: CallerSession,
    parentRoot: string,
    child: ChildIDs,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const targetSha = filled(input.ref)
      ? await commitOf(parentRoot, input.ref, signal)
      : undefined;
    await this.deps.store.putWorker({
      ...pendingWorker(input, { ...child, parentID: caller.id }),
      placement: "worktree",
      linked: true,
      projectID: caller.projectID,
      ...withText("ref", input.ref),
      createdWorktree: true,
    });
    try {
      // Keep waiting for the OpenCode reply so checkout can remove the worktree on cancellation.
      const created = await this.ctx.worktree.create({
        projectID: caller.projectID,
        from: parentRoot,
        ...withText("branch", targetSha),
        name: worktreeName(input.name, child.id),
      });
      const directory = await realpathOrResolveMissing(created.directory);
      await this.deps.store.updateWorker(child.runID, child.id, (current) => ({
        ...current,
        directory,
      }));
      return { directory, created: true, targetSha };
    } catch (error) {
      return rethrowAfterCleanup(error, () =>
        this.discardSpawn(child, "its checkout could not be created"),
      );
    }
  }

  private async discardSpawn(child: ChildIDs, reason: string) {
    const record = await this.deps.store.getWorker(child.runID, child.id);
    if (!record) return;
    const owner = await this.deps.store.getRun(child.runID);
    if (!owner) return;
    await this.removeInterruptedSpawn(owner, record, reason);
  }

  private async verifiedCheckout(
    input: SpawnInput,
    place: {
      readonly directory: string;
      readonly created: boolean;
      readonly targetSha: string | undefined;
    },
    signal: AbortSignal,
  ): Promise<Checkout> {
    const { directory, created, targetSha } = place;
    if (filled(input.ref)) {
      const sha = targetSha ?? (await commitOf(directory, input.ref, signal));
      const head = await git(directory, ["rev-parse", "HEAD"], signal);
      if (head !== sha) {
        if (!created)
          throw new Error(
            `${directory} is at ${head}, not ${input.ref} (${sha}).`,
          );
        await git(directory, ["checkout", "--quiet", "--detach", sha], signal);
      }
    }
    const sha = await git(directory, ["rev-parse", "HEAD"], signal);
    if (filled(input.sha) && input.sha !== sha)
      throw new Error(`${directory} is at ${sha}, expected ${input.sha}.`);
    let branch = await git(directory, ["branch", "--show-current"], signal);
    if (created && !branch && input.readOnly !== true) {
      branch = `pstack/${newSessionID().slice(4)}`;
      await git(directory, ["switch", "--quiet", "-c", branch], signal);
    }
    return { directory, sha, branch, created };
  }

  /**
   * Moves a linked child and confirms its location. OpenCode admits a move and applies it at the child's next step, so
   * the location is read back until it matches or the time runs out (false). A move OpenCode refuses outright throws:
   * its destination is unusable, so a session created there would fail the same way.
   */
  private async moveAndConfirm(
    sessionID: string,
    directory: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    await this.ctx.session.move({ sessionID, directory }, { signal });
    const deadline =
      Date.now() + (this.deps.moveTimeout ?? PLACEMENT_TIMEOUT_MS);
    for (;;) {
      const session = await this.ctx.session.get({ sessionID }, { signal });
      if (
        (await realpathOrResolveMissing(session.location.directory)) ===
        directory
      )
        return true;
      if (Date.now() >= deadline) return false;
      await delay(PLACEMENT_RETRY_MS, undefined, { signal });
    }
  }

  /** A new checkout starts with empty registries until OpenCode finishes activating its plugins. */
  private async placedModel(
    input: SpawnInput,
    directory: string,
    parent: ModelRef | undefined,
    signal: AbortSignal,
    rejected?: ReadonlySet<string>,
  ): Promise<WorkerModel> {
    const { agent: base, models } = await this.deps.location(
      directory,
      input.agent,
      signal,
    );
    const resolved = await this.resolve(
      input,
      parent,
      Promise.resolve(models),
      rejected,
    );
    let choice = this.agentFor(input, resolved, rejected);
    let agent = base;
    if (choice.agent !== input.agent) {
      const variant = (
        await this.deps.location(directory, choice.agent, signal)
      ).agent;
      if (sameProfile(variant, base)) agent = variant;
      else {
        resolved.notes.push(
          `${input.agent} is configured beyond the bundled profile at ${directory}, so the role's model is set on the session`,
        );
        choice = { agent: input.agent, model: resolved.ref };
      }
    }
    if (agent.mode === "primary")
      throw new Error(`${input.agent} cannot run as a subagent.`);
    if (
      choice.agent !== input.agent &&
      !sameRef(toRef(agent.model), resolved.ref)
    )
      throw new Error(
        `The ${choice.agent} agent at ${directory} does not carry ${resolved.ref ? formatRef(resolved.ref) : "an inherited model"}. Load the same role file there.`,
      );
    const inherited = choice.model ?? (agent.model ? undefined : parent);
    const model = inherited ?? toRef(agent.model);
    assertModelNotExcluded(model, rejected);
    if (model && !catalogHas(catalogFrom(models.data), model))
      throw new Error(
        `Model ${formatRef(model)} is not available at the worker's location: ${directory}.`,
      );
    return {
      resolved,
      agent: choice.agent,
      agentModel: toRef(agent.model),
      model: inherited,
    };
  }

  private async spawnPlaced(
    input: SpawnInput,
    context: ToolContext,
    caller: CallerSession,
    run: RunRecord,
    rejected?: ReadonlySet<string>,
  ) {
    await this.assertSubagent(context, input.agent);
    const { signal } = context;
    const child = { runID: run.id, id: newSessionID() };
    const place = await this.checkout(input, caller, child, signal);
    const { sha } = place;
    if (!filled(sha))
      await this.assertExternalDirectory(context, place.directory);
    const choice = await this.placedModel(
      input,
      place.directory,
      toRef(caller.model),
      signal,
      rejected,
    ).catch((error: unknown) =>
      rethrowAfterCleanup(error, () =>
        this.discardCheckout(
          child,
          caller.projectID,
          place,
          "no worker model could be confirmed at its checkout",
        ),
      ),
    );
    const permissions = workerPermissions(caller, input.readOnly ?? false);
    if (!filled(sha))
      return this.spawnIndependent(
        input,
        caller,
        run,
        choice,
        { child, place },
        permissions,
        signal,
      );
    return this.spawnLinked(input, context, caller, run, choice, {
      child,
      place: { ...place, sha },
      permissions,
    });
  }

  private assertExternalDirectory(context: ToolContext, directory: string) {
    return this.ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      action: "external_directory",
      resources: [`${directory}/*`],
      save: [`${directory}/*`],
    });
  }

  private async spawnLinked(
    input: SpawnInput,
    context: ToolContext,
    caller: CallerSession,
    run: RunRecord,
    choice: WorkerModel,
    placement: {
      readonly child: ChildIDs;
      readonly place: Checkout & { readonly sha: string };
      readonly permissions: readonly PermissionRule[];
    },
  ) {
    const { child, place, permissions } = placement;
    const { signal } = context;
    const { resolved, model, agent, agentModel } = choice;
    // Pending until the brief: the move runs a control-only round of its own, which is not the worker's work.
    await this.deps.store.putWorker({
      ...pendingWorker(
        input,
        { ...child, parentID: caller.id },
        model ?? agentModel,
      ),
      notes: resolved.notes,
      placement: input.worktree === true ? "worktree" : "directory",
      linked: true,
      directory: place.directory,
      projectID: caller.projectID,
      ...withText("branch", place.branch),
      ...withText("ref", input.ref),
      sha: place.sha,
      ...(input.verifier === true && run.verify
        ? { verification: run.verify }
        : {}),
      createdWorktree: place.created,
    });
    let placed: boolean;
    try {
      signal.throwIfAborted();
      await this.ctx.session.create(
        {
          id: child.id,
          parentID: caller.id,
          title: input.description,
          agent,
          ...(model ? { model } : {}),
          metadata: workerMarker(
            run.id,
            caller.id,
            input.readOnly ?? false,
            place.directory,
            input.verifier === true ? run.verify : undefined,
          ),
          permissions,
        },
        { signal },
      );
      placed = await this.moveAndConfirm(child.id, place.directory, signal);
    } catch (error) {
      return rethrowAfterCleanup(
        new Error(
          `OpenCode could not place the worker in ${place.directory}: ${errorText(error)}. Nothing was started.`,
          { cause: error },
        ),
        () =>
          this.abandon(
            child,
            signal.aborted
              ? "the caller cancelled placement"
              : "OpenCode refused the placement",
          ),
        () => this.removeWorktree(caller.projectID, place),
      );
    }
    if (!placed) {
      // The move was admitted but not applied in time. The child is removed before it ever runs a brief, so a late move
      // cannot start a second copy, and the work goes to a session created at the target instead.
      try {
        await this.abandon(
          child,
          "its move into the checkout was not confirmed in time",
        );
        // A fresh ID: the abandoned session's ID is spent.
        return await this.spawnIndependent(
          input,
          caller,
          run,
          choice,
          { child: { runID: run.id, id: newSessionID() }, place },
          permissions,
          signal,
        );
      } catch (error) {
        return rethrowAfterCleanup(error, () =>
          this.removeWorktree(caller.projectID, place),
        );
      }
    }
    await this.setState(child, "running");
    let result;
    try {
      await this.assertActive(run, caller.id, signal);
      result = await callTool(context, "subagent", {
        agent,
        description: input.description,
        prompt: kickoff(input.prompt),
        sessionID: child.id,
      });
    } catch (error) {
      return rethrowAfterCleanup(
        error,
        () => this.abandon(child, "the native subagent tool refused the brief"),
        () => this.removeWorktree(caller.projectID, place),
      );
    }
    const effective = await this.confirmModel(
      run,
      child.id,
      agentModel,
      resolved.notes,
    );
    return {
      metadata: {
        ...result.metadata,
        runID: run.id,
        directory: place.directory,
        branch: place.branch,
        sha: place.sha,
        model: effective ?? null,
      },
      content: [
        contentText(result.content),
        this.summary(
          run,
          resolved,
          effective,
          `${place.directory} at ${place.sha}${place.created ? " (new native worktree)" : ""}`,
        ),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  private async abandon(
    worker: Pick<WorkerRecord, "runID" | "id">,
    reason: string,
  ) {
    await this.ctx.session
      .remove({ sessionID: worker.id })
      .catch(ignoreSessionNotFound);
    await this.setState(worker, "removed", reason);
  }

  private async confirmModel(
    run: RunRecord,
    sessionID: string,
    agentModel: ModelRef | undefined,
    notes: string[],
  ) {
    const effective = await this.readBack(sessionID, agentModel, notes);
    if (filled(effective))
      await this.deps.store.updateWorker(run.id, sessionID, (worker) => ({
        ...worker,
        model: effective,
      }));
    return effective;
  }

  private async spawnIndependent(
    input: SpawnInput,
    caller: CallerSession,
    run: RunRecord,
    { resolved, model, agent, agentModel }: WorkerModel,
    { child, place }: { readonly child: ChildIDs; readonly place: Checkout },
    permissions: readonly PermissionRule[],
    signal: AbortSignal,
  ) {
    await this.assertDepth(caller.id);
    signal.throwIfAborted();
    const reason = filled(place.sha)
      ? "its linked move could not be confirmed"
      : "it has a separate temporary output directory";
    const sessionID = child.id;
    await this.deps.store.putWorker({
      ...pendingWorker(
        input,
        { ...child, parentID: caller.id },
        model ?? agentModel,
      ),
      notes: [...resolved.notes, reason],
      placement: "independent",
      linked: false,
      directory: place.directory,
      projectID: caller.projectID,
      ...withText("branch", place.branch),
      ...withText("ref", input.ref),
      ...withText("sha", place.sha),
      ...(input.verifier === true && run.verify
        ? { verification: run.verify }
        : {}),
      createdWorktree: place.created,
    });
    try {
      const nextDepth = (await this.depthOf(caller.id)) + 1;
      const session = await this.ctx.session.create(
        {
          id: sessionID,
          title: input.description,
          agent,
          ...(model ? { model } : {}),
          location: { directory: place.directory },
          metadata: {
            pstack: {
              ...workerMarker(
                run.id,
                caller.id,
                input.readOnly ?? false,
                place.directory,
                input.verifier === true ? run.verify : undefined,
              ).pstack,
              ownerID: run.sessionID,
              depth: nextDepth,
              remote: false,
            },
          },
          permissions,
        },
        { signal },
      );
      if (
        (await realpathOrResolveMissing(session.location.directory)) !==
        place.directory
      )
        throw new Error(
          `OpenCode placed it at ${session.location.directory}, not ${place.directory}`,
        );
      // Running before the prompt, so the relay sees every event of its round.
      await this.setState(child, "running");
      await this.assertActive(run, caller.id, signal);
      await this.ctx.session.prompt(
        { sessionID, text: kickoff(input.prompt) },
        { signal },
      );
    } catch (error) {
      return rethrowAfterCleanup(
        new Error(
          `The worker could not start at ${place.directory}: ${errorText(error)}. Nothing was started.`,
          { cause: error },
        ),
        () => this.abandon(child, "the independent session could not start"),
      );
    }
    const effective = await this.confirmModel(
      run,
      sessionID,
      agentModel,
      resolved.notes,
    );
    return {
      metadata: {
        sessionID,
        status: "running",
        runID: run.id,
        directory: place.directory,
        model: effective ?? null,
        independent: true,
        ...withText("sha", place.sha),
        ...withText("branch", place.branch),
      },
      content: [
        `The worker is running in an independent session (sessionID: ${sessionID}) at ${place.directory}, because ${reason}.`,
        `You will receive a <pstack-worker-result> message when it goes idle. DO NOT sleep, poll, or duplicate its work.`,
        "To send it a follow-up, call pstack_spawn again with this sessionID.",
        this.summary(
          run,
          resolved,
          effective,
          filled(place.sha)
            ? `${place.directory} at ${place.sha}`
            : place.directory,
        ),
      ].join("\n"),
    };
  }

  private async followUpUnlinked(
    worker: WorkerRecord,
    input: SpawnInput,
    run: RunRecord,
    context: ToolContext,
    rejected: ReadonlySet<string>,
  ) {
    if (isGone(worker))
      throw new Error(
        `Worker ${worker.id} is ${worker.state}. Start a fresh one.`,
      );
    await this.assertSubagent(context, worker.agent);
    // Running before the prompt, so the relay sees every event of the round. The follow-up prompts below finish once
    // started: a cancelled request could still be admitted, while the catch would restore the earlier state.
    await this.setState(worker, "running");
    try {
      if (worker.host)
        await this.followUpRemote(worker, input, run, context, rejected);
      else await this.followUpLocal(worker, input, run, context, rejected);
    } catch (error) {
      return rethrowAfterCleanup(error, () =>
        this.setState(worker, worker.state),
      );
    }
    return {
      metadata: {
        sessionID: worker.id,
        status: "running",
        runID: worker.runID,
      },
      content: `Sent the follow-up to ${worker.id}. You will receive a <pstack-worker-result> message when it goes idle. DO NOT sleep or poll.`,
    };
  }

  private async followUpRemote(
    worker: WorkerRecord,
    input: SpawnInput,
    run: RunRecord,
    context: ToolContext,
    rejected: ReadonlySet<string>,
  ) {
    const client = this.remoteClient(worker);
    const session = await client.session.get(
      { sessionID: worker.id },
      { signal: context.signal },
    );
    let effective = toRef(session.model);
    if (!effective && rejected.size > 0) {
      const id = usesLegacyRoleAgent(session.agent, worker)
        ? worker.agent
        : (session.agent ?? worker.agent);
      const agent = await client.agent.get(
        { agentID: id, ...this.remoteLocation(worker) },
        { signal: context.signal },
      );
      effective = toRef(agent.data.model) ?? recordedModel(worker);
    }
    assertModelNotExcluded(effective, rejected);
    await this.recordEffectiveModel(worker, effective);
    await this.watchRemote(worker, context.signal);
    await this.assertActive(run, context.sessionID, context.signal);
    const resumed = rpcFailures(
      await client
        .rpc(PstackRpc)
        .controlWorker(
          { sessionID: worker.id, runID: worker.runID, action: "resume" },
          this.remoteLocation(worker),
        ),
    );
    await this.assertActiveOrRestoreHold(worker, run, context);
    if (resumed.length > 0)
      throw new Error(
        `Could not resume descendants of ${worker.id}: ${resumed.join("; ")}`,
      );
    if (usesLegacyRoleAgent(session.agent, worker))
      await client.session.switchAgent(
        { sessionID: worker.id, agent: worker.agent },
        { signal: context.signal },
      );
    await client.session.prompt({
      sessionID: worker.id,
      text: input.prompt,
    });
  }

  private async assertActiveOrRestoreHold(
    worker: WorkerRecord,
    run: RunRecord,
    context: ToolContext,
  ) {
    try {
      await this.assertActive(run, context.sessionID, context.signal);
    } catch (error) {
      try {
        const failures = await this.haltWorker(worker, "");
        if (failures.length > 0)
          throw new Error(failures.join("; "), { cause: error });
      } catch (holdError) {
        throw appendCleanupError(error, holdError);
      }
      throw error;
    }
  }

  private async followUpLocal(
    worker: WorkerRecord,
    input: SpawnInput,
    run: RunRecord,
    context: ToolContext,
    rejected: ReadonlySet<string>,
  ) {
    const session = await this.ctx.session.get(
      { sessionID: worker.id },
      { signal: context.signal },
    );
    let effective = toRef(session.model);
    if (!effective && rejected.size > 0)
      effective =
        (await this.agentModelAt(
          worker.directory,
          session.agent ?? worker.agent,
          context.signal,
        )) ?? recordedModel(worker);
    assertModelNotExcluded(effective, rejected);
    await this.recordEffectiveModel(worker, effective);
    await this.assertActive(run, context.sessionID, context.signal);
    await this.ctx.session.prompt({
      sessionID: worker.id,
      text: input.prompt,
    });
  }

  private client(host: HostOption) {
    return OpenCode.make({
      baseUrl: host.url,
      ...(host.headers ? { headers: host.headers } : {}),
    });
  }

  private selectHost(input: SpawnInput) {
    const { hosts } = this.deps.options;
    const host =
      input.host === "auto"
        ? hosts[0]
        : hosts.find((entry) => entry.name === input.host);
    if (!host)
      throw new Error(
        hosts.length === 0
          ? "BLOCKED: No remote OpenCode host is configured for this required placement."
          : `BLOCKED: No host named ${String(input.host)}. Configured: ${hosts.map((entry) => entry.name).join(", ")}.`,
      );
    return host;
  }

  private async spawnOnHost(
    input: SpawnInput,
    context: ToolContext,
    caller: CallerSession,
    run: RunRecord,
    rejected?: ReadonlySet<string>,
  ) {
    const { signal } = context;
    const host = this.selectHost(input);
    await this.assertSubagent(context, input.agent);
    await this.assertDepth(caller.id);
    if (!filled(input.ref) || !filled(input.sha) || !FULL_SHA.test(input.sha))
      throw new Error(
        "BLOCKED: A remote worker needs a pushed ref and the full expected commit SHA.",
      );
    const ref = await validRemoteRef(
      caller.location.directory,
      input.ref,
      signal,
    );
    const repository = await pushRepository(
      caller.location.directory,
      ref,
      signal,
    );
    const client = this.client(host);
    const sessionID = newSessionID();
    let releaseFetchedRef: (() => Promise<void>) | undefined;
    try {
      const at = { location: { directory: host.directory } };
      const [info, location] = await Promise.all([
        client.server.info({ signal }),
        client.location.get(at, { signal }),
      ]);
      if (info.version !== this.ctx.app.version)
        throw new Error("the host must run the same OpenCode version");
      const cleanup = await this.fetchRemoteRef(
        client,
        location.directory,
        repository,
        ref,
        input.sha,
        signal,
      );
      releaseFetchedRef = cleanup;
      signal.throwIfAborted();
      await this.deps.store.putWorker({
        ...pendingWorker(input, {
          id: sessionID,
          runID: run.id,
          parentID: caller.id,
        }),
        placement: "host",
        linked: false,
        host: { name: host.name, url: host.url },
        projectID: location.project.id,
        ref,
        sha: input.sha,
        ...(input.verifier === true && run.verify
          ? { verification: run.verify }
          : {}),
        createdWorktree: true,
      });
      const { directory } = await client.worktree.create({
        projectID: location.project.id,
        from: location.directory,
        branch: input.sha,
        name: worktreeName(input.name, sessionID),
      });
      releaseFetchedRef = undefined;
      await this.deps.store.updateWorker(run.id, sessionID, (current) => ({
        ...current,
        directory,
      }));
      await cleanup();
      await client.session.create(
        {
          id: sessionID,
          title: input.description,
          location: { directory },
          permissions: workerPermissions(caller, input.readOnly ?? false),
          metadata: {
            pstack: {
              ...workerMarker(
                run.id,
                caller.id,
                input.readOnly ?? false,
                directory,
                input.verifier === true ? run.verify : undefined,
              ).pstack,
              ownerID: run.sessionID,
              depth: (await this.depthOf(caller.id)) + 1,
              remote: true,
            },
          },
        },
        { signal },
      );
      // A read-only shell message activates the target location, without admitting an agent prompt.
      const head = await this.remoteShell(
        client,
        sessionID,
        "git rev-parse --verify HEAD",
        signal,
      );
      if (head !== input.sha)
        throw new Error(`the worker's HEAD is ${head}, expected ${input.sha}`);
      const workerRules = await this.hostIdentity(client, directory, signal);
      const { resolved, model } = await this.hostWorkerModel(
        client,
        directory,
        { input, caller, rejected },
        signal,
      );
      await client.session.switchAgent(
        { sessionID, agent: input.agent },
        { signal },
      );
      await client.session.switchModel({ sessionID, model }, { signal });
      // Running and watched before the prompt, so no event of the brief's round goes unseen.
      const branch = await this.remoteBranch(
        client,
        sessionID,
        input.readOnly === true,
        signal,
      );
      const session = await client.session.get({ sessionID }, { signal });
      if (
        session.location.directory !== directory ||
        !session.model ||
        formatRef(session.model) !== formatRef(model)
      )
        throw new Error(
          "the host did not retain the worker's verified location and model",
        );
      if (input.verifier === true) {
        const assigned = workerScope(session.metadata);
        if (
          assigned?.verifierHead !== head ||
          assigned.verifierCheck !== run.verify?.check
        )
          throw new Error(
            "the host did not retain the verifier's assigned head and check",
          );
      }
      const effective = formatRef(session.model);
      const worker = await this.deps.store.updateWorker(
        run.id,
        sessionID,
        (entry) => ({
          ...entry,
          state: "running",
          ...(branch ? { branch } : {}),
          model: effective,
          notes: resolved.notes,
        }),
      );
      if (worker) await this.watchRemote(worker, signal);
      await this.assertActive(run, caller.id, signal);
      const brief = input.prompt.replaceAll(
        path.dirname(WORKER_RULES_PATH),
        path.dirname(workerRules),
      );
      await client.session.prompt(
        { sessionID, text: kickoff(brief, workerRules) },
        { signal },
      );
      return {
        metadata: {
          sessionID,
          status: "running",
          runID: run.id,
          host: host.name,
          hostVersion: info.version,
          directory,
          branch,
          sha: head,
          model: effective,
        },
        content: [
          `The worker is running on host ${host.name} (OpenCode ${info.version}) in ${directory} at ${head}, sessionID ${sessionID}.`,
          "You will receive a <pstack-worker-result> message when it goes idle. DO NOT sleep, poll, or duplicate its work.",
          this.summary(
            run,
            resolved,
            effective,
            `host ${host.name}: ${directory}`,
          ),
        ].join("\n"),
      };
    } catch (error) {
      return this.discardHostSpawn(
        { client, host, run, sessionID, releaseFetchedRef },
        error,
      );
    }
  }

  private async hostWorkerModel(
    client: HostClient,
    directory: string,
    request: {
      readonly input: SpawnInput;
      readonly caller: CallerSession;
      readonly rejected: ReadonlySet<string> | undefined;
    },
    signal: AbortSignal,
  ) {
    const { input, caller, rejected } = request;
    const models = this.hostModels(client, directory, signal);
    const [agent, resolved, available] = await Promise.all([
      client.agent.get(
        { agentID: input.agent, location: { directory } },
        { signal },
      ),
      this.resolve(input, toRef(caller.model), models, rejected),
      models,
    ]);
    if (agent.data.mode === "primary")
      throw new Error(`${input.agent} cannot run as a subagent`);
    const model =
      resolved.ref ?? toRef(agent.data.model) ?? toRef(caller.model);
    assertModelNotExcluded(model, rejected);
    if (!model || !catalogHas(catalogFrom(available.data), model))
      throw new Error(
        "no confirmed worker model and variant at the host location",
      );
    return { resolved, model };
  }

  private async remoteBranch(
    client: HostClient,
    sessionID: string,
    readOnly: boolean,
    signal: AbortSignal,
  ) {
    let branch = await this.remoteShell(
      client,
      sessionID,
      "git branch --show-current",
      signal,
    );
    if (!branch && !readOnly) {
      branch = `pstack/${sessionID.slice(4)}`;
      await this.remoteShell(
        client,
        sessionID,
        `git switch --quiet -c ${quote(branch)}`,
        signal,
      );
    }
    return branch;
  }

  private async discardHostSpawn(
    start: {
      readonly client: HostClient;
      readonly host: HostOption;
      readonly run: RunRecord;
      readonly sessionID: string;
      readonly releaseFetchedRef: (() => Promise<void>) | undefined;
    },
    error: unknown,
  ): Promise<never> {
    const { client, host, run, sessionID, releaseFetchedRef } = start;
    let failure = error;
    const keep = (cleanupError: unknown) => {
      failure = appendCleanupError(failure, cleanupError);
    };
    await releaseFetchedRef?.().catch(keep);
    this.remote.get(sessionID)?.controller.abort();
    await client.session
      .remove({ sessionID })
      .catch(ignoreSessionNotFound)
      .catch(keep);
    let checkoutGone = true;
    const record = await this.deps.store.getWorker(run.id, sessionID);
    if (record?.createdWorktree === true && filled(record.projectID))
      try {
        await reclaimWorktree(client.worktree, record.projectID, record);
      } catch (cleanupError) {
        checkoutGone = false;
        keep(cleanupError);
      }
    if (checkoutGone)
      try {
        await this.setState(
          { runID: run.id, id: sessionID },
          "removed",
          "the host could not start it",
        );
      } catch (stateError) {
        keep(stateError);
      }
    throw new Error(
      `BLOCKED: Host ${host.name} could not start the worker: ${errorText(failure)}`,
      { cause: error },
    );
  }

  private async assertActive(
    run: RunRecord,
    sessionID: string,
    signal: AbortSignal,
  ) {
    const current = await this.deps.store.getRun(run.id);
    if (current?.status !== "active")
      throw new Error(`Run ${run.id} is no longer active.`);
    const caller = await this.ctx.session.get({ sessionID });
    if (
      (await workerBoundary(this.ctx, this.deps.store, caller))?.held === true
    )
      throw new Error("The spawning worker is held.");
    signal.throwIfAborted();
  }

  private async activateHostLocation(
    client: ReturnType<typeof OpenCode.make>,
    sessionID: string,
    signal: AbortSignal,
  ) {
    await this.remoteShell(
      client,
      sessionID,
      "git rev-parse --git-dir >/dev/null",
      signal,
    );
  }

  private async hostIdentity(
    client: ReturnType<typeof OpenCode.make>,
    directory: string,
    signal: AbortSignal,
  ) {
    const at = { location: { directory }, signal };
    const value = await client.rpc(PstackRpc).identity({}, at);
    if (
      !isRecord(value) ||
      value["version"] !== release.version ||
      value["upstream"] !== release.upstream ||
      value["workerProtocol"] !== release.workerProtocol ||
      typeof value["workerRules"] !== "string"
    )
      throw new Error(
        "the host location must load the same pstack version, upstream revision and worker protocol",
      );
    return value["workerRules"];
  }

  /** A fresh location can have an empty catalog until its providers finish loading. */
  private async hostModels(
    client: ReturnType<typeof OpenCode.make>,
    directory: string,
    signal: AbortSignal,
  ) {
    const started = Date.now();
    for (;;) {
      const models = await client.model.list(
        { location: { directory } },
        { signal },
      );
      if (models.data.length > 0 || Date.now() - started > 15_000)
        return models;
      await delay(250, undefined, { signal });
    }
  }

  private async fetchRemoteRef(
    client: ReturnType<typeof OpenCode.make>,
    directory: string,
    repository: string,
    ref: string,
    sha: string,
    signal: AbortSignal,
  ) {
    const sessionID = newSessionID();
    const privateRef = `refs/pstack/placements/${sessionID}`;
    signal.throwIfAborted();
    await client.session.create({
      id: sessionID,
      title: "pstack placement check",
      location: { directory },
    });
    let fetchStarted = false;
    const cleanup = async () => {
      const failures: string[] = [];
      if (fetchStarted) {
        try {
          await this.remoteShell(
            client,
            sessionID,
            `git update-ref -d ${quote(privateRef)}`,
            new AbortController().signal,
          );
        } catch (error) {
          failures.push(`delete ${privateRef}: ${errorText(error)}`);
        }
      }
      try {
        await client.session.remove({ sessionID });
      } catch (error) {
        failures.push(
          `remove verification session ${sessionID}: ${errorText(error)}`,
        );
      }
      if (failures.length > 0)
        throw new Error(`cleanup failed: ${failures.join("; ")}`);
    };
    try {
      const expected = repositoryKey(repository);
      await this.activateHostLocation(client, sessionID, signal);
      await this.hostIdentity(client, directory, signal);
      // The verification session only needs fetch endpoints; strip URL user info before recording its output.
      const listFetchRemotes = String.raw`git remote -v | sed -nE '/ \(fetch\)$/ { s#(://)[^/@[:space:]]*@#\1#; p; }'`;
      const remotes = await this.remoteShell(
        client,
        sessionID,
        listFetchRemotes,
        signal,
      );
      const remote = remotes
        .split("\n")
        .map((line) => /^([^\t]+)\t(.+) \(fetch\)$/.exec(line))
        .find((entry) => {
          const pathPart = entry?.[2];
          return filled(pathPart) && repositoryKey(pathPart) === expected;
        })?.[1];
      if (!filled(remote))
        throw new Error(
          "the host checkout has no fetch remote matching the caller's push repository",
        );
      fetchStarted = true;
      const fetched = await this.remoteShell(
        client,
        sessionID,
        [
          "set -e",
          `GIT_TERMINAL_PROMPT=0 git fetch --quiet --no-tags --no-write-fetch-head --refmap= -- ${quote(remote)} ${quote(`${ref}:${privateRef}`)}`,
          `git rev-parse --verify ${quote(`${privateRef}^{commit}`)}`,
        ].join("\n"),
        signal,
      );
      if (fetched !== sha)
        throw new Error(`${ref} is at ${fetched}, expected ${sha}`);
      return cleanup;
    } catch (error) {
      try {
        await cleanup();
      } catch (cleanupError) {
        throw appendCleanupError(error, cleanupError);
      }
      throw error;
    }
  }

  private async remoteShell(
    client: ReturnType<typeof OpenCode.make>,
    sessionID: string,
    command: string,
    signal: AbortSignal,
  ) {
    const id = messageID(
      Date.now(),
      `${sessionID}:${randomBytes(12).toString("hex")}`,
    );
    await client.session.shell({ sessionID, id, command }, { signal });
    const messages = await client.session.context({ sessionID }, { signal });
    const shell = messages.find(
      (message) => message.type === "shell" && message.id === id,
    );
    if (shell?.type !== "shell" || shell.exit !== 0 || !shell.output)
      throw new Error("remote Git verification failed");
    return shell.output.output.trim();
  }

  private remoteClient(worker: WorkerRecord) {
    const target = worker.host;
    const host =
      target &&
      this.deps.options.hosts.find(
        (entry) => entry.name === target.name && entry.url === target.url,
      );
    if (!host)
      throw new Error(
        `Host ${String(target?.name)} for worker ${worker.id} is no longer configured at its original URL.`,
      );
    return this.client(host);
  }

  private remoteLocation(worker: WorkerRecord) {
    if (!filled(worker.directory))
      throw new Error(`Remote worker ${worker.id} has no recorded location.`);
    return { location: { directory: worker.directory } };
  }

  async remoteContext(worker: WorkerRecord, request?: CancellableRequest) {
    const api = this.remoteClient(worker).session;
    const session = await api.get({ sessionID: worker.id }, request);
    const marker = workerScope(session.metadata);
    if (
      marker?.runID !== worker.runID ||
      session.location.directory !== worker.directory
    )
      throw new Error(
        `Remote session ${worker.id} no longer matches the recorded worker.`,
      );
    return api.context({ sessionID: worker.id }, request);
  }

  private async localTree(
    parentID: string,
    runID: string,
    created = 0,
    request?: CancellableRequest,
  ) {
    const records = await this.deps.store.listWorkers(runID);
    const selected = new Map<string, WorkerRecord>();
    const queue = [parentID];
    const seen = new Set(queue);
    const add = (worker: WorkerRecord) => {
      if (seen.has(worker.id)) return;
      seen.add(worker.id);
      selected.set(worker.id, worker);
      if (!worker.host) queue.push(worker.id);
    };
    for (let parent = queue.pop(); parent !== undefined; parent = queue.pop()) {
      for (const worker of records) {
        if (worker.parentID === parent && !isGone(worker)) add(worker);
      }
      let cursor: string | undefined;
      do {
        const page = await this.ctx.session.list(
          {
            parentID: parent,
            limit: 100,
            ...(filled(cursor) ? { cursor } : {}),
          },
          request,
        );
        for (const session of page.data) {
          if (session.parentID !== parent || session.time.created < created)
            continue;
          const scope = workerScope(session.metadata);
          if (filled(scope?.runID) && scope.runID !== runID) continue;
          add({
            id: session.id,
            runID,
            parentID: parent,
            agent: session.agent ?? "unknown",
            description: session.title ?? "native child",
            placement: "here",
            linked: true,
            directory: session.location.directory,
            state: isBusy(session.time) ? "running" : "idle",
            created: session.time.created,
            updated: session.time.updated,
          });
        }
        cursor = page.cursor.next ?? undefined;
      } while (filled(cursor));
    }
    return [...selected.values()];
  }

  private async assertHostedWorker(
    sessionID: string,
    runID: string,
    signal: AbortSignal,
  ) {
    const session = await this.ctx.session.get({ sessionID }, { signal });
    const marker = workerScope(session.metadata);
    if (
      marker?.remote !== true ||
      marker.runID !== runID ||
      session.location.directory !== this.ctx.location.directory
    )
      throw new Error(
        "The session is not a worker of this run at this host location.",
      );
  }

  async hostedTree(sessionID: string, runID: string, signal: AbortSignal) {
    await this.assertHostedWorker(sessionID, runID, signal);
    const children = await this.localTree(sessionID, runID, undefined, {
      signal,
    });
    const result = await this.refreshRemoteWorkers(children, runID, signal);
    return {
      workers: [...children, ...result.descendants],
      unreachable: result.unreachable,
    };
  }

  async controlHostedWorker(
    input: {
      sessionID: string;
      runID: string;
      action: "hold" | "resume";
      notice?: string;
    },
    signal: AbortSignal,
  ) {
    await this.assertHostedWorker(input.sessionID, input.runID, signal);
    if (input.action === "resume") {
      const prior = await this.deps.store.workerHold(input.sessionID);
      const children = await this.localTree(
        input.sessionID,
        input.runID,
        undefined,
        { signal },
      );
      signal.throwIfAborted();
      const results = await Promise.allSettled(
        children.map(async (child) => {
          if (!child.host) {
            await this.deps.store.putWorkerHold(child.id, false);
            return [];
          }
          const client = this.remoteClient(child);
          return rpcFailures(
            await client
              .rpc(PstackRpc)
              .controlWorker(
                { sessionID: child.id, runID: child.runID, action: "resume" },
                this.remoteLocation(child),
              ),
          );
        }),
      );
      const failures = results.flatMap((result, index) => {
        if (result.status !== "rejected") return result.value;
        const child = children[index];
        return child === undefined
          ? []
          : [`${child.id}: ${errorText(result.reason)}`];
      });
      if (failures.length === 0)
        await this.deps.store.putWorkerHold(input.sessionID, false);
      else if (prior?.held === true) {
        const remoteChildren = children.filter(
          (child) => child.host !== undefined,
        );
        const restored = await this.haltWorkers(remoteChildren, "");
        failures.push(...restored.map((failure) => `restore hold: ${failure}`));
      }
      return { failures };
    }
    signal.throwIfAborted();
    await this.deps.store.putWorkerHold(input.sessionID, true);
    const [root, children] = await Promise.allSettled([
      this.interruptLocal(input.sessionID, input.notice ?? ""),
      this.localTree(input.sessionID, input.runID).then((tree) =>
        this.haltWorkers(tree, input.notice ?? ""),
      ),
    ]);
    return {
      failures: [
        ...(root.status === "rejected"
          ? [`${input.sessionID}: ${errorText(root.reason)}`]
          : []),
        ...(children.status === "rejected"
          ? [`${input.sessionID} descendants: ${errorText(children.reason)}`]
          : children.value),
      ],
    };
  }

  private async verifiedHead(
    sessionID: string,
    runID: string,
    signal: AbortSignal,
  ) {
    await this.assertHostedWorker(sessionID, runID, signal);
    const session = await this.ctx.session.get({ sessionID }, { signal });
    const scope = workerScope(session.metadata);
    const assigned = scope?.verifierHead;
    if (!filled(assigned))
      throw new Error("This worker was not spawned as a verifier.");
    const head = (
      await git(
        session.location.directory,
        ["rev-parse", "--verify", "HEAD"],
        signal,
      )
    ).toLowerCase();
    return {
      head,
      assigned: assigned.toLowerCase(),
      check: scope?.verifierCheck,
    };
  }

  async checkVerifierCheckout(sessionID: string, input: unknown) {
    if (!isRecord(input) || typeof input["command"] !== "string")
      return undefined;
    const session = await this.ctx.session.get({ sessionID });
    const scope = workerScope(session.metadata);
    if (
      scope?.verifierHead === undefined ||
      scope.verifierCheck !== input["command"].trim()
    )
      return undefined;
    const head = scope.verifierHead;
    const directory = session.location.directory;
    const signal = AbortSignal.timeout(10_000);
    const cwd =
      typeof input["workdir"] === "string"
        ? await realpath(path.resolve(directory, input["workdir"]))
        : directory;
    const [root, actual, changes] = await Promise.all([
      git(cwd, ["rev-parse", "--show-toplevel"], signal),
      git(cwd, ["rev-parse", "--verify", "HEAD"], signal),
      git(cwd, ["status", "--porcelain", "--untracked-files=no"], signal),
    ]);
    if (root !== scope.directory || actual !== head || changes !== "")
      throw new Error(
        "The required verification check must run in its assigned checkout at the pinned head with clean tracked files.",
      );
    return head;
  }

  async recordHostedVerdict(input: RunInput, context: ToolContext) {
    const { sessionID, signal } = context;
    const session = await this.ctx.session.get({ sessionID }, { signal });
    const scope = workerScope(session.metadata);
    if (scope?.remote !== true || !filled(scope.runID)) return undefined;
    if ((await this.deps.store.workerHold(sessionID))?.held ?? scope.held)
      throw new Error("A held verifier cannot record a verdict.");
    const { runID } = scope;
    if (input.run !== undefined && input.run !== runID)
      throw new Error("This verifier belongs to another run.");
    if (input.verifier !== undefined && input.verifier !== sessionID)
      throw new Error(
        "A verifier records its own verdict. Omit verifier, or name this session.",
      );
    const { patch, result, evidence } = input;
    if (!filled(patch) || !result || !filled(evidence))
      throw new Error("verdict needs patch, result and evidence.");
    const { head, assigned, check } = await this.verifiedHead(
      sessionID,
      runID,
      signal,
    );
    if (head !== assigned)
      throw new Error(
        `The worktree is at ${head}, not the head this verifier was assigned.`,
      );
    if (filled(input.head) && input.head.trim().toLowerCase() !== head)
      throw new Error("A verifier must report the head of its own worktree.");
    const command = await executedCheck(
      this.ctx,
      sessionID,
      evidence,
      result,
      head,
      signal,
    );
    if (command === undefined) throw new Error(SHELL_CHECK_REQUIRED);
    if (command !== check) throw new Error(CHECK_MISMATCH);
    signal.throwIfAborted();
    const id = randomUUID();
    const receipt = {
      id,
      runID,
      sessionID,
      head,
      check: command,
      patch,
      result,
      evidence,
      created: Date.now(),
    };
    await this.deps.store.putReceipt(receipt);
    const target = scope.verifierTarget;
    const reviewID = await publishVerdictReview(
      this.ctx,
      context,
      target,
      { id, head, result },
      input.review,
    );
    if (reviewID !== undefined && target !== undefined)
      await this.deps.store.attachReceiptReview(receipt, reviewID, target);
    return {
      content: `Recorded ${result} for patch ${patch} at ${head} in run ${runID} on this host. The run's owner reads it from here.`,
    };
  }

  async hostedReceipt(sessionID: string, runID: string, signal: AbortSignal) {
    const { head, assigned, check } = await this.verifiedHead(
      sessionID,
      runID,
      signal,
    );
    const receipt = await this.deps.store.getReceipt(runID, sessionID);
    if (!receipt) return { receipt: null };
    const holds =
      head === assigned &&
      receipt.head === head &&
      receipt.check === check &&
      (await executedCheck(
        this.ctx,
        sessionID,
        receipt.evidence,
        receipt.result,
        head,
        signal,
      )) === receipt.check;
    const latest = await this.deps.store.getReceipt(runID, sessionID);
    if (!holds || latest?.id !== receipt.id)
      throw new Error(
        "its recorded receipt no longer holds at the pinned head",
      );
    return { receipt: latest };
  }

  async hostedVerdicts(run: RunRecord, signal: AbortSignal) {
    const verifiers = (await this.deps.store.listWorkers(run.id)).filter(
      (worker) =>
        worker.verifier === true &&
        worker.host !== undefined &&
        matchesVerification(run, worker) &&
        !isGone(worker),
    );
    const results = await Promise.allSettled(
      verifiers.map(async (worker): Promise<VerdictRecord | undefined> => {
        const reply = await this.remoteClient(worker)
          .rpc(PstackRpc)
          .verifierReceipt(
            { sessionID: worker.id, runID: run.id },
            {
              ...this.remoteLocation(worker),
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            },
          );
        const receipt = isRecord(reply) ? reply["receipt"] : undefined;
        if (receipt === null) {
          if (worker.state === "failed" || worker.state === "interrupted")
            return undefined;
          throw new Error("it holds no current receipt");
        }
        if (
          !isHostedReceipt(receipt) ||
          receipt.runID !== run.id ||
          receipt.sessionID !== worker.id ||
          receipt.head !== worker.sha?.toLowerCase()
        )
          throw new Error("its receipt does not match the verified placement");
        return {
          id: receipt.id,
          patch: receipt.patch,
          head: receipt.head,
          check: receipt.check,
          verifier: worker.id,
          result: receipt.result,
          evidence: receipt.evidence,
          ...(receipt.reviewID === undefined ||
          receipt.reviewTarget === undefined
            ? {}
            : {
                reviewID: receipt.reviewID,
                reviewTarget: receipt.reviewTarget,
              }),
          sessionID: worker.id,
          origin: "verifier",
          created: receipt.created,
        };
      }),
    );
    return {
      verdicts: results.flatMap((result) =>
        result.status === "fulfilled" && result.value !== undefined
          ? [result.value]
          : [],
      ),
      failures: results.flatMap((result, index) =>
        result.status === "rejected"
          ? [
              `${String(verifiers[index]?.id)} on ${String(verifiers[index]?.host?.name)}: ${errorText(result.reason)}`,
            ]
          : [],
      ),
    };
  }

  async refreshRemoteProgress(run: RunRecord, signal: AbortSignal) {
    return this.refreshRemoteWorkers(
      await this.deps.store.listWorkers(run.id),
      run.id,
      signal,
    );
  }

  private async refreshRemoteWorkers(
    workers: readonly WorkerRecord[],
    runID: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const request = { signal };
    const remote = workers.flatMap((worker) =>
      worker.host && !isGone(worker) ? [{ worker, host: worker.host }] : [],
    );
    const results = await Promise.allSettled(
      remote.map(async ({ worker, host }) => {
        const client = this.remoteClient(worker);
        const session = await client.session.get(
          { sessionID: worker.id },
          request,
        );
        if (
          workerScope(session.metadata)?.runID !== runID ||
          session.location.directory !== worker.directory
        )
          throw new Error("wrong remote session");
        const progress = reportedProgress(session.metadata);
        await this.deps.store.updateWorker(runID, worker.id, (current) => {
          if (Object.keys(progress).length === 0) return current;
          const next = { ...current, ...progress };
          return JSON.stringify(current) === JSON.stringify(next)
            ? current
            : next;
        });
        const tree = await client
          .rpc(PstackRpc)
          .workerTree(
            { sessionID: worker.id, runID },
            { ...this.remoteLocation(worker), ...request },
          );
        const records = isRecord(tree) ? tree["workers"] : undefined;
        const unreachable = isRecord(tree) ? tree["unreachable"] : undefined;
        if (
          !Array.isArray(records) ||
          !records.every(isWorkerRecord) ||
          records.some((record) => record.runID !== runID) ||
          !Array.isArray(unreachable) ||
          !unreachable.every((entry) => typeof entry === "string")
        )
          throw new Error(
            "The remote pstack host sent a malformed workerTree reply.",
          );
        return {
          descendants: records.map((child) => ({
            ...child,
            host: child.host ?? host,
          })),
          unreachable,
        };
      }),
    );
    signal.throwIfAborted();
    return {
      descendants: results.flatMap((result) =>
        result.status === "fulfilled" ? result.value.descendants : [],
      ),
      unreachable: results.flatMap((result, index) => {
        if (result.status !== "rejected") return result.value.unreachable;
        const entry = remote[index];
        return entry === undefined ? [] : [entry.worker.id];
      }),
    };
  }

  async halt(run: RunRecord, notice: string) {
    return this.haltWorkers(
      await this.localTree(run.sessionID, run.id, run.created),
      notice,
    );
  }

  async interruptRunning(run: RunRecord) {
    const targets = (
      await this.localTree(run.sessionID, run.id, run.created)
    ).filter((worker) =>
      run.status === "complete"
        ? Boolean(worker.host) || isInFlight(worker)
        : isInFlight(worker),
    );
    return workerControlFailures(targets, async (worker) => {
      if (!worker.host) {
        await this.ctx.session.interrupt({
          sessionID: worker.id,
          resume: false,
        });
        return [];
      }
      if (run.status === "complete") return this.haltWorker(worker, "");
      const client = this.remoteClient(worker);
      await client.session.interrupt({ sessionID: worker.id, resume: false });
      await cancelRunningJobs(client, worker.id);
      return [];
    });
  }

  private haltWorkers(workers: readonly WorkerRecord[], notice: string) {
    return workerControlFailures(workers, (worker) =>
      this.haltWorker(worker, notice),
    );
  }

  private async interruptLocal(sessionID: string, notice: string) {
    await this.ctx.session.interrupt({ sessionID, resume: false });
    if (notice)
      await this.ctx.session.synthetic({
        sessionID,
        text: notice,
        description: "pstack: stand down",
      });
  }

  private async haltWorker(
    worker: WorkerRecord,
    notice: string,
  ): Promise<readonly string[]> {
    if (!worker.host) {
      await this.interruptLocal(worker.id, notice);
      return [];
    }
    const client = this.remoteClient(worker);
    try {
      const failures = rpcFailures(
        await client.rpc(PstackRpc).controlWorker(
          {
            sessionID: worker.id,
            runID: worker.runID,
            action: "hold",
            notice,
          },
          this.remoteLocation(worker),
        ),
      );
      await cancelRunningJobs(client, worker.id);
      return failures;
    } catch (error) {
      // A cold or unavailable broker must not prevent a best-effort direct interrupt; it still cannot confirm the hold.
      return rethrowAfterCleanup(error, () =>
        client.session.interrupt({ sessionID: worker.id, resume: false }),
      );
    }
  }

  private async waitForWatch(listening: Promise<void>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const wait = new AbortController();
    const forward = () => {
      wait.abort(signal?.reason);
    };
    signal?.addEventListener("abort", forward, { once: true });
    try {
      await Promise.race([
        listening,
        delay(this.deps.watchTimeout ?? 10_000, undefined, {
          signal: wait.signal,
        }).catch((error: unknown) => {
          if (!wait.signal.aborted) throw error;
          signal?.throwIfAborted();
        }),
      ]);
    } finally {
      signal?.removeEventListener("abort", forward);
      wait.abort();
    }
  }

  /**
   * Relays a remote worker's finished rounds to its parent for as long as the plugin runs. Resolves once the watch is
   * listening, after relaying a round that finished while nobody watched, so a caller can prompt without losing one.
   */
  async watchRemote(worker: WorkerRecord, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let watching = this.remote.get(worker.id);
    if (!watching) {
      const client = this.remoteClient(worker);
      const controller = new AbortController();
      const aborted = () => controller.signal.aborted;
      let ready: (() => void) | undefined;
      const listening = new Promise<void>((resolve) => (ready = resolve));
      watching = { controller, listening };
      this.remote.set(worker.id, watching);
      const transcript = () => client.session.context({ sessionID: worker.id });
      let backoffMs = 1_000;
      const listen = async () => {
        const events = client.event.subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
          signal: controller.signal,
        });
        let connected = false;
        for await (const event of events) {
          if (event.type === "server.connected") {
            if (connected) continue;
            connected = true;
            backoffMs = 1_000;
            await this.relayFinished(worker, await transcript());
            ready?.();
            continue;
          }
          if (event.data.sessionID !== worker.id) continue;
          await this.relayWorkerEvent(worker, transcript, event);
        }
      };
      void (async () => {
        while (!aborted()) {
          const latest = await this.deps.store.getWorker(
            worker.runID,
            worker.id,
          );
          if (!latest || isGone(latest)) break;
          try {
            await listen();
          } catch (error) {
            if (!aborted())
              console.warn(
                `pstack: remote watch for ${worker.id} will reconnect`,
                error,
              );
          }
          if (aborted()) break;
          await delay(backoffMs, undefined, {
            signal: controller.signal,
          }).catch((error: unknown) => {
            if (!aborted()) throw error;
          });
          backoffMs = Math.min(backoffMs * 2, 15_000);
        }
      })()
        .catch((error: unknown) => {
          console.warn(`pstack: remote watch for ${worker.id} stopped`, error);
        })
        .finally(() => {
          ready?.();
          if (this.remote.get(worker.id)?.controller === controller)
            this.remote.delete(worker.id);
        });
    }
    return this.waitForWatch(watching.listening, signal);
  }

  async onEvent(event: WorkerSessionEvent) {
    const worker = await this.deps.store.workerForSession(event.data.sessionID);
    if (!worker || worker.host) return;
    if (event.type === "session.deleted") {
      if (worker.state !== "removed")
        await this.setState(worker, "removed", "its session was deleted");
      return;
    }
    if (!event.type.startsWith("session.execution.")) return;
    // A pending record's only round is a placed child's move, which is not the worker's work. A removed or lost worker stays so.
    if (
      worker.state === "pending" ||
      worker.state === "placed" ||
      isGone(worker)
    )
      return;
    if (event.type === "session.execution.started") {
      if (worker.state !== "running") await this.setState(worker, "running");
      return;
    }
    const settled = SETTLED_STATES[event.type];
    if (settled === undefined) return;
    if (worker.linked) {
      await this.settleLinked(worker, settled, event.data.error);
      return;
    }
    await this.relayWorkerEvent(
      worker,
      () => this.ctx.session.context({ sessionID: worker.id }),
      event,
    );
  }

  private async recordRejection(
    worker: WorkerRecord,
    error: WorkerSessionError | undefined,
  ) {
    if (
      error === undefined ||
      worker.model === undefined ||
      !isModelRejection(error)
    )
      return undefined;
    try {
      const run = await this.deps.store.recordRejectedModel(
        worker.runID,
        worker.model,
      );
      if (run === undefined)
        throw new Error(`Run ${worker.runID} no longer exists.`);
    } catch (cause) {
      const diagnostic = `Could not record rejected model ${worker.model}: ${errorText(cause)}`;
      console.warn(`pstack: ${diagnostic}`);
      return diagnostic;
    }
    return undefined;
  }

  private async settleLinked(
    worker: WorkerRecord,
    state: WorkerState,
    error?: WorkerSessionError,
  ) {
    const diagnostic =
      state === "failed"
        ? await this.recordRejection(worker, error)
        : undefined;
    await this.deps.store.updateWorker(worker.runID, worker.id, (current) => ({
      ...current,
      ...(current.state === "running" ? { state } : {}),
      ...(filled(diagnostic)
        ? { notes: [...(current.notes ?? []), diagnostic] }
        : {}),
    }));
  }

  private async relayWorkerEvent(
    worker: WorkerRecord,
    read: () => Promise<readonly TranscriptMessage[]>,
    event: WorkerSessionEvent,
  ) {
    let messages: readonly TranscriptMessage[] = [];
    let transcriptFailure: string | undefined;
    try {
      messages = await roundOf(read);
    } catch (cause) {
      transcriptFailure = `Could not read transcript for worker ${worker.id}: ${errorText(cause)}`;
      console.warn(`pstack: ${transcriptFailure}`, cause);
    }
    await this.relayFinished(worker, messages, event, transcriptFailure);
  }

  private async relayFinished(
    worker: WorkerRecord,
    messages: readonly TranscriptMessage[],
    event?: WorkerSessionEvent,
    transcriptFailure?: string,
  ) {
    const round = finishedRound(messages);
    const origin = relayOrigin(round, event);
    if (origin === undefined || origin.key === "") return;
    const { key, state } = origin;
    const current = await this.deps.store.getWorker(worker.runID, worker.id);
    if (!current || alreadyRelayed(current, key, round)) return;
    const error = event?.data.error ?? round?.error;
    const rejectionFailure =
      state === "failed"
        ? await this.recordRejection(current, error)
        : undefined;
    const diagnostics = [transcriptFailure, rejectionFailure].filter(
      (note) => note !== undefined,
    );
    const reply = round ? round.reply : lastReply(messages);
    await this.ctx.session.synthetic({
      sessionID: current.parentID,
      id: messageID(origin.created, `${current.runID}:${current.id}:${key}`),
      text: [
        `<pstack-worker-result session="${current.id}"${current.host ? ` host="${current.host.name}"` : ""} state="${state}">`,
        relayedReport(transcriptFailure, reply, error),
        ...diagnostics,
        "</pstack-worker-result>",
      ].join("\n"),
      description: `pstack worker "${current.description}" ${state === "idle" ? "finished" : state}`,
      metadata: {
        source: "pstack",
        runID: current.runID,
        workerID: current.id,
      },
    });
    await this.deps.store.updateWorker(current.runID, current.id, (latest) => ({
      ...latest,
      state,
      relayed: [...(latest.relayed ?? []), key].slice(-50),
      ...(!round && event
        ? {
            relayedThrough: Math.max(latest.relayedThrough ?? 0, event.created),
          }
        : {}),
      ...(diagnostics.length > 0
        ? { notes: [...(latest.notes ?? []), ...diagnostics] }
        : {}),
    }));
  }

  private async removeInterruptedSpawn(
    run: RunRecord,
    worker: WorkerRecord,
    reason = "its spawn was interrupted before the brief",
  ) {
    try {
      if (worker.host) {
        const client = this.remoteClient(worker);
        await client.session
          .remove({ sessionID: worker.id })
          .catch(ignoreSessionNotFound);
        if (worker.createdWorktree === true && filled(worker.projectID))
          await reclaimWorktree(client.worktree, worker.projectID, worker);
      } else {
        if (worker.createdWorktree === true) {
          const projectID =
            worker.projectID ??
            (await getSessionIfFound(this.ctx, run.sessionID))?.projectID;
          if (filled(projectID))
            await reclaimWorktree(this.ctx.worktree, projectID, worker);
        }
        await this.ctx.session
          .remove({ sessionID: worker.id })
          .catch(ignoreSessionNotFound);
      }
    } catch (error) {
      console.warn(
        `pstack: could not remove interrupted spawn ${worker.id}; the next start retries`,
        error,
      );
      return;
    }
    await this.setState(worker, "removed", reason);
  }

  async reconcile(runs: readonly RunRecord[]) {
    for (const run of runs) {
      for (const worker of await this.deps.store.listWorkers(run.id))
        await this.reconcileWorker(run, worker);
    }
  }

  private async reconcileWorker(run: RunRecord, worker: WorkerRecord) {
    if (worker.state === "pending" || worker.state === "placed") {
      if (worker.boot !== boot())
        await this.removeInterruptedSpawn(run, worker);
      return;
    }
    if (worker.host) {
      if (worker.state === "running" || worker.state === "idle") {
        try {
          await this.watchRemote(worker);
        } catch (error) {
          console.warn(
            `pstack: could not watch remote worker ${worker.id} during reconciliation`,
            error,
          );
        }
      }
      return;
    }
    if (!isInFlight(worker)) return;
    let session;
    try {
      session = await getSessionIfFound(this.ctx, worker.id);
    } catch (error) {
      console.warn(
        `pstack: could not inspect worker ${worker.id} during reconciliation`,
        error,
      );
      return;
    }
    if (!session) {
      await this.setState(worker, "lost", "its session is gone");
      return;
    }
    let messages: readonly TranscriptMessage[];
    try {
      messages = await this.ctx.session.context({ sessionID: worker.id });
    } catch (error) {
      if (isMissingSession(error)) {
        await this.setState(worker, "lost", "its session is gone");
        return;
      }
      console.warn(
        `pstack: could not read worker ${worker.id} transcript during reconciliation`,
        error,
      );
      return;
    }
    if (!worker.linked) {
      await this.relayFinished(worker, messages);
      return;
    }
    const round = finishedRound(messages);
    if (round) await this.settleLinked(worker, round.state, round.error);
  }

  dispose() {
    for (const watch of this.remote.values()) watch.controller.abort();
    this.remote.clear();
  }
}

const MODEL_REJECTION_CODES = new Set([
  "model_not_found",
  "invalid_model",
  "unsupported_model",
  "model_not_supported",
  "model_access_denied",
  "invalid_variant",
  "unsupported_variant",
]);

export function isModelRejection(error: WorkerSessionError) {
  if (
    error.status !== undefined &&
    (error.status >= 500 || error.status === 429)
  )
    return false;
  if (
    error.type === "ModelNotFoundError" ||
    error.type === "UnsupportedModelError"
  )
    return true;
  if (filled(error.code) && MODEL_REJECTION_CODES.has(error.code)) return true;
  const body = error.response?.body.trimStart();
  if (
    error.type !== "provider.invalid-request" ||
    body?.startsWith("{") !== true
  )
    return false;
  let envelope: unknown;
  try {
    envelope = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isRecord(envelope)) return false;
  const detail = isRecord(envelope["error"]) ? envelope["error"] : envelope;
  return [detail["code"], detail["type"]].some(
    (value) => typeof value === "string" && MODEL_REJECTION_CODES.has(value),
  );
}

const SETTLED_STATES: Readonly<Record<string, WorkerState | undefined>> = {
  "session.execution.succeeded": "idle",
  "session.execution.failed": "failed",
  "session.execution.interrupted": "interrupted",
};

const ignoreSessionNotFound = (error: unknown) => {
  if (!isMissingSession(error)) throw error;
};

const appendCleanupError = (primary: unknown, cleanupError: unknown) =>
  new Error(`${errorText(primary)} (${errorText(cleanupError)})`, {
    cause: primary,
  });

async function rethrowAfterCleanup(
  error: unknown,
  ...cleanups: readonly (() => Promise<unknown>)[]
): Promise<never> {
  let failure = error;
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (cleanupError) {
      failure = appendCleanupError(failure, cleanupError);
    }
  }
  throw failure;
}

interface WorkerSessionError {
  readonly type?: string;
  readonly message?: string;
  readonly code?: string;
  readonly status?: number;
  readonly response?: { readonly body: string };
}

interface WorkerSessionEvent {
  readonly id: string;
  readonly created: number;
  readonly type: string;
  readonly data: {
    readonly sessionID: string;
    readonly error?: WorkerSessionError;
  };
}

export interface TranscriptMessage {
  readonly id?: string;
  readonly type: string;
  readonly time?: { readonly created: number };
  readonly outcome?: string;
  readonly error?: WorkerSessionError;
  readonly content?: unknown;
}

function relayOrigin(
  round: ReturnType<typeof finishedRound>,
  event: WorkerSessionEvent | undefined,
) {
  if (round)
    return { key: round.id, created: round.created, state: round.state };
  const settled = event && SETTLED_STATES[event.type];
  return event && settled
    ? { key: event.id, created: event.created, state: settled }
    : undefined;
}

function alreadyRelayed(
  worker: WorkerRecord,
  key: string,
  round: ReturnType<typeof finishedRound>,
) {
  return (
    worker.relayed?.includes(key) === true ||
    isGone(worker) ||
    (round !== undefined &&
      worker.relayedThrough !== undefined &&
      round.created <= worker.relayedThrough)
  );
}

function relayedReport(
  transcriptFailure: string | undefined,
  reply: string,
  error: WorkerSessionError | undefined,
) {
  const failure = filled(error?.message)
    ? `\n(The round ended with an error: ${error.message})`
    : "";
  const report = filled(transcriptFailure)
    ? "(The worker transcript is unavailable.)"
    : reply || "(The worker ended without a reply.)";
  return `${report}${failure}`;
}

const ROUND_STARTS = new Set(["user", "synthetic", "skill"]);

export function finishedRound(messages: readonly TranscriptMessage[]) {
  const start = messages.findLastIndex((message) =>
    ROUND_STARTS.has(message.type),
  );
  if (start === -1) return undefined;
  const after = messages.slice(start + 1);
  const end = after.findIndex((message) => message.type === "idle");
  if (end === -1) return undefined;
  const idle = after[end];
  if (idle === undefined) return undefined;
  if (!filled(idle.id)) return undefined;
  const state: WorkerState =
    idle.outcome === "failed"
      ? "failed"
      : idle.outcome === "interrupted"
        ? "interrupted"
        : "idle";
  return {
    id: idle.id,
    created: idle.time?.created ?? Date.now(),
    state,
    reply: lastReply(after.slice(0, end)),
    ...(idle.error ? { error: idle.error } : {}),
  };
}

/** Reads a transcript until its finished round shows up: an event can arrive a moment before its idle message. */
async function roundOf(read: () => Promise<readonly TranscriptMessage[]>) {
  let messages = await read();
  for (let attempt = 0; attempt < 5 && !finishedRound(messages); attempt++) {
    await delay(200);
    messages = await read();
  }
  return messages;
}
