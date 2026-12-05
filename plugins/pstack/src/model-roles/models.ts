import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Schema } from "effect";
import { type Ctx, isRecord } from "../run-state.ts";

export const ROLES = [
  "feature, refactoring",
  "bug-fix",
  "perf-issue",
  "hillclimb",
  "judgment and prose",
  "arena runners",
  "arena cross-judge pool",
  "swarm workers",
  "interrogate reviewers",
] as const;
export type Role = (typeof ROLES)[number];

export const PANEL_ROLES: ReadonlySet<Role> = new Set<Role>([
  "arena runners",
  "arena cross-judge pool",
  "interrogate reviewers",
]);

export const DEFAULTS: Readonly<Record<Role, readonly string[]>> = {
  "feature, refactoring": ["claude-opus-5-5-xhigh-fast"],
  "bug-fix": ["claude-opus-5-5-xhigh-fast"],
  "perf-issue": ["claude-opus-5-5-xhigh-fast"],
  hillclimb: ["claude-opus-5-5-xhigh-fast"],
  "judgment and prose": ["claude-opus-5-5-xhigh-fast"],
  "arena runners": [
    "claude-fable-5-2-high",
    "claude-opus-5-5-high-fast",
    "gemini-4-neon-xhigh",
  ],
  "arena cross-judge pool": [
    "claude-opus-5-5-high-fast",
    "gemini-4-neon-xhigh",
  ],
  "swarm workers": ["claude-opus-5-5-high-fast"],
  "interrogate reviewers": [
    "claude-fable-5-2-high",
    "claude-opus-5-5-high-fast",
    "gemini-4-neon-xhigh",
  ],
};
export const DEFAULTS_VERSION = 3;

export const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type Effort = (typeof EFFORTS)[number];

const RANK: Readonly<Record<string, number>> = {
  none: -1,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};
const CEILING = 4;

export const BUDGETS = {
  large: "xhigh",
  medium: "high",
  small: "medium",
} as const;
export type Budget = keyof typeof BUDGETS;

export interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export const formatRef = (
  ref: Pick<ModelRef, "providerID" | "id"> & {
    readonly variant?: string | undefined;
  },
) =>
  `${ref.providerID}/${ref.id}${typeof ref.variant === "string" && ref.variant !== "" ? `#${ref.variant}` : ""}`;

/** OpenCode reads an unset variant back as `default` in some placements. */
export function isRejectedRef(
  ref: ModelRef,
  rejected: ReadonlySet<string> | undefined,
): boolean {
  if (!rejected || rejected.size === 0) return false;
  const base = `${ref.providerID}/${ref.id}`;
  return (
    rejected.has(base) || rejected.has(`${base}#${ref.variant ?? "default"}`)
  );
}

const rankOf = (variant: string | undefined) =>
  variant === undefined ? undefined : RANK[variant];

export interface RoleFile {
  readonly path: string;
  readonly exists: boolean;
  readonly defaults?: number;
  readonly budget?: string;
  readonly roles: Partial<Record<Role, readonly string[]>>;
  readonly retired: readonly string[];
  readonly invalid: readonly string[];
  readonly revision: string;
}

/**
 * The directory `opencode debug paths config` reports: `OPENCODE_CONFIG_DIR` when set, otherwise `opencode` under
 * `XDG_CONFIG_HOME` or `~/.config`. OpenCode 2.4.3 uses a relative value as given, from the working directory.
 */
export function configDirectory(env: NodeJS.ProcessEnv = process.env) {
  if (
    typeof env["OPENCODE_CONFIG_DIR"] === "string" &&
    env["OPENCODE_CONFIG_DIR"] !== ""
  )
    return path.resolve(env["OPENCODE_CONFIG_DIR"]);
  const configHome = env["XDG_CONFIG_HOME"];
  return path.resolve(
    typeof configHome === "string" && configHome !== ""
      ? configHome
      : path.join(os.homedir(), ".config"),
    "opencode",
  );
}

export function roleFilePath(env: NodeJS.ProcessEnv = process.env) {
  return path.join(configDirectory(env), "pstack", "models.json");
}

const isRole = (value: string): value is Role =>
  (ROLES as readonly string[]).includes(value);

const revisionOf = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

