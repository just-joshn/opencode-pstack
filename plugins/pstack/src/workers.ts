import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isSessionNotFoundError, OpenCode } from "@opencode/client";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Effect, Schema } from "effect";
import {
  BLINDING_READ_ACTIONS,
  UNCHECKED_WRITE_ACTIONS,
} from "./authorization.ts";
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
} from "./model-roles/models.ts";
import { PACKAGE_ROOT } from "./resources.ts";
import {
  type RoleAgents,
  VARIANT_BASES,
  variantID,
} from "./model-roles/role-agents.ts";
import { PstackRpc, release } from "./rpc.ts";
import {
  boot,
  type Ctx,
  errorText,
  getSessionIfFound,
  isRecord,
  isWorkerRecord,
  OPEN_STATUSES,
  reportedProgress,
  type RunRecord,
  type RunStore,
  type WorkerRecord,
  type WorkerState,
  workerBoundary,
  workerScope,
} from "./run-state.ts";

const exec = promisify(execFile);
const PLACEMENT_TIMEOUT_MS = 15_000;
const PLACEMENT_RETRY_MS = 200;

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
  const hosts = Array.isArray(options["hosts"]) ? options["hosts"] : [];
  const parsed: HostOption[] = [];
  for (const entry of hosts) {
    if (!isRecord(entry)) continue;
    if (
      typeof entry["name"] !== "string" ||
      typeof entry["url"] !== "string" ||
      typeof entry["directory"] !== "string"
    )
      continue;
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
  const depth =
    typeof options["subagent_depth"] === "number" &&
    Number.isInteger(options["subagent_depth"]) &&
    options["subagent_depth"] > 0
      ? options["subagent_depth"]
      : 1;
  return { hosts: parsed, subagentDepth: depth };
}

const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** OpenCode's sortable identifier layout: 12 hex digits of time and counter, then 14 base62 characters. */
function identifier(
  timestamp: number,
  suffix: Uint8Array,
  descending: boolean,
) {
  const current = BigInt(timestamp) * 0x1000n + 1n;
  const value = descending ? ~current : current;
  let time = "";
  for (let index = 0; index < 6; index++)
    time += Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  return (
    time +
    Array.from(suffix.subarray(0, 14), (byte) => ALPHABET[byte % 62]).join("")
  );
}

export const newSessionID = () =>
  `ses_${identifier(Date.now(), randomBytes(14), true)}`;

/**
 * A message ID derived from the event it reports. Every plugin instance computes the same ID, and the session inbox
 * keeps the first item with an ID, so a relayed report lands once however many locations observe the event.
 */
export function relayMessageID(created: number, seed: string) {
  return `msg_${identifier(created, createHash("sha256").update(seed).digest(), false)}`;
}

async function git(cwd: string, args: readonly string[], signal: AbortSignal) {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    timeout: 60_000,
    signal,
  });
  return stdout.trim();
}

const canonical = async (directory: string) =>
  realpath(directory).catch(() => path.resolve(directory));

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
  if (typeof stuckAfter !== "string" || stuckAfter === "") return {};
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

