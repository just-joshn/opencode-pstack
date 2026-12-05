#!/usr/bin/env node
/**
 * Turns direct edits of vendored files into substitution rules.
 *
 *   node scripts/derive-rules.ts --id <prefix> --spec <design reference> --why <reason> <shipped path>...
 *
 * Each shipped path is compared with what `scripts/vendor.ts` currently builds for it. Pass every edited file in one
 * call: token allow entries for new text may only hold once all of their rules exist. Every changed hunk becomes one
 * exact-match rule (count 1), widened with context lines until it matches once, and is appended to
 * upstream/substitutions.yaml after the candidate build reproduces every edited file byte for byte.
 */
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  build,
  type BuildResult,
  loadRevisions,
  occurrences,
  parseSubstitutions,
  ROOT,
} from "./vendor.ts";

const SUBSTITUTIONS = path.join(ROOT, "upstream", "substitutions.yaml");

interface Hunk {
  readonly before: number;
  readonly beforeEnd: number;
  readonly after: number;
  readonly afterEnd: number;
}

function longestCommonSubsequenceLengths(
  a: readonly string[],
  b: readonly string[],
) {
  const table = Array.from(
    { length: a.length + 1 },
    () => new Uint32Array(b.length + 1),
  );
  const cell = (row: number, column: number): number =>
    table[row]?.[column] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    const row = table[i];
    if (row === undefined) continue;
    for (let j = b.length - 1; j >= 0; j--)
      row[j] =
        a[i] === b[j]
          ? cell(i + 1, j + 1) + 1
          : Math.max(cell(i + 1, j), cell(i, j + 1));
  }
  return cell;
}

export function hunks(a: readonly string[], b: readonly string[]): Hunk[] {
  const cell = longestCommonSubsequenceLengths(a, b);
  const result: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: { before: number; after: number } | undefined;
  const close = () => {
    if (open)
      result.push({
        before: open.before,
        beforeEnd: i,
        after: open.after,
        afterEnd: j,
      });
    open = undefined;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i++;
      j++;
      continue;
    }
    open ??= { before: i, after: j };
    if (j < b.length && (i === a.length || cell(i, j + 1) >= cell(i + 1, j)))
      j++;
    else i++;
  }
  close();
  return result;
}

/** A literal block that round-trips exactly: `|-` strips the final line break, `|+` keeps trailing ones. */
function blockScalar(key: string, text: string) {
  const keep = text.endsWith("\n");
  const lines = (keep ? text.slice(0, -1) : text).split("\n");
  const indent = /^\s/.test(lines.find((line) => line.length > 0) ?? "")
    ? "2"
    : "";
  return [
    `    ${key}: |${indent}${keep ? "+" : "-"}`,
    ...lines.map((line) => (line.length > 0 ? `      ${line}` : "")),
  ].join("\n");
}

const quote = (value: string) => JSON.stringify(value);

interface Options {
  readonly id: string;
  readonly spec: string;
  readonly why: string;
  readonly shipped: readonly string[];
}

const filled = (value: string | undefined): value is string =>
  value !== undefined && value !== "";

function parseOptions(): Options {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: "string" },
      spec: { type: "string" },
      why: { type: "string" },
    },
  });
  const { id, spec, why } = values;
  if (!filled(id) || !filled(spec) || !filled(why) || positionals.length === 0)
    throw new Error(
      "usage: --id <prefix> --spec <reference> --why <reason> <shipped path>...",
    );
  return { id, spec, why, shipped: positionals };
}

const slice = (lines: readonly string[], from: number, to: number) =>
  lines.slice(from, to).join("\n");

function absorbOverlap(range: Hunk, ranges: Hunk[]): Hunk {
  const previous = ranges.at(-1);
  if (!previous || range.before >= previous.beforeEnd) return range;
  ranges.pop();
  return {
    before: previous.before,
    beforeEnd: range.beforeEnd,
    after: previous.after,
    afterEnd: range.afterEnd,
  };
}

function grow(range: Hunk, length: number): Hunk {
  const back = range.before > 0 ? 1 : 0;
  const forward = range.beforeEnd < length ? 1 : 0;
  return {
    before: range.before - back,
    beforeEnd: range.beforeEnd + forward,
    after: range.after - back,
    afterEnd: range.afterEnd + forward,
  };
}

function widenToUniqueContext(
  hunk: Hunk,
  ranges: Hunk[],
  a: readonly string[],
  b: readonly string[],
  built: string,
  destination: string,
): Hunk {
  let range = hunk;
  for (;;) {
    range = absorbOverlap(range, ranges);
    const find = slice(a, range.before, range.beforeEnd);
    const last = ranges.at(-1);
    const meets = last
      ? [...b.slice(0, last.afterEnd), ...a.slice(last.beforeEnd)].join("\n")
      : built;
    const whole =
      range.beforeEnd > range.before && range.afterEnd > range.after;
    if (whole && find.length > 0 && occurrences(meets, find) === 1)
      return range;
    if (range.before === 0 && range.beforeEnd === a.length)
      throw new Error(`${destination}: no unique context for a hunk`);
    range = grow(range, a.length);
  }
}