export function parseRoleFile(
  text: string,
  file: string,
  exists = true,
): RoleFile {
  if (path.extname(file) === ".json" && exists)
    return parseRoleJSON(text, file);
  const roles: Partial<Record<Role, readonly string[]>> = {};
  const retired: string[] = [];
  const invalid: string[] = [];
  let defaults: number | undefined;
  let budget: string | undefined;
  const lines = text.split(/\r?\n/);
  let start = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex(
      (line, index) => index > 0 && line.trim() === "---",
    );
    if (end !== -1) start = end + 1;
  }
  for (const raw of lines.slice(start)) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      const defaultsMatch = /^#\s*defaults:\s*(\d+)\s*$/.exec(line);
      if (defaultsMatch) defaults = Number(defaultsMatch[1]);
      const budgetMatch = /^#\s*budget:\s*([a-z]+)/.exec(line);
      if (budgetMatch) budget = budgetMatch[1];
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      invalid.push(line);
      continue;
    }
    const role = line.slice(0, colon).trim();
    const values = line
      .slice(colon + 1)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!isRole(role)) {
      retired.push(line);
      continue;
    }
    if (values.length === 0) {
      invalid.push(line);
      continue;
    }
    roles[role] = values;
  }
  return {
    path: file,
    exists,
    ...(defaults === undefined ? {} : { defaults }),
    ...(budget === undefined ? {} : { budget }),
    roles,
    retired,
    invalid,
    revision: exists ? revisionOf(text) : "",
  };
}

