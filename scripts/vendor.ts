#!/usr/bin/env node
/**
 * Vendors the pinned upstream pstack and Cursor Team Kit files into this package.
 *
 *   npm run vendor -- --fetch            clone the pinned commit, then refresh upstream/snapshot from it
 *   npm run vendor -- --from <checkout>  refresh upstream/snapshot from a checkout of the pinned commit
 *   npm run vendor                       rebuild the shipped tree from the snapshot and the substitution manifest
 *
 * upstream/snapshot holds the exact upstream bytes. Every difference from it is one of the ordered exact-match
 * substitutions in upstream/substitutions.yaml. Any Cursor runtime token left in a shipped file must be covered by an
 * explicit allow entry, so no difference from upstream is silent.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { format, resolveConfig } from "prettier";
import { parse } from "yaml";

export const ROOT = path.resolve(import.meta.dirname, "..");
const REVISIONS = path.join(ROOT, "upstream", "revisions.json");
const SUBSTITUTIONS = path.join(ROOT, "upstream", "substitutions.yaml");
const SNAPSHOT = path.join(ROOT, "upstream", "snapshot");

export type FileMode = "100644" | "100755";

export interface LayoutRule {
  readonly source: string;
  readonly destination?: string;
  readonly exclude?: string;
}

export interface FileEntry {
  source: string;
  blob: string;
  mode: FileMode;
  size: number;
  disposition?: "verbatim" | "adapted" | "excluded";
  destination?: string;
  rules?: string[];
  reason?: string;
}

export interface Revisions {
  schema: 1;
  upstream: {
    repository: string;
    commit: string;
    components: Record<
      string,
      { path: string; version: string; license: string; copyright: string }
    >;
    [key: string]: unknown;
  };
  [key: string]: unknown;
  layout: LayoutRule[];
  files: FileEntry[];
}

type Text = string | readonly string[];

export interface Rule {
  readonly id: string;
  readonly file: string;
  readonly find: Text;
  readonly replace: Text;
  readonly count: number;
  readonly spec: string;
  readonly why: string;
}

export type Allow =
  | {
      readonly file: string;
      readonly match: Text;
      readonly count: number;
      readonly why: string;
    }
  | { readonly file: string; readonly everything: true; readonly why: string };

export interface Token {
  readonly label: string;
  readonly pattern: string;
  readonly flags?: string;
  readonly extensions?: readonly string[];
}

export interface Substitutions {
  schema: 1;
  tokens: Token[];
  rules: Rule[];
  allow: Allow[];
}

export interface Output {
  readonly bytes: Uint8Array;
  readonly mode: FileMode;
}

export interface BuildResult {
  readonly outputs: Map<string, Output>;
  readonly files: FileEntry[];
  readonly problems: string[];
}

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".pdf",
  ".ico",
]);
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

export const blobSha = (bytes: Uint8Array) =>
  createHash("sha1")
    .update(`blob ${String(bytes.byteLength)}\0`)
    .update(bytes)
    .digest("hex");

export const joinText = (value: Text) =>
  typeof value === "string" ? value : value.join("\n");

export function occurrences(haystack: string, needle: string) {
  if (needle.length === 0) throw new Error("Cannot count an empty string");
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count++;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

export function place(source: string, layout: readonly LayoutRule[]) {
  for (const rule of layout) {
    const directory = rule.source.endsWith("/");
    if (directory ? !source.startsWith(rule.source) : source !== rule.source)
      continue;
    if (rule.exclude !== undefined) return { excluded: rule.exclude } as const;
    if (rule.destination === undefined)
      throw new Error(
        `Layout rule ${rule.source} has neither destination nor exclude`,
      );
    return {
      destination: directory
        ? rule.destination + source.slice(rule.source.length)
        : rule.destination,
    } as const;
  }
  throw new Error(`No layout rule places ${source}`);
}

function decode(bytes: Uint8Array, source: string) {
  if (BINARY_EXTENSIONS.has(path.extname(source).toLowerCase()))
    return undefined;
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

function lineAndColumn(text: string, index: number) {
  const before = text.slice(0, index);
  const line = before.split("\n").length;
  return `${String(line)}:${String(index - before.lastIndexOf("\n"))}`;
}

function mask(text: string, match: string) {
  const blank = match.replace(/[^\n]/g, " ");
  return text.split(match).join(blank);
}

export function applyRules(
  source: string,
  text: string,
  rules: readonly Rule[],
  problems: string[],
) {
  let current = text;
  for (const rule of rules) {
    const find = joinText(rule.find);
    const replace = joinText(rule.replace);
    const found = occurrences(current, find);
    if (found !== rule.count) {
      problems.push(
        `${source}: rule ${rule.id} expected ${String(rule.count)} match(es), found ${String(found)}`,
      );
      continue;
    }
    current = current.split(find).join(replace);
  }
  return current;
}

export function scan(
  destination: string,
  text: string,
  tokens: readonly Token[],
  allows: readonly Allow[],
) {
  const problems: string[] = [];
  const extension = path.extname(destination).toLowerCase();
  const compiled = tokens
    .filter(
      (token) =>
        token.extensions === undefined || token.extensions.includes(extension),
    )
    .map((token) => ({
      token,
      regex: new RegExp(token.pattern, `g${token.flags ?? ""}`),
    }));
  if (allows.some((allow) => "everything" in allow)) {
    if (allows.length > 1)
      problems.push(
        `${destination}: a file-wide allow entry must be the file's only allow entry`,
      );
    if (
      !compiled.some(({ regex }) =>
        new RegExp(regex.source, regex.flags).test(text),
      )
    )
      problems.push(
        `${destination}: file-wide allow entry covers a file with no tracked token`,
      );
    return problems;
  }
  let masked = text;
  for (const allow of allows) {
    if ("everything" in allow) continue;
    const match = joinText(allow.match);
    const found = occurrences(masked, match);
    if (found !== allow.count)
      problems.push(
        `${destination}: allow entry ${JSON.stringify(match)} expected ${String(allow.count)}, found ${String(found)}`,
      );
    if (
      !compiled.some(({ regex }) =>
        new RegExp(regex.source, regex.flags).test(match),
      )
    )
      problems.push(
        `${destination}: allow entry ${JSON.stringify(match)} contains no tracked token`,
      );
    masked = mask(masked, match);
  }
  for (const { token, regex } of compiled) {
    for (const hit of masked.matchAll(regex)) {
      const position = lineAndColumn(text, hit.index);
      const line = text.split("\n")[Number(position.split(":")[0]) - 1] ?? "";
      problems.push(
        `${destination}:${position}: unreviewed ${token.label} ${JSON.stringify(hit[0])} in ${JSON.stringify(line.trim().slice(0, 160))}`,
      );
    }
  }
  return problems;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === "string";

const isNumber = (value: unknown): value is number => typeof value === "number";

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);

const isText = (value: unknown): value is Text =>
  isString(value) || isStringArray(value);

const isArrayOf =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    Array.isArray(value) && value.every(check);

const optional =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === undefined || check(value);

const isOneOf =
  (...options: readonly unknown[]) =>
  (value: unknown): boolean =>
    options.includes(value);

const hasFields = (
  value: unknown,
  fields: Readonly<Record<string, (value: unknown) => boolean>>,
) =>
  isRecord(value) &&
  Object.entries(fields).every(([key, check]) => check(value[key]));

const isLayoutRule = (value: unknown): value is LayoutRule =>
  hasFields(value, {
    source: isString,
    destination: optional(isString),
    exclude: optional(isString),
  });

const isFileEntry = (value: unknown): value is FileEntry =>
  hasFields(value, {
    source: isString,
    blob: isString,
    mode: isOneOf("100644", "100755"),
    size: isNumber,
    disposition: optional(isOneOf("verbatim", "adapted", "excluded")),
    destination: optional(isString),
    rules: optional(isStringArray),
    reason: optional(isString),
  });

const isRevisionComponent = (value: unknown) =>
  hasFields(value, {
    path: isString,
    version: isString,
    license: isString,
    copyright: isString,
  });

const isUpstream = (value: unknown) =>
  hasFields(value, {
    repository: isString,
    commit: isString,
    components: (components) =>
      isRecord(components) &&
      Object.values(components).every(isRevisionComponent),
  });

const isRevisions = (value: unknown): value is Revisions =>
  hasFields(value, {
    schema: isOneOf(1),
    upstream: isUpstream,
    layout: isArrayOf(isLayoutRule),
    files: isArrayOf(isFileEntry),
  });

const isToken = (value: unknown): value is Token =>
  hasFields(value, {
    label: isString,
    pattern: isString,
    flags: optional(isString),
    extensions: optional(isStringArray),
  });

const isRule = (value: unknown): value is Rule =>
  hasFields(value, {
    id: isString,
    file: isString,
    find: isText,
    replace: isText,
    count: isNumber,
    spec: isString,
    why: isString,
  });

function isAllow(value: unknown): value is Allow {
  if (!hasFields(value, { file: isString, why: isString })) return false;
  return (
    hasFields(value, { everything: isOneOf(true) }) ||
    hasFields(value, { match: isText, count: isNumber })
  );
}

const isSubstitutions = (value: unknown): value is Substitutions =>
  hasFields(value, {
    schema: isOneOf(1),
    tokens: isArrayOf(isToken),
    rules: isArrayOf(isRule),
    allow: isArrayOf(isAllow),
  });

export async function loadRevisions(): Promise<Revisions> {
  const value: unknown = JSON.parse(await readFile(REVISIONS, "utf8"));
  if (!isRevisions(value))
    throw new Error(`${REVISIONS} is not a revisions manifest`);
  return value;
}

export async function loadSubstitutions(): Promise<Substitutions> {
  return parseSubstitutions(await readFile(SUBSTITUTIONS, "utf8"));
}

export function parseSubstitutions(source: string): Substitutions {
  const value: unknown = parse(source);
  if (!isSubstitutions(value))
    throw new Error(`${SUBSTITUTIONS} is not a substitutions manifest`);
  return value;
}

function manifestProblems(
  sources: ReadonlySet<string>,
  substitutions: Substitutions,
) {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const rule of substitutions.rules) {
    if (ids.has(rule.id)) problems.push(`duplicate rule id ${rule.id}`);
    ids.add(rule.id);
    if (!sources.has(rule.file))
      problems.push(
        `rule ${rule.id} targets unknown upstream file ${rule.file}`,
      );
    if (!Number.isInteger(rule.count) || rule.count < 1)
      problems.push(`rule ${rule.id} needs a positive count`);
    if (joinText(rule.find) === joinText(rule.replace))
      problems.push(`rule ${rule.id} does not change anything`);
  }
  for (const allow of substitutions.allow)
    if (!sources.has(allow.file))
      problems.push(`allow entry targets unknown upstream file ${allow.file}`);
  return problems;
}

async function buildEntry(
  entry: FileEntry,
  revisions: Revisions,
  substitutions: Substitutions,
  outputs: Map<string, Output>,
  problems: string[],
): Promise<FileEntry> {
  const placed = place(entry.source, revisions.layout);
  const rules = substitutions.rules.filter(
    (rule) => rule.file === entry.source,
  );
  const allows = substitutions.allow.filter(
    (allow) => allow.file === entry.source,
  );
  const substituted = rules.length > 0 || allows.length > 0;
  const bytes = new Uint8Array(
    await readFile(path.join(SNAPSHOT, entry.source)),
  );
  if (blobSha(bytes) !== entry.blob)
    problems.push(
      `${entry.source}: snapshot bytes do not match pinned blob ${entry.blob}`,
    );
  const base = {
    source: entry.source,
    blob: entry.blob,
    mode: entry.mode,
    size: entry.size,
  };
  if ("excluded" in placed) {
    if (substituted)
      problems.push(`${entry.source}: excluded file has substitutions`);
    return { ...base, disposition: "excluded", reason: placed.excluded };
  }
  const destination = placed.destination;
  if (outputs.has(destination))
    problems.push(`${destination}: two upstream files land on the same path`);
  const text = decode(bytes, entry.source);
  if (text === undefined && substituted)
    problems.push(`${entry.source}: binary file has substitutions`);
  const adapted =
    text === undefined ? text : applyRules(entry.source, text, rules, problems);
  if (adapted !== undefined)
    problems.push(...scan(destination, adapted, substitutions.tokens, allows));
  if (adapted === undefined || rules.length === 0) {
    outputs.set(destination, { bytes, mode: entry.mode });
    return { ...base, disposition: "verbatim", destination };
  }
  outputs.set(destination, {
    bytes: encoder.encode(adapted),
    mode: entry.mode,
  });
  return {
    ...base,
    disposition: "adapted",
    destination,
    rules: rules.map((rule) => rule.id),
  };
}

export async function build(
  revisions: Revisions,
  substitutions: Substitutions,
): Promise<BuildResult> {
  const outputs = new Map<string, Output>();
  const sources = new Set(revisions.files.map((file) => file.source));
  const problems = manifestProblems(sources, substitutions);
  const files: FileEntry[] = [];
  for (const entry of revisions.files)
    files.push(
      await buildEntry(entry, revisions, substitutions, outputs, problems),
    );
  return { outputs, files, problems };
}

const exec = promisify(execFile);

async function run([command, ...args]: [string, ...string[]], cwd = ROOT) {
  const { stdout } = await exec(command, args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function snapshotFrom(checkout: string, revisions: Revisions) {
  const head = (await run(["git", "-C", checkout, "rev-parse", "HEAD"])).trim();
  if (head !== revisions.upstream.commit)
    throw new Error(
      `Checkout is at ${head}, not the pinned ${revisions.upstream.commit}`,
    );
  const components = Object.values(revisions.upstream.components).map(
    (component) => component.path,
  );
  const listing = await run([
    "git",
    "-C",
    checkout,
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    head,
    "--",
    ...components,
  ]);
  const entries = listing
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, file] = line.split("\t");
      if (meta === undefined || file === undefined)
        throw new Error(`Unexpected ls-tree entry ${JSON.stringify(line)}`);
      const [mode, type, blob] = meta.split(" ");
      if (mode === undefined || type === undefined || blob === undefined)
        throw new Error(`Unexpected ls-tree metadata ${JSON.stringify(meta)}`);
      return { mode, type, blob, file };
    });
  await rm(SNAPSHOT, { recursive: true, force: true });
  const files: FileEntry[] = [];
  for (const entry of entries) {
    if (
      entry.type !== "blob" ||
      (entry.mode !== "100644" && entry.mode !== "100755")
    )
      throw new Error(
        `Unsupported upstream entry ${entry.mode} ${entry.type} ${entry.file}`,
      );
    const bytes = new Uint8Array(
      await readFile(path.join(checkout, entry.file)),
    );
    if (blobSha(bytes) !== entry.blob)
      throw new Error(
        `${entry.file} does not match upstream blob ${entry.blob}`,
      );
    const target = path.join(SNAPSHOT, entry.file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    await chmod(target, entry.mode === "100755" ? 0o755 : 0o644);
    files.push({
      source: entry.file,
      blob: entry.blob,
      mode: entry.mode,
      size: bytes.byteLength,
    });
  }
  revisions.files = files.toSorted((a, b) =>
    a.source < b.source ? -1 : a.source > b.source ? 1 : 0,
  );
  return files.length;
}

async function fetchPinned(revisions: Revisions) {
  const directory = await mkdtemp(path.join(tmpdir(), "oc-pstack-upstream-"));
  try {
    await run([
      "git",
      "clone",
      "--quiet",
      "--filter=blob:none",
      "--no-checkout",
      revisions.upstream.repository,
      directory,
    ]);
    const components = Object.values(revisions.upstream.components).map(
      (component) => component.path,
    );
    await run([
      "git",
      "-C",
      directory,
      "sparse-checkout",
      "set",
      ...components,
    ]);
    await run([
      "git",
      "-C",
      directory,
      "checkout",
      "--quiet",
      revisions.upstream.commit,
    ]);
    return await snapshotFrom(directory, revisions);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const lstatIfExists = (file: string) =>
  lstat(file).catch((error: unknown) => {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  });

interface GitState {
  readonly absent: boolean;
  readonly changed: ReadonlySet<string>;
  readonly cleanTracked: ReadonlySet<string>;
}

async function gitState(root: string): Promise<GitState> {
  const gitRoot = await run(["git", "rev-parse", "--show-toplevel"]).catch(
    () => "",
  );
  if (gitRoot.trim() !== root)
    return {
      absent: gitRoot === "",
      changed: new Set(),
      cleanTracked: new Set(),
    };
  const [tracked, status] = await Promise.all([
    run(["git", "ls-files", "-z"]),
    run([
      "git",
      "status",
      "--porcelain=v1",
      "--no-renames",
      "-z",
      "--untracked-files=all",
    ]),
  ]);
  const changed = new Set(
    status
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3)),
  );
  const cleanTracked = new Set(
    tracked.split("\0").filter((file) => file !== "" && !changed.has(file)),
  );
  return { absent: false, changed, cleanTracked };
}

function parentChecker(root: string) {
  const checked = new Map<string, boolean>();
  const safe = async (directory: string): Promise<boolean> => {
    if (directory === root) return true;
    const known = checked.get(directory);
    if (known !== undefined) return known;
    const info = await lstatIfExists(directory);
    const result =
      (!info || info.isDirectory()) && (await safe(path.dirname(directory)));
    checked.set(directory, result);
    return result;
  };
  return safe;
}

type OnDisk =
  | { readonly kind: "missing" }
  | { readonly kind: "other" }
  | { readonly kind: "file"; readonly bytes: Buffer; readonly mode: FileMode };

async function inspect(target: string): Promise<OnDisk> {
  const info = await lstatIfExists(target);
  if (info === undefined) return { kind: "missing" };
  if (!info.isFile()) return { kind: "other" };
  return {
    kind: "file",
    bytes: await readFile(target),
    mode: info.mode & 0o100 ? "100755" : "100644",
  };
}

type Action =
  | { readonly kind: "skip" | "conflict" | "remove" }
  | { readonly kind: "write"; readonly output: Output };

const SKIP: Action = { kind: "skip" };
const CONFLICT: Action = { kind: "conflict" };

function isLocalEdit(
  destination: string,
  file: Extract<OnDisk, { kind: "file" }>,
  prior: FileEntry | undefined,
  git: GitState,
) {
  if (prior === undefined) return true;
  if (git.cleanTracked.has(destination)) return false;
  const matchesVerbatim =
    git.absent &&
    prior.disposition === "verbatim" &&
    blobSha(file.bytes) === prior.blob &&
    file.mode === prior.mode;
  return !matchesVerbatim;
}

const isCurrent = (disk: OnDisk, output: Output | undefined) =>
  disk.kind === "file" &&
  output !== undefined &&
  disk.bytes.equals(output.bytes) &&
  disk.mode === output.mode;

async function classify(
  destination: string,
  context: {
    readonly root: string;
    readonly output: Output | undefined;
    readonly prior: FileEntry | undefined;
    readonly git: GitState;
    readonly safeParent: (directory: string) => Promise<boolean>;
  },
): Promise<Action> {
  const { root, output, prior, git, safeParent } = context;
  const target = path.resolve(root, destination);
  if (
    !target.startsWith(`${root}${path.sep}`) ||
    !(await safeParent(path.dirname(target)))
  )
    return CONFLICT;
  const disk = await inspect(target);
  if (disk.kind === "other") return CONFLICT;
  if (output === undefined && disk.kind === "missing") return SKIP;
  if (isCurrent(disk, output)) return SKIP;
  if (
    git.changed.has(destination) ||
    (disk.kind === "file" && isLocalEdit(destination, disk, prior, git))
  )
    return CONFLICT;
  return output === undefined ? { kind: "remove" } : { kind: "write", output };
}

async function writeTree(result: BuildResult, previous: readonly FileEntry[]) {
  const owned = new Map(
    previous.flatMap((entry) =>
      entry.destination === undefined || entry.destination === ""
        ? []
        : [[entry.destination, entry] as const],
    ),
  );
  const root = await realpath(ROOT);
  const git = await gitState(root);
  const safeParent = parentChecker(root);
  const conflicts: string[] = [];
  const writes = new Map<string, Output>();
  const removals: string[] = [];
  for (const destination of new Set([
    ...result.outputs.keys(),
    ...owned.keys(),
  ])) {
    const action = await classify(destination, {
      root,
      output: result.outputs.get(destination),
      prior: owned.get(destination),
      git,
      safeParent,
    });
    if (action.kind === "conflict") conflicts.push(destination);
    else if (action.kind === "write") writes.set(destination, action.output);
    else if (action.kind === "remove") removals.push(destination);
  }
  if (conflicts.length)
    throw new Error(
      `Vendoring would overwrite or remove local files:\n${conflicts.join("\n")}`,
    );
  for (const [destination, output] of writes) {
    const target = path.join(ROOT, destination);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, output.bytes);
    await chmod(target, output.mode === "100755" ? 0o755 : 0o644);
  }
  for (const file of removals) await rm(path.join(ROOT, file));
  return removals.length;
}

async function main(argv: string[]) {
  const revisions = await loadRevisions();
  const previous = revisions.files;
  const from = argv.indexOf("--from");
  if (argv.includes("--fetch") || from !== -1) {
    const count =
      from !== -1
        ? await snapshotFrom(path.resolve(argv[from + 1] ?? "."), revisions)
        : await fetchPinned(revisions);
    console.log(
      `snapshot: ${String(count)} upstream files at ${revisions.upstream.commit}`,
    );
  }
  const substitutions = await loadSubstitutions();
  const result = await build(revisions, substitutions);
  revisions.files = result.files;
  if (result.problems.length > 0) {
    for (const problem of result.problems) console.error(problem);
    console.error(`${String(result.problems.length)} problem(s)`);
    process.exit(1);
  }
  const counts = { verbatim: 0, adapted: 0, excluded: 0 };
  for (const file of result.files) {
    const disposition = file.disposition;
    if (disposition === undefined)
      throw new Error(`${file.source} has no disposition`);
    counts[disposition]++;
  }
  const removed = await writeTree(result, previous);
  const settings = await resolveConfig(REVISIONS, { editorconfig: true });
  const updated = await format(JSON.stringify(revisions), {
    ...settings,
    filepath: REVISIONS,
  });
  await writeFile(REVISIONS, updated);
  console.log(
    `wrote ${String(result.outputs.size)} files (${String(removed)} stale removed)`,
  );
  console.log(
    `built: ${String(counts.verbatim)} verbatim, ${String(counts.adapted)} adapted, ${String(counts.excluded)} excluded, ${String(substitutions.rules.length)} substitutions`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