interface Edit {
  readonly find: string;
  readonly replace: string;
}

function deriveEdits(destination: string, built: string, target: string) {
  const a = built.split("\n");
  const b = target.split("\n");
  const ranges: Hunk[] = [];
  for (const hunk of hunks(a, b))
    ranges.push(widenToUniqueContext(hunk, ranges, a, b, built, destination));
  const edits: Edit[] = ranges.map((range) => ({
    find: slice(a, range.before, range.beforeEnd),
    replace: slice(b, range.after, range.afterEnd),
  }));
  let current = built;
  for (const { find, replace } of edits) {
    if (occurrences(current, find) !== 1)
      throw new Error(
        `${destination}: a rule's context is not unique in order`,
      );
    current = current.replace(find, () => replace);
  }
  if (current !== target)
    throw new Error(`${destination}: derived rules do not reproduce the edit`);
  return edits;
}

async function deriveShipped(
  shipped: string,
  result: BuildResult,
  options: Options,
  ids: Set<string>,
) {
  const destination = path.relative(ROOT, path.resolve(shipped));
  const file = result.files.find((entry) => entry.destination === destination);
  const output = result.outputs.get(destination);
  if (!file || !output)
    throw new Error(`${destination} is not a vendored file`);
  const built = new TextDecoder().decode(output.bytes);
  const target = await readFile(path.join(ROOT, destination), "utf8");
  if (built === target) return { destination, target, entries: [] };

  const name = destination
    .replace(/^plugins\/pstack\//, "")
    .replace(/(\/SKILL)?\.md$/, "")
    .replaceAll("/", ".");
  let serial = 0;
  const entries = deriveEdits(destination, built, target).map(
    ({ find, replace }) => {
      let id: string;
      do id = `${options.id}.${name}.${String(++serial)}`;
      while (ids.has(id));
      ids.add(id);
      return [
        `  - id: ${id}`,
        `    file: ${file.source}`,
        `    count: 1`,
        `    spec: ${quote(options.spec)}`,
        `    why: ${quote(options.why)}`,
        blockScalar("find", find),
        blockScalar("replace", replace),
      ].join("\n");
    },
  );
  return { destination, target, entries };
}

function withEntries(yaml: string, entries: readonly string[]) {
  const marker = "\nallow:\n";
  const at = yaml.indexOf(marker);
  if (at === -1)
    throw new Error("substitutions.yaml has no top-level allow key");
  // No blank line may follow an entry: it would become part of a `|+` block above it.
  return `${yaml.slice(0, at).replace(/\n+$/, "")}\n${entries.join("\n")}${yaml.slice(at)}`;
}

async function replaceSubstitutions(candidate: string, yaml: string) {
  const temporary = `${SUBSTITUTIONS}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, candidate, { flag: "wx" });
    if ((await readFile(SUBSTITUTIONS, "utf8")) !== yaml)
      throw new Error(
        "Substitutions changed during derivation. Run the command again.",
      );
    await rename(temporary, SUBSTITUTIONS);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function main() {
  const options = parseOptions();
  const revisions = await loadRevisions();
  const yaml = await readFile(SUBSTITUTIONS, "utf8");
  const substitutions = parseSubstitutions(yaml);
  const ids = new Set(substitutions.rules.map((rule) => rule.id));
  const result = await build(revisions, substitutions);
  const entries: string[] = [];
  const edited = new Map<string, string>();
  for (const shipped of options.shipped) {
    const derived = await deriveShipped(shipped, result, options, ids);
    edited.set(derived.destination, derived.target);
    entries.push(...derived.entries);
  }
  if (entries.length === 0) {
    console.log("no changes");
    return;
  }
  const candidate = withEntries(yaml, entries);
  const rebuilt = await build(revisions, parseSubstitutions(candidate));
  const problems = [...rebuilt.problems];
  for (const [destination, text] of edited) {
    const bytes = rebuilt.outputs.get(destination)?.bytes;
    if (!bytes || new TextDecoder().decode(bytes) !== text)
      problems.push(`${destination}: rebuild differs from the edit`);
  }
  if (problems.length > 0)
    throw new Error(
      `Rules not appended; the rebuild has problems:\n${problems.join("\n")}`,
    );
  await replaceSubstitutions(candidate, yaml);
  console.log(
    `appended ${String(entries.length)} rule(s); rebuild reproduces ${String(edited.size)} file(s)`,
  );
}

if (import.meta.main) await main();