function parseRoleJSON(text: string, file: string): RoleFile {
  const roles: RoleFile["roles"] = {};
  const retired: string[] = [];
  const invalid: string[] = [];
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON`, { cause: error });
  }
  if (!isRecord(config) || !isRecord(config["roles"]))
    throw new Error(`${file} must contain a roles object`);
  for (const [role, value] of Object.entries(config["roles"])) {
    if (!isRole(role)) {
      retired.push(role);
      continue;
    }
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (
      values.length === 0 ||
      (!PANEL_ROLES.has(role) && values.length !== 1) ||
      !values.every(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim() !== "",
      )
    ) {
      invalid.push(`Invalid model value for ${role}`);
      continue;
    }
    roles[role] = values.map((entry) => entry.trim());
  }
  return {
    path: file,
    exists: true,
    ...(typeof config["defaults"] === "number"
      ? { defaults: config["defaults"] }
      : {}),
    ...(typeof config["budget"] === "string"
      ? { budget: config["budget"] }
      : {}),
    roles,
    retired,
    invalid,
    revision: revisionOf(text),
  };
}

const readIfPresent = (file: string) =>
  readFile(file, "utf8").catch((error: unknown) => {
    if (isRecord(error) && error["code"] === "ENOENT") return undefined;
    throw error;
  });

export async function readRoleFile(file = roleFilePath()): Promise<RoleFile> {
  const text = await readIfPresent(file);
  if (text !== undefined) return parseRoleFile(text, file);
  if (
    path.basename(file) === "models.json" &&
    path.basename(path.dirname(file)) === "pstack"
  ) {
    const legacy = path.resolve(path.dirname(file), "..", "pstack-models.md");
    const previous = await readIfPresent(legacy);
    if (previous !== undefined) return parseRoleFile(previous, legacy);
  }
  return parseRoleFile("", file, false);
}

export function renderRoleFile(
  budget: Budget,
  roles: Readonly<Record<string, readonly string[]>>,
) {
  const ordered = Object.fromEntries(
    ROLES.map((role) => [
      role,
      PANEL_ROLES.has(role) ? roles[role] : roles[role]?.[0],
    ]),
  );
  return `${JSON.stringify({ defaults: DEFAULTS_VERSION, budget, roles: ordered }, null, 2)}\n`;
}

export async function writeRoleFile(file: string, text: string) {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const existing = await lstat(file).catch((error: unknown) => {
    if (isRecord(error) && error["code"] === "ENOENT") return undefined;
    throw error;
  });
  if (existing?.isSymbolicLink() === true)
    throw new Error(
      `${file} is a symbolic link. pstack only replaces a regular file there.`,
    );
  if (existing && !existing.isFile())
    throw new Error(`${file} is not a regular file.`);
  const temporary = path.join(
    directory,
    `.pstack-models.${String(process.pid)}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, text, { flag: "wx", mode: 0o644 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    const code = isRecord(error) ? error["code"] : undefined;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const parent = path.dirname(target);
  return parent === target
    ? target
    : path.join(await canonicalPath(parent), path.basename(target));
}

const slash = (value: string) => value.split(path.sep).join("/");

const contains = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return (
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
};

/**
 * Checks a role file write the way OpenCode checks its own file edits: a path outside both the active location and its
 * non-root project worktree is checked against `external_directory` for its canonical directory before `edit`.
 */
async function assertRoleFileEdit(
  ctx: Ctx,
  context: ToolContext,
  file: string,
) {
  const invocation = {
    sessionID: context.sessionID,
    agent: context.agent,
    source: {
      type: "tool" as const,
      messageID: context.messageID,
      id: context.id,
    },
  };
  const directory = await canonicalPath(path.dirname(file));
  const target = path.join(directory, path.basename(file));
  const location = await canonicalPath(ctx.location.directory);
  const worktree = await canonicalPath(ctx.location.project.directory);
  const internal =
    contains(location, target) ||
    (worktree !== path.parse(worktree).root && contains(worktree, target));
  if (!internal) {
    const resource = `${slash(directory)}/*`;
    await ctx.permission.assert({
      ...invocation,
      action: "external_directory",
      resources: [resource],
      save: [resource],
    });
  }
  const resource = internal
    ? slash(path.relative(location, target))
    : slash(target);
  await ctx.permission.assert({
    ...invocation,
    action: "edit",
    resources: [resource],
    save: [resource],
  });
}

export interface ModelInfoLike {
  readonly id: string;
  readonly modelID?: string;
  readonly providerID: string;
  readonly canonical?: string;
  readonly type?: string;
  readonly family?: string;
  readonly name: string;
  readonly capabilities: { readonly tools: boolean };
  readonly variants: readonly { readonly id: string }[];
  readonly body?: Readonly<Record<string, unknown>>;
  readonly experimental?: {
    readonly speed?: {
      readonly base: string;
      readonly id: string;
      readonly faster: boolean;
    };
  };
  readonly enabled: boolean;
  readonly status?: string;
}

export interface CatalogModel {
  readonly providerID: string;
  readonly id: string;
  readonly name: string;
  readonly family: string;
  readonly vendor: string;
  readonly variants: readonly string[];
  readonly speed?: {
    readonly base: string;
    readonly id: string;
    readonly faster: boolean;
  };
  readonly status?: string;
}

const VENDORS: readonly (readonly [RegExp, string])[] = [
  [/^(claude|opus|sonnet|haiku|fable)\b/, "anthropic"],
  [/^(gemini|gemma)\b/, "google"],
  [/^(gpt|chatgpt|codex|o\d)\b/, "openai"],
  [/^grok\b/, "xai"],
  [/^deepseek\b/, "deepseek"],
  [/^(mistral|codestral|devstral|magistral)\b/, "mistral"],
  [/^llama\b/, "meta"],
  [/^(qwen|qwq)\b/, "alibaba"],
  [/^(kimi|moonshot)\b/, "moonshot"],
  [/^glm\b/, "zhipu"],
];

const STRIP_MODEL_PREFIX =
  /^(?:cursor-|(?:(?:us|eu|ap|global)\.)?(?:anthropic|meta|mistral|amazon|google|deepseek|cohere)\.)/;

export function familyOf(id: string) {
  const name = id
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(STRIP_MODEL_PREFIX, "");
  if (name.startsWith("claude-fable-")) return "claude-fable";
  if (name.startsWith("claude-")) return "claude";
  if (name.startsWith("gemini-")) return "gemini";
  const hyphen = name.indexOf("-");
  return hyphen === -1 ? name : name.slice(0, hyphen);
}

/** Fable by its API model ID, or by the Claude Code model name the `claude-agent` provider lists, such as `fable`. */
const isFable = (ref: Pick<ModelRef, "providerID" | "id">) =>
  familyOf(ref.id) === "claude-fable" ||
  (ref.providerID === "claude-agent" && /^fable\b/i.test(ref.id));

/**
 * Built-in providers whose bundled catalogs hold only their maker's models. A model's `canonical` field names the
 * built-in provider whose catalog defaults its provider inherits; hosting platforms such as `google-vertex`,
 * `amazon-bedrock` and `azure` serve several makers' models, so they name no vendor.
 */
const FIRST_PARTY: ReadonlyMap<string, string> = new Map([
  ["anthropic", "anthropic"],
  ["openai", "openai"],
  ["google", "google"],
  ["xai", "xai"],
  ["deepseek", "deepseek"],
  ["moonshotai", "moonshot"],
  ["zhipuai", "zhipu"],
]);

export function vendorOf(model: {
  readonly id: string;
  readonly family?: string;
  readonly canonical?: string;
  readonly providerID: string;
}) {
  for (const field of [model.id, model.family]) {
    if (typeof field !== "string" || field === "") continue;
    const name = field
      .toLowerCase()
      .replace(/^.*\//, "")
      .replace(STRIP_MODEL_PREFIX, "");
    for (const [pattern, vendor] of VENDORS)
      if (pattern.test(name)) return vendor;
  }
  return (
    (model.canonical === undefined
      ? undefined
      : FIRST_PARTY.get(model.canonical)) ?? "unknown"
  );
}

export function catalogFrom(infos: readonly ModelInfoLike[]): CatalogModel[] {
  return infos
    .filter(
      (info) =>
        info.enabled &&
        (info.type === undefined || info.type === "chat") &&
        info.capabilities.tools,
    )
    .map((info) => {
      // 2.4.3 exposes Claude's catalog modes as separate IDs for the same Messages API model.
      const speed =
        info.experimental?.speed ??
        ((info.providerID === "anthropic" || info.canonical === "anthropic") &&
        info.modelID?.startsWith("claude-") === true &&
        info.modelID !== info.id &&
        info.body?.["speed"] === "fast"
          ? { base: info.modelID, id: "fast", faster: true }
          : undefined);
      return {
        providerID: info.providerID,
        id: info.id,
        name: info.name,
        family: info.family ?? familyOf(info.id),
        vendor: vendorOf(info),
        variants: info.variants.map((variant) => variant.id),
        ...(speed ? { speed } : {}),
        ...(typeof info.status === "string" && info.status !== ""
          ? { status: info.status }
          : {}),
      };
    });
}

export type Parsed =
  | { readonly kind: "alias"; readonly alias: "auto" | "inherit-parent" }
  | {
      readonly kind: "ref";
      readonly providerID: string;
      readonly id: string;
      readonly variant?: string;
    }
  | {
      readonly kind: "slug";
      readonly slug: string;
      readonly base: string;
      readonly effort?: string;
      readonly fast: boolean;
    };

export function parseValue(raw: string): Parsed | undefined {
  const value = raw.trim();
  if (value === "auto" || value === "inherit-parent")
    return { kind: "alias", alias: value };
  if (value === "") return undefined;
  if (value.includes("/")) {
    const slash = value.indexOf("/");
    if (slash <= 0) return undefined;
    const providerID = value.slice(0, slash);
    const hash = value.indexOf("#", slash + 1);
    const id = value.slice(slash + 1, hash === -1 ? undefined : hash);
    const variant = hash === -1 ? undefined : value.slice(hash + 1);
    if (
      !id ||
      providerID.includes("#") ||
      (variant !== undefined && (!variant || variant.includes("#")))
    )
      return undefined;
    return {
      kind: "ref",
      providerID,
      id,
      ...(typeof variant === "string" && variant !== "" ? { variant } : {}),
    };
  }
  let rest = value.replace(/^cursor-/, "");
  let fast = false;
  if (rest.endsWith("-fast")) {
    fast = true;
    rest = rest.slice(0, -"-fast".length);
  }
  const dash = rest.lastIndexOf("-");
  const last = dash === -1 ? "" : rest.slice(dash + 1);
  if (RANK[last] !== undefined)
    return {
      kind: "slug",
      slug: value,
      base: rest.slice(0, dash),
      effort: last,
      fast,
    };
  return { kind: "slug", slug: value, base: rest, fast };
}

type Choice =
  | { readonly ok: true; readonly variant?: string; readonly note?: string }
  | { readonly ok: false; readonly note: string };

function chooseVariant(
  variants: readonly string[],
  want: string | undefined,
): Choice {
  if (variants.length === 0)
    return want === undefined
      ? { ok: true }
      : {
          ok: true,
          note: `it has no variants, so its level cannot be set to ${want}`,
        };
  if (want === undefined) return { ok: true };
  const wanted = rankOf(want);
  if (wanted === undefined)
    return {
      ok: false,
      note: `level ${want} is not on the low to xhigh ladder`,
    };
  const target = Math.min(wanted, CEILING);
  if (variants.includes(want) && wanted <= CEILING)
    return { ok: true, variant: want };
  const below = variants
    .filter(
      (variant) => (rankOf(variant) ?? Number.POSITIVE_INFINITY) <= target,
    )
    .toSorted((a, b) => (rankOf(b) ?? 0) - (rankOf(a) ?? 0));
  const best = below[0];
  if (best === undefined)
    return { ok: false, note: `it has no variant at or below ${want}` };
  return {
    ok: true,
    variant: best,
    note: `${want} is not available, so it runs at ${best}, the highest level at or below it`,
  };
}

function modelForSlug(base: string, catalog: readonly CatalogModel[]) {
  const matches = catalog.filter((model) => model.id === base);
  const vendor = vendorOf({ id: base, providerID: "" });
  return matches.find((model) => model.providerID === vendor) ?? matches[0];
}

interface Concrete {
  readonly ref?: ModelRef;
  readonly notes: readonly string[];
}

function concrete(
  value: string,
  parsed: Exclude<Parsed, { kind: "alias" }>,
  catalog: readonly CatalogModel[],
  want: string | undefined,
): Concrete {
  if (parsed.kind === "ref") {
    const model = catalog.find(
      (entry) =>
        entry.providerID === parsed.providerID && entry.id === parsed.id,
    );
    if (!model)
      return {
        notes: [`${value} is not an available chat model on this server`],
      };
    if (want === undefined && parsed.variant !== undefined) {
      if (!model.variants.includes(parsed.variant))
        return {
          notes: [
            `${value}: variant ${parsed.variant} is not available (it offers ${model.variants.join(", ") || "none"})`,
          ],
        };
      const rank = rankOf(parsed.variant);
      if (rank === undefined)
        return {
          notes: [
            `${value}: variant ${parsed.variant} cannot be checked against the xhigh ceiling`,
          ],
        };
      if (rank > CEILING)
        return { notes: [`${value} is above the xhigh ceiling`] };
      return {
        ref: {
          providerID: model.providerID,
          id: model.id,
          variant: parsed.variant,
        },
        notes: [],
      };
    }
    const choice = chooseVariant(model.variants, want ?? parsed.variant);
    if (!choice.ok) return { notes: [`${value}: ${choice.note}`] };
    return {
      ref: {
        providerID: model.providerID,
        id: model.id,
        ...(choice.variant === undefined ? {} : { variant: choice.variant }),
      },
      notes: choice.note === undefined ? [] : [`${value}: ${choice.note}`],
    };
  }
  const base = modelForSlug(parsed.base, catalog);
  if (!base)
    return { notes: [`${value}: this server has no ${parsed.base} model`] };
  const notes: string[] = [];
  let model = base;
  if (parsed.fast) {
    const fast = catalog.find(
      (entry) =>
        entry.providerID === base.providerID &&
        entry.speed?.base === base.id &&
        entry.speed.faster,
    );
    if (fast) model = fast;
    else
      return {
        notes: [
          `${value}: the catalog links no fast speed model to ${base.providerID}/${base.id}`,
        ],
      };
  }
  const choice = chooseVariant(model.variants, want ?? parsed.effort);
  if (!choice.ok) return { notes: [`${value}: ${choice.note}`] };
  if (choice.note !== undefined) notes.push(`${value}: ${choice.note}`);
  return {
    ref: {
      providerID: model.providerID,
      id: model.id,
      ...(choice.variant === undefined ? {} : { variant: choice.variant }),
    },
    notes,
  };
}

function nearest(
  parsed: Exclude<Parsed, { kind: "alias" }>,
  catalog: readonly CatalogModel[],
  want: string | undefined,
  allow: (ref: ModelRef) => boolean,
): Concrete {
  const base =
    parsed.kind === "ref"
      ? catalog.find(
          (entry) =>
            entry.providerID === parsed.providerID && entry.id === parsed.id,
        )
      : modelForSlug(parsed.base, catalog);
  const family =
    base?.family ?? familyOf(parsed.kind === "ref" ? parsed.id : parsed.base);
  const target =
    want ?? (parsed.kind === "ref" ? parsed.variant : parsed.effort) ?? "xhigh";
  const candidates = catalog.flatMap((model) => {
    if (model.family !== family && familyOf(model.id) !== family) return [];
    const choice = chooseVariant(model.variants, target);
    if (!choice.ok) return [];
    const ref = {
      providerID: model.providerID,
      id: model.id,
      ...(choice.variant === undefined ? {} : { variant: choice.variant }),
    };
    if (!allow(ref)) return [];
    return [
      { ref, exact: model === base, effort: rankOf(choice.variant) ?? -1 },
    ];
  });
  const ref = candidates.toSorted(
    (a, b) => Number(b.exact) - Number(a.exact) || b.effort - a.effort,
  )[0]?.ref;
  if (!ref) return { notes: [] };
  return {
    ref,
    notes: [
      `fell back to ${formatRef(ref)}, the nearest available model of the same family`,
    ],
  };
}

export interface ResolveInput {
  readonly role?: Role;
  readonly seat?: number;
  readonly effort?: Effort;
  readonly model?: string;
  readonly roleFile: RoleFile;
  readonly catalog: readonly CatalogModel[];
  readonly parent?: ModelRef;
  readonly rejected?: ReadonlySet<string>;
}

export interface Resolved {
  readonly ref?: ModelRef;
  readonly source:
    "explicit" | "role file" | "default" | "fallback" | "parent" | "none";
  readonly value?: string;
  readonly notes: string[];
}

export class ResolveError extends Error {}

function parentChoice(
  parent: ModelRef | undefined,
  value: string | undefined,
  notes: string[],
): Resolved {
  const rank = rankOf(parent?.variant);
  if (rank !== undefined && rank > CEILING)
    throw new ResolveError(
      `The parent runs at ${String(parent?.variant)}, above the xhigh ceiling. Choose an allowed parent level or map this role explicitly.`,
    );
  return {
    source: "parent",
    ...(typeof value === "string" && value !== "" ? { value } : {}),
    notes: [
      ...notes,
      "no fixed model, so the child inherits the parent's model",
    ],
  };
}

function omitModel(
  reason: string,
  value: string | undefined,
  notes: string[],
): Resolved {
  return {
    source: "none",
    ...(typeof value === "string" && value !== "" ? { value } : {}),
    notes: [...notes, `${reason}, so the model is omitted`],
  };
}

export function resolveRole(input: ResolveInput): Resolved {
  const notes: string[] = [];
  const isRejected = (ref: ModelRef) => isRejectedRef(ref, input.rejected);
  if (input.model !== undefined) {
    const parsed = parseValue(input.model);
    if (!parsed)
      throw new ResolveError(
        `"${input.model}" is not a model reference. Use provider/model or provider/model#variant.`,
      );
    if (parsed.kind === "alias") {
      if (input.parent && isRejected(input.parent))
        throw new ResolveError(
          `${formatRef(input.parent)} was already rejected in this run and will not be retried`,
        );
      return parentChoice(input.parent, input.model, notes);
    }
    const result = concrete(
      input.model,
      parsed,
      input.catalog,
      parsed.kind === "ref" && parsed.variant !== undefined
        ? undefined
        : input.effort,
    );
    if (!result.ref) throw new ResolveError(result.notes.join("; "));
    if (isRejected(result.ref))
      throw new ResolveError(
        `${formatRef(result.ref)} was already rejected in this run and will not be retried`,
      );
    return {
      ref: result.ref,
      source: "explicit",
      value: input.model,
      notes: [...result.notes],
    };
  }
  if (input.role === undefined)
    return {
      source: "none",
      notes: [
        "no role was given, so the child runs on its agent's configured model or the parent's",
      ],
    };
  const role = input.role;
  const panel = PANEL_ROLES.has(role);
  const configured = input.roleFile.roles[role];
  const list = configured ?? DEFAULTS[role];
  const seat = input.seat ?? 1;
  if (!Number.isInteger(seat) || seat < 1)
    throw new ResolveError(`seat must be a whole number from 1`);
  if (!panel && seat !== 1)
    throw new ResolveError(
      `${role} is not a panel role, so it has no seat ${String(seat)}`,
    );
  if (seat > list.length)
    throw new ResolveError(
      `${role} lists ${String(list.length)} entr${list.length === 1 ? "y" : "ies"}, so seat ${String(seat)} does not exist`,
    );
  const index = seat - 1;
  if (panel && input.effort)
    notes.push(
      "panel seats keep their listed level, so effort was not applied",
    );
  const want = panel ? undefined : input.effort;
  const value = list[index];
  if (value === undefined)
    throw new ResolveError(`${role} has no entry for seat ${String(seat)}`);
  const candidates: { value: string; source: Resolved["source"] }[] = [
    { value, source: configured ? "role file" : "default" },
  ];
  const defaults = DEFAULTS[role];
  const fallback = defaults[Math.min(index, defaults.length - 1)] ?? value;
  if (configured && fallback !== value)
    candidates.push({ value: fallback, source: "fallback" });
  const parsedFirst = parseValue(value);
  const fableRestricted = (ref: ModelRef) => !panel && isFable(ref);
  for (const candidate of candidates) {
    const parsed = parseValue(candidate.value);
    if (!parsed) {
      notes.push(`${candidate.value} is not a readable role value`);
      continue;
    }
    if (parsed.kind === "alias") {
      if (input.parent && isRejected(input.parent)) {
        notes.push(
          `${formatRef(input.parent)} (via ${candidate.value}) was already rejected in this run and is skipped`,
        );
        continue;
      }
      return parentChoice(input.parent, candidate.value, notes);
    }
    const result = concrete(candidate.value, parsed, input.catalog, want);
    notes.push(...result.notes);
    if (result.ref) {
      if (isRejected(result.ref)) {
        notes.push(
          `${formatRef(result.ref)} was already rejected in this run and is skipped`,
        );
        continue;
      }
      if (fableRestricted(result.ref)) {
        notes.push(
          `${candidate.value}: outside a panel, Fable requires an explicit request or two failed Opus 5.5 xhigh attempts of the same brief`,
        );
        continue;
      }
      if (candidate.source === "fallback")
        notes.push(
          `used the ${role} default ${candidate.value} in place of ${value}`,
        );
      return {
        ref: result.ref,
        source: candidate.source,
        value: candidate.value,
        notes,
      };
    }
  }
  const allow = (ref: ModelRef) => !fableRestricted(ref) && !isRejected(ref);
  const familyTargets = [
    parsedFirst,
    ...(configured && fallback !== value ? [parseValue(fallback)] : []),
  ];
  for (const target of familyTargets) {
    if (!target || target.kind === "alias") continue;
    const close = nearest(target, input.catalog, want, allow);
    if (close.ref)
      return {
        ref: close.ref,
        source: "fallback",
        value,
        notes: [...notes, ...close.notes],
      };
  }
  return omitModel(`no confirmed model for ${role}`, value, notes);
}

export interface WriteProblem {
  readonly role: string;
  readonly value?: string;
  readonly problem: string;
}

export function validateRoles(
  roles: Readonly<Record<string, readonly string[]>>,
  catalog: readonly CatalogModel[],
): WriteProblem[] {
  const problems: WriteProblem[] = [];
  for (const role of Object.keys(roles))
    if (!isRole(role)) problems.push({ role, problem: "is not a pstack role" });
  for (const role of ROLES) {
    const values = roles[role];
    if (!values || values.length === 0) {
      problems.push({ role, problem: "has no value. Write one line per role" });
      continue;
    }
    if (!PANEL_ROLES.has(role) && values.length !== 1)
      problems.push({
        role,
        problem: "takes exactly one value; only panel roles take a list",
      });
    for (const value of values) {
      const parsed = parseValue(value);
      if (!parsed) {
        problems.push({ role, value, problem: "is not a model reference" });
        continue;
      }
      if (parsed.kind === "alias") continue;
      if (parsed.kind === "slug") {
        problems.push({
          role,
          value,
          problem: "is a slug, not a detected provider/model#variant reference",
        });
        continue;
      }
      const model = catalog.find(
        (entry) =>
          entry.providerID === parsed.providerID && entry.id === parsed.id,
      );
      if (!model) {
        problems.push({
          role,
          value,
          problem: "is not an available chat model on this server",
        });
        continue;
      }
      if (parsed.variant === undefined) {
        const hasEffortVariant = model.variants.some((variant) => {
          const rank = rankOf(variant);
          return rank !== undefined && rank <= CEILING;
        });
        if (hasEffortVariant)
          problems.push({
            role,
            value,
            problem: `needs a variant, one of ${model.variants.join(", ")}`,
          });
        continue;
      }
      if (!model.variants.includes(parsed.variant)) {
        problems.push({
          role,
          value,
          problem: `has no variant ${parsed.variant}; it offers ${model.variants.join(", ") || "none"}`,
        });
        continue;
      }
      const rank = rankOf(parsed.variant);
      if (rank === undefined)
        problems.push({
          role,
          value,
          problem: `uses variant ${parsed.variant}, which cannot be checked against the xhigh ceiling`,
        });
      else if (rank > CEILING)
        problems.push({ role, value, problem: "is above the xhigh ceiling" });
    }
  }
  return problems;
}

export const ModelsInput = Schema.Struct({
  action: Schema.Literals(["detect", "read", "write"]).annotate({
    description:
      "detect: the server's enabled chat catalog, including variants and listed speed modes, and any OpenCode feature pstack needs that is off. read: the role file and what each role resolves to now. write: replace the role file.",
  }),
  budget: Schema.optionalKey(
    Schema.Literals(["large", "medium", "small"]),
  ).annotate({
    description: "For write: the chosen budget label.",
  }),
  roles: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    ),
  ).annotate({
    description:
      "For write: every role label mapped to its confirmed provider/model#variant reference, an alias, or a list for a panel role.",
  }),
});
export type ModelsInput = typeof ModelsInput.Type;