function workerMarker(
  runID: string,
  parentID: string,
  readOnly: boolean,
  directory?: string,
) {
  return {
    pstack: {
      runID,
      parentID,
      readOnly,
      ...(typeof directory === "string" && directory !== ""
        ? { directory }
        : {}),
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

async function pushRepository(
  directory: string,
  ref: string,
  signal: AbortSignal,
) {
  const branch = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : undefined;
  const config = (key: string) =>
    git(directory, ["config", "--get", key], signal).catch(() => {
      signal.throwIfAborted();
      return "";
    });
  let configured = "";
  if (branch !== undefined && branch !== "")
    configured = await config(`branch.${branch}.pushRemote`);
  if (configured === "") configured = await config("remote.pushDefault");
  if (configured === "" && branch !== undefined && branch !== "")
    configured = await config(`branch.${branch}.remote`);
  let remote: string | undefined = configured;
  if (typeof remote !== "string" || remote === "") {
    const [onlyRemote, anotherRemote] = (
      await git(directory, ["remote"], signal)
    ).split("\n");
    if (typeof anotherRemote !== "string" || anotherRemote === "")
      remote = onlyRemote;
  }
  if (typeof remote !== "string" || remote === "" || remote === ".")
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
        ...(typeof model.variant === "string" && model.variant !== ""
          ? { variant: model.variant }
          : {}),
      }
    : undefined;

function recordedModel(worker: WorkerRecord): ModelRef | undefined {
  const ref =
    typeof worker.model === "string" && worker.model !== ""
      ? parseValue(worker.model)
      : undefined;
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
  if (typeof worker.role !== "string" || worker.role === "") return false;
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
        ...(typeof input.model === "string" && input.model !== ""
          ? { model: input.model }
          : {}),
        ...(rejected && rejected.size > 0 ? { rejected } : {}),
        roleFile,
        catalog,
        ...(parent ? { parent } : {}),
      });
      if (input.role === "arena cross-judge pool") {
        const vendor = (ref: ModelRef | undefined) =>
          ref
            ? (catalog.find(
                (model) =>
                  model.providerID === ref.providerID && model.id === ref.id,
              )?.vendor ?? vendorOf(ref))
            : "unknown";
        const judge = vendor(resolved.ref);
        const owner = vendor(parent);
        if (judge === "unknown" || owner === "unknown" || judge === owner)
          throw new ResolveError(
            "The judge must have a confirmed different model vendor from the parent. Try the next eligible seat or skip Phase C and disclose why.",
          );
      }
      const inheritedParent = resolved.source === "parent" ? parent : undefined;
      if (
        inheritedParent &&
        !catalog.some(
          (entry) =>
            entry.providerID === inheritedParent.providerID &&
            entry.id === inheritedParent.id &&
            (typeof inheritedParent.variant !== "string" ||
              inheritedParent.variant === "" ||
              entry.variants.includes(inheritedParent.variant)),
        )
      )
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
    const [variant, base] = await Promise.all(
      [choice.agent, input.agent].map((agentID) =>
        this.ctx.agent.get({ agentID }, { signal }).then(
          (result) => result.data,
          () => undefined,
        ),
      ),
    );
    if (variant && base && !sameProfile(variant, base)) {
      resolved.notes.push(
        `${input.agent} is configured beyond the bundled profile, so the role's model is set on the session`,
      );
      return { agent: input.agent, model: resolved.ref };
    }
    return choice;
  }

  async spawn(input: SpawnInput, context: ToolContext) {
    context.signal.throwIfAborted();
    const caller = await this.ctx.session.get({ sessionID: context.sessionID });
    if (typeof input.stuckAfter === "string" && input.stuckAfter !== "")
      deadline(input.stuckAfter, Date.now());
    const scope = await workerBoundary(this.ctx, this.deps.store, caller);
    if (scope?.held === true)
      throw new Error("The worker is held; no workers can start or resume.");
    let run = await this.deps.store.runForSession(this.ctx, caller.id);
    const marker = workerScope(caller.metadata);
    if (
      !run &&
      marker?.remote === true &&
      typeof marker.runID === "string" &&
      marker.runID !== ""
    )
      run = await this.deps.store.mirrorRun(
        marker.runID,
        marker.ownerID ?? marker.parentID,
      );
    if (
      typeof input.run === "string" &&
      input.run !== "" &&
      input.run !== run?.id
    )
      throw new Error(
        typeof input.sessionID === "string" && input.sessionID !== ""
          ? `Session ${input.sessionID} is not a worker of the current session.`
          : `Session ${caller.id} is not part of pstack run ${input.run}.`,
      );
    const fresh =
      (typeof input.run !== "string" || input.run === "") &&
      (typeof input.sessionID !== "string" || input.sessionID === "") &&
      run?.sessionID === caller.id &&
      !OPEN_STATUSES.has(run.status);
    let owner = !run || fresh ? await this.deps.ensureRun(caller.id) : run;
    if (owner.status !== "active")
      throw new Error(
        `Run ${owner.id} is ${owner.status}; no workers can start or resume.`,
      );
    if (owner.mirrored || marker?.depth !== undefined)
      await this.assertDepth(caller.id);
    for (const excluded of input.exclude ?? [])
      owner =
        (await this.deps.store.recordRejectedModel(owner.id, excluded)) ??
        owner;
    const rejected = new Set([
      ...(owner.rejectedModels ?? []),
      ...(input.exclude ?? []),
    ]);
    const placements = [
      input.host,
      input.directory,
      input.worktree === true ? "worktree" : undefined,
    ].filter(Boolean);
    if (placements.length > 1)
      throw new Error("Choose one placement: host, directory, or worktree.");
    if (
      typeof input.sessionID === "string" &&
      input.sessionID !== "" &&
      placements.length > 0
    )
      throw new Error(
        "A follow-up reaches the child where it already runs. Omit host, directory and worktree with sessionID.",
      );
    const existing =
      typeof input.sessionID === "string" && input.sessionID !== ""
        ? await this.deps.store.getWorker(owner.id, input.sessionID)
        : undefined;
    if (typeof input.sessionID === "string" && input.sessionID !== "") {
      if (existing?.parentID !== caller.id)
        throw new Error(
          `Session ${input.sessionID} is not a worker of the current session.`,
        );
      if (!existing.linked)
        return this.followUpUnlinked(existing, input, owner, context, rejected);
    }
    if (existing) {
      if (existing.state === "lost" || existing.state === "removed")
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
        if (!effective && rejected.size > 0) {
          const agentModel =
            typeof existing.directory === "string" && existing.directory !== ""
              ? toRef(
                  (
                    await this.deps.location(
                      existing.directory,
                      agent,
                      context.signal,
                    )
                  ).agent.model,
                )
              : toRef(
                  (
                    await this.ctx.agent.get(
                      { agentID: agent },
                      { signal: context.signal },
                    )
                  ).data.model,
                );
          effective =
            agentModel ?? toRef(caller.model) ?? recordedModel(existing);
        }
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
        await this.setState(existing, existing.state);
        throw error;
      }
    }
    const readOnly =
      input.role === "arena cross-judge pool" || input.readOnly === true;
    const configured = {
      ...input,
      readOnly,
      worktree:
        input.worktree === true ||
        (!readOnly &&
          (typeof input.host !== "string" || input.host === "") &&
          (typeof input.directory !== "string" || input.directory === "")),
    };
    if (typeof configured.host === "string" && configured.host !== "")
      return this.spawnOnHost(configured, context, caller, owner, rejected);
    if (
      (typeof configured.directory === "string" &&
        configured.directory !== "") ||
      configured.worktree
    )
      return this.spawnPlaced(configured, context, caller, owner, rejected);
    const resolved = await this.resolve(
      configured,
      toRef(caller.model),
      undefined,
      rejected,
    );
    return this.spawnHere(
      configured,
      context,
      caller,
      owner,
      resolved,
      rejected,
    );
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
    const now = Date.now();
    const record: WorkerRecord = {
      id: childID,
      runID: run.id,
      parentID: caller.id,
      agent: input.agent,
      description: input.description,
      ...(input.role ? { role: input.role } : {}),
      ...(input.seat !== undefined ? { seat: input.seat } : {}),
      notes: resolved.notes,
      ...(effectiveModel ? { model: formatRef(effectiveModel) } : {}),
      ...(input.readOnly === true ? { readOnly: true } : {}),
      ...deadline(input.stuckAfter, now),
      placement: "here",
      linked: true,
      boot: boot(),
      state: "pending",
      created: now,
      updated: now,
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
      await this.ctx.session
        .remove({ sessionID: childID })
        .catch(() => undefined);
      await this.setState(
        record,
        "removed",
        "the native subagent could not start",
      );
      throw error;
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
            typeof effective === "string" && effective !== ""
              ? { ...record, model: effective }
              : record,
            round.error,
          )
        : undefined;
    await this.deps.store.updateWorker(run.id, childID, (current) => ({
      ...current,
      ...(typeof effective === "string" && effective !== ""
        ? { model: effective }
        : {}),
      ...(current.state === "running" && round ? { state: round.state } : {}),
      ...(typeof diagnostic === "string" && diagnostic !== ""
        ? { notes: [...(current.notes ?? []), diagnostic] }
        : {}),
    }));
    if (typeof diagnostic === "string" && diagnostic !== "")
      resolved.notes.push(diagnostic);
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
      `Model: ${effective ?? "the agent's configured model, else the parent's"}${typeof resolved.value === "string" && resolved.value !== "" ? ` (from ${resolved.source}: ${resolved.value})` : ""}`,
      ...(typeof placement === "string" && placement !== ""
        ? [`Placement: ${placement}`]
        : []),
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
      ...(typeof reason === "string" && reason !== "" ? { reason } : {}),
    }));
  }

  private async depthOf(sessionID: string) {
    let depth = 0;
    let current = await this.ctx.session.get({ sessionID });
    while (
      typeof current.parentID === "string" &&
      current.parentID !== "" &&
      depth < 64
    ) {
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

  private removeWorktree(
    projectID: string,
    place: { readonly directory: string; readonly created: boolean },
  ) {
    if (!place.created) return Promise.resolve();
    return this.ctx.worktree
      .remove({ projectID, directory: place.directory, force: false })
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private async checkout(
    input: SpawnInput,
    caller: {
      readonly projectID: string;
      readonly location: { readonly directory: string };
    },
    signal: AbortSignal,
  ): Promise<Checkout> {
    const sanitizedAllowed =
      input.role === "arena runners" ||
      input.role === "interrogate reviewers" ||
      input.model !== undefined;
    if (
      typeof input.directory === "string" &&
      input.directory !== "" &&
      sanitizedAllowed &&
      (typeof input.ref !== "string" || input.ref === "") &&
      (typeof input.sha !== "string" || input.sha === "")
    ) {
      const directory = await realpath(
        path.resolve(caller.location.directory, input.directory),
      );
      const insideGit = await git(
        directory,
        ["rev-parse", "--show-toplevel"],
        signal,
      ).then(
        () => true,
        () => {
          signal.throwIfAborted();
          return false;
        },
      );
      if (!insideGit) {
        const temporaryRoots = await Promise.all(
          [tmpdir(), "/tmp"].map(canonical),
        );
        const isTemporary = temporaryRoots.some((root) => {
          const relative = path.relative(root, directory);
          return (
            relative !== "" &&
            relative !== ".." &&
            !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative)
          );
        });
        if (
          !isTemporary ||
          directory === caller.location.directory ||
          !(await stat(directory)).isDirectory()
        )
          throw new Error(
            "Choose a separate sanitized output directory under the system temporary directory, outside any Git checkout.",
          );
        return { directory, created: false };
      }
    }
    const parent = await git(
      caller.location.directory,
      ["rev-parse", "--show-toplevel"],
      signal,
    ).catch(() => {
      signal.throwIfAborted();
      return undefined;
    });
    if (typeof parent !== "string" || parent === "")
      throw new Error(
        "A writable worker needs a Git checkout, or an explicitly prepared sanitized output directory for Arena or Eval.",
      );
    const parentRoot = await canonical(parent);
    let directory: string;
    let created = false;
    let targetSha: string | undefined;
    if (typeof input.directory === "string" && input.directory !== "") {
      directory = await canonical(
        await git(
          path.resolve(caller.location.directory, input.directory),
          ["rev-parse", "--show-toplevel"],
          signal,
        ),
      );
      if (directory === parentRoot)
        throw new Error(
          "The prepared directory is the caller's own checkout. Choose an independent worktree.",
        );
      const [common, parentCommon] = await Promise.all([
        git(
          directory,
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          signal,
        ),
        git(
          caller.location.directory,
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          signal,
        ),
      ]);
      if ((await canonical(common)) !== (await canonical(parentCommon)))
        throw new Error(`${directory} is not a checkout of this repository.`);
    } else {
      signal.throwIfAborted();
      targetSha =
        typeof input.ref === "string" && input.ref !== ""
          ? await git(
              parentRoot,
              [
                "rev-parse",
                "--verify",
                "--end-of-options",
                `${input.ref}^{commit}`,
              ],
              signal,
            ).catch(() => {
              signal.throwIfAborted();
              throw new Error(
                `${String(input.ref)} does not resolve to a commit in ${parentRoot}. Fetch it first.`,
              );
            })
          : undefined;
      // Not cancellable: an interrupted create could leave a worktree whose directory pstack never learns. The next
      // signal-aware step stops placement, and the catch below removes the worktree.
      const worktree = await this.ctx.worktree.create({
        projectID: caller.projectID,
        from: parentRoot,
        ...(typeof targetSha === "string" && targetSha !== ""
          ? { branch: targetSha }
          : {}),
        ...(typeof input.name === "string" && input.name !== ""
          ? { name: input.name }
          : {}),
      });
      directory = await canonical(worktree.directory);
      created = true;
    }
    try {
      if (typeof input.ref === "string" && input.ref !== "") {
        const sha =
          targetSha ??
          (await git(
            directory,
            [
              "rev-parse",
              "--verify",
              "--end-of-options",
              `${input.ref}^{commit}`,
            ],
            signal,
          ).catch(() => {
            signal.throwIfAborted();
            throw new Error(
              `${String(input.ref)} does not resolve to a commit in ${directory}. Fetch it first.`,
            );
          }));
        const head = await git(directory, ["rev-parse", "HEAD"], signal);
        if (head !== sha) {
          if (!created)
            throw new Error(
              `${directory} is at ${head}, not ${input.ref} (${sha}).`,
            );
          await git(
            directory,
            ["checkout", "--quiet", "--detach", sha],
            signal,
          );
        }
      }
      const sha = await git(directory, ["rev-parse", "HEAD"], signal);
      if (
        typeof input.sha === "string" &&
        input.sha !== "" &&
        input.sha !== sha
      )
        throw new Error(`${directory} is at ${sha}, expected ${input.sha}.`);
      let branch = await git(directory, ["branch", "--show-current"], signal);
      if (created && !branch && input.readOnly !== true) {
        branch = `pstack/${newSessionID().slice(4)}`;
        await git(directory, ["switch", "--quiet", "-c", branch], signal);
      }
      return { directory, sha, branch, created };
    } catch (error) {
      await this.removeWorktree(caller.projectID, { directory, created });
      throw error;
    }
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
      if ((await canonical(session.location.directory)) === directory)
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
    if (
      model &&
      !catalogFrom(models.data).some(
        (entry) =>
          entry.providerID === model.providerID &&
          entry.id === model.id &&
          (typeof model.variant !== "string" ||
            model.variant === "" ||
            entry.variants.includes(model.variant)),
      )
    )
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
    const place = await this.checkout(input, caller, signal);
    if (typeof place.sha !== "string" || place.sha === "") {
      await this.ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "external_directory",
        resources: [`${place.directory}/*`],
        save: [`${place.directory}/*`],
      });
    }
    const choice = await this.placedModel(
      input,
      place.directory,
      toRef(caller.model),
      signal,
      rejected,
    ).catch(async (error: unknown) => {
      await this.removeWorktree(caller.projectID, place);
      throw error;
    });
    const { resolved, model, agent, agentModel } = choice;
    const effectiveModel = model ?? agentModel;
    const permissions = workerPermissions(caller, input.readOnly ?? false);
    if (typeof place.sha !== "string" || place.sha === "")
      return this.spawnIndependent(
        input,
        caller,
        run,
        choice,
        place,
        permissions,
        signal,
      );
    const childID = newSessionID();
    const now = Date.now();
    // Pending until the brief: the move runs a control-only round of its own, which is not the worker's work.
    await this.deps.store.putWorker({
      id: childID,
      runID: run.id,
      parentID: caller.id,
      agent: input.agent,
      description: input.description,
      ...(input.role ? { role: input.role } : {}),
      ...(input.seat !== undefined ? { seat: input.seat } : {}),
      notes: resolved.notes,
      placement: input.worktree === true ? "worktree" : "directory",
      ...(effectiveModel ? { model: formatRef(effectiveModel) } : {}),
      linked: true,
      directory: place.directory,
      ...(typeof place.branch === "string" && place.branch !== ""
        ? { branch: place.branch }
        : {}),
      ...(typeof input.ref === "string" && input.ref !== ""
        ? { ref: input.ref }
        : {}),
      sha: place.sha,
      ...(input.readOnly === true ? { readOnly: true } : {}),
      createdWorktree: place.created,
      boot: boot(),
      state: "pending",
      ...deadline(input.stuckAfter, now),
      created: now,
      updated: now,
    });
    const abandon = async (reason: string) => {
      await this.ctx.session
        .remove({ sessionID: childID })
        .catch(() => undefined);
      await this.setState({ runID: run.id, id: childID }, "removed", reason);
    };
    let placed: boolean;
    try {
      signal.throwIfAborted();
      await this.ctx.session.create(
        {
          id: childID,
          parentID: caller.id,
          title: input.description,
          agent,
          ...(model ? { model } : {}),
          metadata: workerMarker(
            run.id,
            caller.id,
            input.readOnly ?? false,
            place.directory,
          ),
          permissions,
        },
        { signal },
      );
      placed = await this.moveAndConfirm(childID, place.directory, signal);
    } catch (error) {
      await abandon(
        signal.aborted
          ? "the caller cancelled placement"
          : "OpenCode refused the placement",
      );
      await this.removeWorktree(caller.projectID, place);
      throw new Error(
        `OpenCode could not place the worker in ${place.directory}: ${errorText(error)}. Nothing was started.`,
        { cause: error },
      );
    }
    if (!placed) {
      // The move was admitted but not applied in time. The child is removed before it ever runs a brief, so a late move
      // cannot start a second copy, and the work goes to a session created at the target instead.
      await abandon("its move into the checkout was not confirmed in time");
      try {
        return await this.spawnIndependent(
          input,
          caller,
          run,
          choice,
          place,
          permissions,
          signal,
        );
      } catch (error) {
        await this.removeWorktree(caller.projectID, place);
        throw error;
      }
    }
    await this.setState({ runID: run.id, id: childID }, "running");
    let result;
    try {
      await this.assertActive(run, caller.id, signal);
      result = await callTool(context, "subagent", {
        agent,
        description: input.description,
        prompt: kickoff(input.prompt),
        sessionID: childID,
      });
    } catch (error) {
      await abandon("the native subagent tool refused the brief");
      await this.removeWorktree(caller.projectID, place);
      throw error;
    }
    const effective = await this.readBack(childID, agentModel, resolved.notes);
    if (typeof effective === "string" && effective !== "")
      await this.deps.store.updateWorker(run.id, childID, (worker) => ({
        ...worker,
        model: effective,
      }));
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

  private async spawnIndependent(
    input: SpawnInput,
    caller: CallerSession,
    run: RunRecord,
    { resolved, model, agent, agentModel }: WorkerModel,
    place: Checkout,
    permissions: readonly PermissionRule[],
    signal: AbortSignal,
  ) {
    await this.assertDepth(caller.id);
    signal.throwIfAborted();
    const reason =
      typeof place.sha === "string" && place.sha !== ""
        ? "its linked move could not be confirmed"
        : "it has a separate temporary output directory";
    const effectiveModel = model ?? agentModel;
    const sessionID = newSessionID();
    const now = Date.now();
    await this.deps.store.putWorker({
      id: sessionID,
      runID: run.id,
      parentID: caller.id,
      agent: input.agent,
      description: input.description,
      ...(input.role ? { role: input.role } : {}),
      ...(input.seat !== undefined ? { seat: input.seat } : {}),
      notes: [...resolved.notes, reason],
      placement: "independent",
      ...(effectiveModel ? { model: formatRef(effectiveModel) } : {}),
      linked: false,
      directory: place.directory,
      ...(typeof place.branch === "string" && place.branch !== ""
        ? { branch: place.branch }
        : {}),
      ...(typeof input.ref === "string" && input.ref !== ""
        ? { ref: input.ref }
        : {}),
      ...(typeof place.sha === "string" && place.sha !== ""
        ? { sha: place.sha }
        : {}),
      ...(input.readOnly === true ? { readOnly: true } : {}),
      createdWorktree: place.created,
      boot: boot(),
      state: "pending",
      ...deadline(input.stuckAfter, now),
      created: now,
      updated: now,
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
      if ((await canonical(session.location.directory)) !== place.directory)
        throw new Error(
          `OpenCode placed it at ${session.location.directory}, not ${place.directory}`,
        );
      // Running before the prompt, so the relay sees every event of its round.
      await this.setState({ runID: run.id, id: sessionID }, "running");
      await this.assertActive(run, caller.id, signal);
      await this.ctx.session.prompt(
        { sessionID, text: kickoff(input.prompt) },
        { signal },
      );
    } catch (error) {
      await this.ctx.session.remove({ sessionID }).catch(() => undefined);
      await this.setState(
        { runID: run.id, id: sessionID },
        "removed",
        "the independent session could not start",
      );
      throw new Error(
        `The worker could not start at ${place.directory}: ${errorText(error)}. Nothing was started.`,
        {
          cause: error,
        },
      );
    }
    const effective = await this.readBack(
      sessionID,
      agentModel,
      resolved.notes,
    );
    if (typeof effective === "string" && effective !== "")
      await this.deps.store.updateWorker(run.id, sessionID, (worker) => ({
        ...worker,
        model: effective,
      }));
    return {
      metadata: {
        sessionID,
        status: "running",
        runID: run.id,
        directory: place.directory,
        model: effective ?? null,
        independent: true,
        ...(typeof place.sha === "string" && place.sha !== ""
          ? { sha: place.sha }
          : {}),
        ...(typeof place.branch === "string" && place.branch !== ""
          ? { branch: place.branch }
          : {}),
      },
      content: [
        `The worker is running in an independent session (sessionID: ${sessionID}) at ${place.directory}, because ${reason}.`,
        `You will receive a <pstack-worker-result> message when it goes idle. DO NOT sleep, poll, or duplicate its work.`,
        "To send it a follow-up, call pstack_spawn again with this sessionID.",
        this.summary(
          run,
          resolved,
          effective,
          typeof place.sha === "string" && place.sha !== ""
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
    if (worker.state === "removed" || worker.state === "lost")
      throw new Error(
        `Worker ${worker.id} is ${worker.state}. Start a fresh one.`,
      );
    await this.assertSubagent(context, worker.agent);
    // Running before the prompt, so the relay sees every event of the round. The follow-up prompts below finish once
    // started: a cancelled request could still be admitted, while the catch would restore the earlier state.
    await this.setState(worker, "running");
    try {
      if (worker.host) {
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
        // A hold can arrive while the remote control call was in flight. Restore it before admitting any new brief.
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
      } else {
        const session = await this.ctx.session.get(
          { sessionID: worker.id },
          { signal: context.signal },
        );
        let effective = toRef(session.model);
        if (!effective && rejected.size > 0) {
          const agent = session.agent ?? worker.agent;
          const agentModel =
            typeof worker.directory === "string" && worker.directory !== ""
              ? toRef(
                  (
                    await this.deps.location(
                      worker.directory,
                      agent,
                      context.signal,
                    )
                  ).agent.model,
                )
              : toRef(
                  (
                    await this.ctx.agent.get(
                      { agentID: agent },
                      { signal: context.signal },
                    )
                  ).data.model,
                );
          effective = agentModel ?? recordedModel(worker);
        }
        assertModelNotExcluded(effective, rejected);
        await this.recordEffectiveModel(worker, effective);
        await this.assertActive(run, context.sessionID, context.signal);
        await this.ctx.session.prompt({
          sessionID: worker.id,
          text: input.prompt,
        });
      }
    } catch (error) {
      await this.setState(worker, worker.state);
      throw error;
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

  private client(host: HostOption) {
    return OpenCode.make({
      baseUrl: host.url,
      ...(host.headers ? { headers: host.headers } : {}),
    });
  }

  private async spawnOnHost(
    input: SpawnInput,
    context: ToolContext,
    caller: CallerSession,
    run: RunRecord,
    rejected?: ReadonlySet<string>,
  ) {
    const { signal } = context;
    const host =
      input.host === "auto"
        ? this.deps.options.hosts[0]
        : this.deps.options.hosts.find((entry) => entry.name === input.host);
    if (!host)
      throw new Error(
        this.deps.options.hosts.length === 0
          ? "BLOCKED: No remote OpenCode host is configured for this required placement."
          : `BLOCKED: No host named ${String(input.host)}. Configured: ${this.deps.options.hosts.map((entry) => entry.name).join(", ")}.`,
      );
    await this.assertSubagent(context, input.agent);
    await this.assertDepth(caller.id);
    if (
      typeof input.ref !== "string" ||
      input.ref === "" ||
      typeof input.sha !== "string" ||
      input.sha === "" ||
      !FULL_SHA.test(input.sha)
    )
      throw new Error(
        "BLOCKED: A remote worker needs a pushed ref and the full expected commit SHA.",
      );
    const ref = await qualifiedRef(
      caller.location.directory,
      input.ref,
      signal,
    );
    await git(
      caller.location.directory,
      ["check-ref-format", ref],
      signal,
    ).catch(() => {
      signal.throwIfAborted();
      throw new Error(
        "BLOCKED: The requested remote ref is not a valid Git ref.",
      );
    });
    const repository = await pushRepository(
      caller.location.directory,
      ref,
      signal,
    );
    const client = this.client(host);
    const sessionID = newSessionID();
    let place: { projectID: string; directory: string } | undefined;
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
      // Not cancellable, as with a local worktree: the catch below can remove it only once its directory is known.
      const { directory } = await client.worktree.create({
        projectID: location.project.id,
        from: location.directory,
        branch: input.sha,
        ...(typeof input.name === "string" && input.name !== ""
          ? { name: input.name }
          : {}),
      });
      place = { projectID: location.project.id, directory };
      releaseFetchedRef = undefined;
      await cleanup();
      const options = { location: { directory } };
      const now = Date.now();
      await this.deps.store.putWorker({
        id: sessionID,
        runID: run.id,
        parentID: caller.id,
        agent: input.agent,
        description: input.description,
        ...(input.role ? { role: input.role } : {}),
        ...(input.seat !== undefined ? { seat: input.seat } : {}),
        ...(input.readOnly === true ? { readOnly: true } : {}),
        placement: "host",
        linked: false,
        host: { name: host.name, url: host.url },
        directory,
        projectID: location.project.id,
        ref,
        sha: input.sha,
        createdWorktree: true,
        boot: boot(),
        state: "pending",
        ...deadline(input.stuckAfter, now),
        created: now,
        updated: now,
      });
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
      const models = this.hostModels(client, directory, signal);
      const [agent, resolved, available] = await Promise.all([
        client.agent.get({ agentID: input.agent, ...options }, { signal }),
        this.resolve(input, toRef(caller.model), models, rejected),
        models,
      ]);
      if (agent.data.mode === "primary")
        throw new Error(`${input.agent} cannot run as a subagent`);
      const model =
        resolved.ref ?? toRef(agent.data.model) ?? toRef(caller.model);
      assertModelNotExcluded(model, rejected);
      if (
        !model ||
        !catalogFrom(available.data).some(
          (entry) =>
            entry.providerID === model.providerID &&
            entry.id === model.id &&
            (typeof model.variant !== "string" ||
              model.variant === "" ||
              entry.variants.includes(model.variant)),
        )
      )
        throw new Error(
          "no confirmed worker model and variant at the host location",
        );
      await client.session.switchAgent(
        { sessionID, agent: input.agent },
        { signal },
      );
      await client.session.switchModel({ sessionID, model }, { signal });
      // Running and watched before the prompt, so no event of the brief's round goes unseen.
      let branch = await this.remoteShell(
        client,
        sessionID,
        "git branch --show-current",
        signal,
      );
      if (!branch && input.readOnly !== true) {
        branch = `pstack/${sessionID.slice(4)}`;
        await this.remoteShell(
          client,
          sessionID,
          `git switch --quiet -c ${quote(branch)}`,
          signal,
        );
      }
      const session = await client.session.get({ sessionID }, { signal });
      if (
        session.location.directory !== directory ||
        !session.model ||
        formatRef(session.model) !== formatRef(model)
      )
        throw new Error(
          "the host did not retain the worker's verified location and model",
        );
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
      if (place)
        await client.worktree.remove({ ...place, force: false }).catch(keep);
      await this.setState(
        { runID: run.id, id: sessionID },
        "removed",
        "the host could not start it",
      );
      throw new Error(
        `BLOCKED: Host ${host.name} could not start the worker: ${errorText(failure)}`,
        { cause: error },
      );
    }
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
          return (
            typeof pathPart === "string" &&
            pathPart !== "" &&
            repositoryKey(pathPart) === expected
          );
        })?.[1];
      if (typeof remote !== "string" || remote === "")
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
    const id = relayMessageID(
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
    if (typeof worker.directory !== "string" || worker.directory === "")
      throw new Error(`Remote worker ${worker.id} has no recorded location.`);
    return { location: { directory: worker.directory } };
  }

  async remoteContext(worker: WorkerRecord) {
    const api = this.remoteClient(worker).session;
    const session = await api.get({ sessionID: worker.id });
    const marker = workerScope(session.metadata);
    if (
      marker?.runID !== worker.runID ||
      session.location.directory !== worker.directory
    )
      throw new Error(
        `Remote session ${worker.id} no longer matches the recorded worker.`,
      );
    return api.context({ sessionID: worker.id });
  }

  private async localTree(parentID: string, runID: string, created = 0) {
    const records = await this.deps.store.listWorkers(runID);
    const selected = new Map<string, WorkerRecord>();
    const queue = [parentID];
    const seen = new Set(queue);
    while (queue.length) {
      const parent = queue.pop();
      if (parent === undefined) break;
      const add = (worker: WorkerRecord) => {
        if (seen.has(worker.id)) return;
        seen.add(worker.id);
        selected.set(worker.id, worker);
        if (!worker.host) queue.push(worker.id);
      };
      for (const worker of records) {
        if (
          worker.parentID === parent &&
          worker.state !== "removed" &&
          worker.state !== "lost"
        )
          add(worker);
      }
      let cursor: string | undefined;
      do {
        const page = await this.ctx.session.list({
          parentID: parent,
          limit: 100,
          ...(typeof cursor === "string" && cursor !== "" ? { cursor } : {}),
        });
        for (const session of page.data) {
          if (session.parentID !== parent || session.time.created < created)
            continue;
          const scope = workerScope(session.metadata);
          if (
            typeof scope?.runID === "string" &&
            scope.runID !== "" &&
            scope.runID !== runID
          )
            continue;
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
      } while (typeof cursor === "string" && cursor !== "");
    }
    return [...selected.values()];
  }

  private async assertHostedWorker(sessionID: string, runID: string) {
    const session = await this.ctx.session.get({ sessionID });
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

  async hostedTree(sessionID: string, runID: string) {
    await this.assertHostedWorker(sessionID, runID);
    const children = await this.localTree(sessionID, runID);
    const result = await this.refreshRemoteWorkers(children, runID);
    return {
      workers: [...children, ...result.descendants],
      unreachable: result.unreachable,
    };
  }

  async controlHostedWorker(input: {
    sessionID: string;
    runID: string;
    action: "hold" | "resume";
    notice?: string;
  }) {
    await this.assertHostedWorker(input.sessionID, input.runID);
    if (input.action === "resume") {
      const prior = await this.deps.store.workerHold(input.sessionID);
      const children = await this.localTree(input.sessionID, input.runID);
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

  async refreshRemoteProgress(run: RunRecord) {
    return this.refreshRemoteWorkers(
      await this.deps.store.listWorkers(run.id),
      run.id,
    );
  }

  private async refreshRemoteWorkers(
    workers: readonly WorkerRecord[],
    runID: string,
  ) {
    const remote = workers.flatMap((worker) =>
      worker.host && worker.state !== "removed" && worker.state !== "lost"
        ? [{ worker, host: worker.host }]
        : [],
    );
    const results = await Promise.allSettled(
      remote.map(async ({ worker, host }) => {
        const client = this.remoteClient(worker);
        const session = await client.session.get({ sessionID: worker.id });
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
            this.remoteLocation(worker),
          );
        const records = isRecord(tree) ? tree["workers"] : undefined;
        const unreachable = isRecord(tree) ? tree["unreachable"] : undefined;
        if (
          !Array.isArray(records) ||
          !records.every(isWorkerRecord) ||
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
    const isRunning = (worker: WorkerRecord) =>
      worker.state === "running" ||
      worker.state === "pending" ||
      worker.state === "placed";
    const targets = (
      await this.localTree(run.sessionID, run.id, run.created)
    ).filter((worker) =>
      run.status === "complete"
        ? Boolean(worker.host) || isRunning(worker)
        : isRunning(worker),
    );
    const results = await Promise.allSettled(
      targets.map(async (worker): Promise<readonly string[]> => {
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
        const jobs = await client.experimental.job.list({
          sessionID: worker.id,
          descendants: true,
          status: "running",
        });
        await Promise.all(
          jobs.map((job) => client.experimental.job.cancel({ id: job.id })),
        );
        return [];
      }),
    );
    return results.flatMap((result, index) => {
      if (result.status !== "rejected") return result.value;
      const target = targets[index];
      return target === undefined
        ? []
        : [`${target.id}: ${errorText(result.reason)}`];
    });
  }

  private async haltWorkers(workers: readonly WorkerRecord[], notice: string) {
    const results = await Promise.allSettled(
      workers.map((worker) => this.haltWorker(worker, notice)),
    );
    return results.flatMap((result, index) => {
      if (result.status !== "rejected") return result.value;
      const worker = workers[index];
      return worker === undefined
        ? []
        : [`${worker.id}: ${errorText(result.reason)}`];
    });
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
      const jobs = await client.experimental.job.list({
        sessionID: worker.id,
        descendants: true,
        status: "running",
      });
      await Promise.all(
        jobs.map((job) => client.experimental.job.cancel({ id: job.id })),
      );
      return failures;
    } catch (error) {
      // A cold or unavailable broker must not prevent a best-effort direct interrupt; it still cannot confirm the hold.
      await client.session
        .interrupt({ sessionID: worker.id, resume: false })
        .catch(() => undefined);
      throw error;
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
        }).catch(() => {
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
      const transcript = () =>
        client.session.context({ sessionID: worker.id }) as Promise<
          readonly TranscriptMessage[]
        >;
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
          if (!latest || latest.state === "removed" || latest.state === "lost")
            break;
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
          }).catch(() => undefined);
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
      worker.state === "removed" ||
      worker.state === "lost"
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
      ...(typeof diagnostic === "string" && diagnostic !== ""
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
    const settled = event && SETTLED_STATES[event.type];
    const origin = round
      ? { key: round.id, created: round.created, state: round.state }
      : event && settled
        ? { key: event.id, created: event.created, state: settled }
        : undefined;
    if (origin === undefined || origin.key === "") return;
    const { key, state } = origin;
    const current = await this.deps.store.getWorker(worker.runID, worker.id);
    if (
      !current ||
      current.relayed?.includes(key) === true ||
      current.state === "removed" ||
      current.state === "lost"
    )
      return;
    if (
      round &&
      current.relayedThrough !== undefined &&
      round.created <= current.relayedThrough
    )
      return;
    const error = event?.data.error ?? round?.error;
    const rejectionFailure =
      state === "failed"
        ? await this.recordRejection(current, error)
        : undefined;
    const diagnostics = [transcriptFailure, rejectionFailure].filter(
      (note) => note !== undefined,
    );
    const reply = round ? round.reply : lastReply(messages);
    const failure =
      typeof error?.message === "string" && error.message !== ""
        ? `\n(The round ended with an error: ${error.message})`
        : "";
    const report =
      typeof transcriptFailure === "string" && transcriptFailure !== ""
        ? "(The worker transcript is unavailable.)"
        : reply || "(The worker ended without a reply.)";
    await this.ctx.session.synthetic({
      sessionID: current.parentID,
      id: relayMessageID(
        origin.created,
        `${current.runID}:${current.id}:${key}`,
      ),
      text: [
        `<pstack-worker-result session="${current.id}"${current.host ? ` host="${current.host.name}"` : ""} state="${state}">`,
        `${report}${failure}`,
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

  /**
   * Removes the session and created checkout of a spawn an earlier process cut short before its brief. A failure keeps
   * the record as it was, so the next start retries instead of marking a half-removed spawn as removed. Each order
   * leaves a retry able to finish: a local record whose session is gone reads as lost, so its session goes last.
   */
  private async removeInterruptedSpawn(run: RunRecord, worker: WorkerRecord) {
    try {
      if (worker.host) {
        const client = this.remoteClient(worker);
        await client.session
          .remove({ sessionID: worker.id })
          .catch(ignoreSessionNotFound);
        if (
          worker.createdWorktree === true &&
          typeof worker.directory === "string" &&
          worker.directory !== "" &&
          typeof worker.projectID === "string" &&
          worker.projectID !== ""
        )
          await client.worktree.remove({
            projectID: worker.projectID,
            directory: worker.directory,
            force: false,
          });
      } else {
        if (
          worker.createdWorktree === true &&
          typeof worker.directory === "string" &&
          worker.directory !== ""
        ) {
          const owner = await getSessionIfFound(this.ctx, run.sessionID);
          if (owner)
            await this.removeWorktree(owner.projectID, {
              directory: worker.directory,
              created: true,
            });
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
    await this.setState(
      worker,
      "removed",
      "its spawn was interrupted before the brief",
    );
  }

  async reconcile(runs: readonly RunRecord[]) {
    for (const run of runs) {
      for (const worker of await this.deps.store.listWorkers(run.id)) {
        if (worker.host) {
          if (worker.state === "running" || worker.state === "idle")
            await this.watchRemote(worker);
          else if (worker.state === "pending" && worker.boot !== boot())
            await this.removeInterruptedSpawn(run, worker);
          continue;
        }
        if (
          worker.state !== "running" &&
          worker.state !== "pending" &&
          worker.state !== "placed"
        )
          continue;
        let session;
        try {
          session = await getSessionIfFound(this.ctx, worker.id);
        } catch (error) {
          console.warn(
            `pstack: could not inspect worker ${worker.id} during reconciliation`,
            error,
          );
          continue;
        }
        if (!session) {
          await this.setState(worker, "lost", "its session is gone");
          continue;
        }
        let messages: readonly TranscriptMessage[];
        try {
          messages = await this.ctx.session.context({ sessionID: worker.id });
        } catch (error) {
          if (isSessionNotFoundError(error)) {
            await this.setState(worker, "lost", "its session is gone");
            continue;
          }
          console.warn(
            `pstack: could not read worker ${worker.id} transcript during reconciliation`,
            error,
          );
          continue;
        }
        if (worker.state !== "running") {
          if (worker.boot !== boot())
            await this.removeInterruptedSpawn(run, worker);
          continue;
        }
        if (!worker.linked) await this.relayFinished(worker, messages);
        else {
          const round = finishedRound(messages);
          if (round) await this.settleLinked(worker, round.state, round.error);
        }
      }
    }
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
  if (
    typeof error.code === "string" &&
    error.code !== "" &&
    MODEL_REJECTION_CODES.has(error.code)
  )
    return true;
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
  if (!isSessionNotFoundError(error)) throw error;
};

const appendCleanupError = (primary: unknown, cleanupError: unknown) =>
  new Error(`${errorText(primary)} (${errorText(cleanupError)})`, {
    cause: primary,
  });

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
  if (typeof idle.id !== "string" || idle.id === "") return undefined;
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