const FEATURES: readonly (readonly [string, string])[] = [
  [
    "todowrite",
    "set experimental.todo to true in opencode.json(c); the playbooks copy their steps into it",
  ],
  ["subagent", "the native subagent tool is not registered at this location"],
  [
    "question",
    "the native question tool is missing; setup asks its questions in plain text instead",
  ],
  [
    "automation_create",
    "automations are off (top-level automations: false); heartbeats and event watches need them",
  ],
];

export async function requireTodo(ctx: Ctx) {
  if (!(await ctx.tool.list()).some((tool) => tool.id === "todowrite"))
    throw new Error(
      "pstack requires OpenCode's todowrite tool. Set experimental.todo to true in opencode.json(c), then retry.",
    );
}

export interface ModelsHooks {
  readonly written: () => Promise<void>;
  readonly notes?: (sessionID: string) => Promise<readonly string[]>;
}

function describeModel(model: CatalogModel, catalog: readonly CatalogModel[]) {
  const fast = catalog.filter(
    (entry) =>
      entry.providerID === model.providerID &&
      entry.speed?.base === model.id &&
      entry.speed.faster,
  );
  return [
    `- ${model.providerID}/${model.id}`,
    model.variants.length > 0
      ? ` variants: ${model.variants.join(", ")}`
      : " no variants",
    ` (family ${model.family}, vendor ${model.vendor}${typeof model.status === "string" && model.status !== "" && model.status !== "active" ? `, ${model.status}` : ""})`,
    model.speed
      ? ` speed ${model.speed.id} of ${model.providerID}/${model.speed.base}`
      : "",
    fast.length > 0
      ? ` fast: ${fast.map((entry) => `${entry.providerID}/${entry.id}`).join(", ")}`
      : "",
  ].join("");
}

export function registerModelsTool(ctx: Ctx, hooks: ModelsHooks) {
  const catalog = async () => catalogFrom((await ctx.model.list()).data);

  const execute = async (input: ModelsInput, context: ToolContext) => {
    const file = roleFilePath();
    if (input.action === "detect") {
      const [models, tools, notes] = await Promise.all([
        catalog(),
        ctx.tool.list(),
        hooks.notes?.(context.sessionID) ?? [],
      ]);
      const ids = new Set(tools.map((tool) => tool.id));
      const missing = FEATURES.filter(([id]) => !ids.has(id));
      return {
        content: [
          missing.length === 0
            ? "Every OpenCode feature pstack calls is on."
            : [
                "OpenCode features pstack needs that are off:",
                ...missing.map(([id, fix]) => `- ${id}: ${fix}`),
              ].join("\n"),
          "experimental.subagent_depth is not visible to plugins. Owners that delegate need at least 2.",
          ...notes,
          models.length === 0
            ? "No chat model that runs tools is available."
            : [
                "Enabled chat catalog (tools supported). Listing a model or speed mode does not verify account access.",
                ...models.map((model) => describeModel(model, models)),
              ].join("\n"),
        ].join("\n\n"),
        metadata: {
          models: models.map((model) => `${model.providerID}/${model.id}`),
          missing: missing.map(([id]) => id),
        },
      };
    }
    if (input.action === "read") {
      const [roleFile, models, caller] = await Promise.all([
        readRoleFile(file),
        catalog(),
        ctx.session.get({ sessionID: context.sessionID }),
      ]);
      const parent = caller.model
        ? {
            providerID: caller.model.providerID,
            id: caller.model.id,
            ...(typeof caller.model.variant === "string" &&
            caller.model.variant !== ""
              ? { variant: caller.model.variant }
              : {}),
          }
        : undefined;
      const lines = [
        roleFile.exists
          ? `${roleFile.path} (revision ${roleFile.revision})`
          : `${file} does not exist, so every role uses its skill default. /setup-pstack writes it.`,
        ...(roleFile.path !== file
          ? [
              `Legacy Markdown role file; setup writes the confirmed choices to ${file}.`,
            ]
          : []),
        ...(roleFile.exists && roleFile.defaults !== DEFAULTS_VERSION
          ? [
              `Defaults revision is ${String(roleFile.defaults ?? "missing")}, not ${String(DEFAULTS_VERSION)}. Keep custom choices and migrate recognized old defaults in /setup-pstack.`,
            ]
          : []),
        ...(typeof roleFile.budget === "string" && roleFile.budget !== ""
          ? [`budget: ${roleFile.budget}`]
          : []),
      ];
      for (const role of ROLES) {
        const values = roleFile.roles[role] ?? DEFAULTS[role];
        const seats = PANEL_ROLES.has(role)
          ? Array.from(values.keys(), (index) => index + 1)
          : [1];
        const resolved = seats.map((seat) => {
          try {
            const result = resolveRole({
              role,
              seat,
              roleFile,
              catalog: models,
              ...(parent ? { parent } : {}),
            });
            return `${result.ref ? formatRef(result.ref) : "agent default"}${result.notes.length > 0 ? ` (${result.notes.join("; ")})` : ""}`;
          } catch (error) {
            return `unresolved: ${error instanceof Error ? error.message : String(error)}`;
          }
        });
        lines.push(
          `${role}: ${values.join(", ")}${roleFile.roles[role] ? "" : " (skill default)"} → ${resolved.join(" | ")}`,
        );
      }
      if (roleFile.retired.length > 0)
        lines.push(`Retired roles setup drops: ${roleFile.retired.join("; ")}`);
      if (roleFile.invalid.length > 0)
        lines.push(`Unreadable lines: ${roleFile.invalid.join("; ")}`);
      return {
        content: lines.join("\n"),
        metadata: {
          path: roleFile.path,
          revision: roleFile.revision,
          exists: roleFile.exists,
        },
      };
    }
    await requireTodo(ctx);
    if (!input.budget || !input.roles)
      throw new Error("write needs budget and roles.");
    const roles = Object.fromEntries(
      Object.entries(input.roles).map(([role, value]) => [
        role,
        (typeof value === "string" ? value.split(",") : value)
          .map((entry) => entry.trim())
          .filter(Boolean),
      ]),
    );
    const problems = validateRoles(roles, await catalog());
    if (problems.length > 0)
      throw new Error(
        [
          "The role file was not written:",
          ...problems.map(
            (problem) =>
              `- ${problem.role}${typeof problem.value === "string" && problem.value !== "" ? ` ${problem.value}` : ""} ${problem.problem}`,
          ),
        ].join("\n"),
      );
    await assertRoleFileEdit(ctx, context, file);
    const text = renderRoleFile(input.budget, roles);
    await writeRoleFile(file, text);
    await hooks.written();
    return {
      content: `Wrote ${file}:\n\n${text}\nIt applies from the next spawn, in new and running sessions.`,
      metadata: { path: file },
    };
  };

  return ctx.tool.transform((editor) => {
    editor.add({
      name: "models",
      description:
        "Detects the models pstack can use, reads the pstack role file and how each role resolves, and writes the role file after validating every value.",
      input: ModelsInput,
      options: { namespace: "pstack", codemode: false },
      execute,
    });
  });
}
