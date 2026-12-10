#!/usr/bin/env node
// Usage: CURSOR_PLUGINS_DIR=<checkout> node scripts/parity-matrix.mjs [--check] [--junit <file>]

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UPSTREAM = resolve(process.env.CURSOR_PLUGINS_DIR ?? "/tmp/cursor-plugins-upstream");
const ADAPTER = "docs/harness/opencode.md";
const MATRIX = "docs/parity/matrix.md";
const TEST_FILES = ["test/unit.test.mjs", "test/parity.test.mjs"];

const argv = process.argv.slice(2);
const checkMode = argv.includes("--check");
const junitArg = argv.includes("--junit") ? argv[argv.indexOf("--junit") + 1] : undefined;

const read = (path) => readFileSync(join(ROOT, path), "utf8");
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, CURSOR_PLUGINS_DIR: UPSTREAM } });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
};
const key = (section, row) => `${section} :: ${row}`;

function splitRow(line) {
  const cells = [];
  let cell = "";
  let code = false;
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && body[i + 1] === "|") cell += body[++i];
    else if (ch === "`") (code = !code), (cell += ch);
    else if (ch === "|" && !code) cells.push(cell.trim()), (cell = "");
    else cell += ch;
  }
  return [...cells, cell.trim()];
}

function parseAdapter(text) {
  const lines = text.split("\n");
  const items = [];
  let section = "(preamble)";
  let paragraph;
  let prevTable = false;
  lines.forEach((line, i) => {
    const n = i + 1;
    const isTable = line.trim().startsWith("|");
    if (line.startsWith("## ")) {
      section = line.slice(3).trim();
      paragraph = undefined;
    } else if (isTable) {
      const cells = splitRow(line);
      const separator = cells.every((c) => /^:?-+:?$/.test(c));
      if (prevTable && !separator) items.push({ section, row: cells[0], line: n, text: cells[1] ?? "" });
    } else if (section === "setup-pstack" && /^- \w+\. /.test(line)) {
      const [, word, rest] = line.match(/^- (\w+)\. (.*)$/);
      items.push({ section, row: word, line: n, text: rest });
    } else if (line.trim() && !line.startsWith("#") && (section === "(preamble)" || section === "Cursor-only features")) {
      if (!paragraph) {
        paragraph = { section, row: section === "(preamble)" ? "(preamble)" : "(paragraph)", line: n, text: line.trim() };
        items.push(paragraph);
      } else if (lines[i - 1].trim()) paragraph.text += ` ${line.trim()}`;
    }
    prevTable = isTable;
  });
  return items;
}

const { upstreamAdapter, requirements } = JSON.parse(read("docs/parity/requirements.json"));
const ids = new Set(requirements.map((r) => r.id));
const contractGaps = [];
if (ids.size !== requirements.length) contractGaps.push("duplicate requirement IDs");

const upstreamPath = join(UPSTREAM, upstreamAdapter);
if (!existsSync(upstreamPath)) {
  console.error(`Upstream adapter not found: ${upstreamPath}. Set CURSOR_PLUGINS_DIR to the pinned cursor/plugins checkout.`);
  process.exit(1);
}
const upstreamItems = parseAdapter(readFileSync(upstreamPath, "utf8"));
const opencodeItems = new Map(parseAdapter(read(ADAPTER)).map((it) => [key(it.section, it.row), it]));
const byUpstream = new Map();
for (const r of requirements.filter((r) => r.upstream)) {
  const k = key(r.upstream.section, r.upstream.row);
  byUpstream.set(k, [...(byUpstream.get(k) ?? []), r]);
}
const itemOf = new Map();
for (const it of upstreamItems) {
  const k = key(it.section, it.row);
  const reqs = byUpstream.get(k) ?? [];
  if (reqs.length !== 1) contractGaps.push(`claude-code.md:L${it.line} [${k}] matches ${reqs.length} requirements (${reqs.map((r) => r.id).join(", ") || "none"})`);
  if (!opencodeItems.has(k)) contractGaps.push(`claude-code.md:L${it.line} [${k}] has no counterpart in ${ADAPTER}`);
  for (const r of reqs) itemOf.set(r.id, it);
}
for (const r of requirements.filter((r) => r.upstream && !itemOf.has(r.id))) {
  contractGaps.push(`${r.id} names [${key(r.upstream.section, r.upstream.row)}], which is not in claude-code.md`);
}
if (contractGaps.length) {
  console.error(`Contract check failed (${contractGaps.length}):`);
  for (const g of contractGaps) console.error(`  - ${g}`);
  process.exit(1);
}

const checks = new Map();
checks.set("check:typecheck", run("npx", ["--no-install", "tsc", "--noEmit"]).ok);
checks.set("check:upstream-drift", run("node", ["scripts/generate-opencode-pstack.mjs", "--check"]).ok);
const verify = run("node", ["scripts/verify-parity.mjs"]);
for (const [, status, name] of verify.out.matchAll(/^(PASS|FAIL) ([\w-]+):/gm)) checks.set(`check:${name}`, status === "PASS");

function runTests() {
  if (junitArg) return readFileSync(resolve(junitArg), "utf8");
  const dir = mkdtempSync(join(tmpdir(), "parity-junit-"));
  const file = join(dir, "junit.xml");
  run("node", ["--test", "--test-reporter=junit", `--test-reporter-destination=${file}`, ...TEST_FILES]);
  const xml = existsSync(file) ? readFileSync(file, "utf8") : "";
  rmSync(dir, { recursive: true, force: true });
  return xml;
}
const unescapeXml = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const junit = runTests();
if (!junit.includes("<testsuites")) {
  console.error("Test run produced no junit report.");
  process.exit(1);
}
const tests = [];
for (const m of junit.matchAll(/<testcase((?:\s+[\w:-]+="[^"]*")*)\s*(\/>|>([\s\S]*?)<\/testcase>)/g)) {
  const title = unescapeXml(m[1].match(/\sname="([^"]*)"/)[1]);
  const body = m[3] ?? "";
  const status = body.includes("<failure") ? "fail" : body.includes("<skipped") ? "skip" : "pass";
  const tags = title.match(/^\[([^\]]+)\]/)?.[1].split(",").map((t) => t.trim()) ?? [];
  tests.push({ title, status, tags });
}
const unknownTags = tests.flatMap((t) => t.tags.filter((id) => !ids.has(id)).map((id) => `test "${t.title}" tags unknown requirement ${id}`));

const adapterSha = createHash("sha256").update(readFileSync(join(ROOT, ADAPTER))).digest("hex");
const live = existsSync(join(ROOT, "docs/parity/live-checks.json")) ? JSON.parse(read("docs/parity/live-checks.json")).checks : [];
const unknownLive = live.flatMap((c) => c.requirements.filter((id) => !ids.has(id)).map((id) => `live check ${c.id} names unknown requirement ${id}`));

const rows = requirements.map((r) => {
  const evidence = [
    ...tests.filter((t) => t.tags.includes(r.id)).map((t) => ({ label: `test \`${t.title}\``, status: t.status })),
    ...(r.checks ?? []).map((c) => ({ label: c, status: !checks.has(c) ? "missing" : checks.get(c) ? "pass" : "fail" })),
    ...live
      .filter((c) => c.requirements.includes(r.id))
      .map((c) => ({ label: c.id, live: true, status: c.adapterSha256 !== adapterSha ? "stale" : c.pass ? "pass" : "fail" })),
  ];
  const counted = evidence.filter((e) => e.status !== "stale");
  const status = counted.some((e) => e.status === "fail" || e.status === "missing")
    ? "failed"
    : counted.length && counted.every((e) => e.status === "pass") && (!r.requiresLive || counted.some((e) => e.live))
      ? "verified"
      : "unverified";
  return { r, evidence, status };
});

const count = (s) => rows.filter((x) => x.status === s).length;
const verified = count("verified");
const parity = ((verified / rows.length) * 100).toFixed(1);
const pinned = run("node", ["scripts/generate-opencode-pstack.mjs", "--revision"]).out.trim();
const opencodeVersion = run(join(ROOT, "node_modules/.bin/opencode"), ["--version"]).out.trim();
const pluginVersion = JSON.parse(read("package.json")).dependencies["@opencode/plugin"];
const cell = (s) => String(s).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
const link = (s) => (/^https?:\/\//.test(s) ? `<${s}>` : `\`${s}\``);
const source = (r) =>
  r.upstream
    ? `[claude-code.md:L${itemOf.get(r.id).line}](https://github.com/cursor/plugins/blob/${pinned}/${upstreamAdapter}#L${itemOf.get(r.id).line})`
    : link(r.source);
const table = rows.map(({ r, evidence, status }) => {
  const it = itemOf.get(r.id);
  const counterpart = it && opencodeItems.get(key(it.section, it.row));
  return [
    r.id,
    source(r),
    r.behavior,
    it ? it.text : "n/a",
    counterpart ? counterpart.text : "n/a",
    r.authority.map(link).join("<br>"),
    r.implementation.map(link).join("<br>"),
    evidence.length ? evidence.map((e) => `${e.label} (${e.status})`).join("<br>") : "none",
    r.requiresLive ? `${status} (needs live)` : status,
  ].map(cell);
});
const parityLine = `Parity: ${parity}% (${verified}/${rows.length} verified, ${count("failed")} failed, ${count("unverified")} unverified)`;
const matrix = [
  "# pstack parity matrix",
  "",
  "Generated by `npm run parity` from `docs/parity/requirements.json`. Do not edit by hand.",
  "",
  `- Upstream: [cursor/plugins@${pinned}](https://github.com/cursor/plugins/tree/${pinned})`,
  `- OpenCode CLI: ${opencodeVersion}`,
  `- \`@opencode/plugin\`: ${pluginVersion}`,
  `- Adapter sha256: \`${adapterSha}\``,
  "",
  parityLine,
  "",
  "| ID | Source | Behavior | Claude Code | OpenCode V2 | Authority | Implementation | Verification | Status |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...table.map((cells) => `| ${cells.join(" | ")} |`),
  "",
].join("\n");

const problems = [...unknownTags, ...unknownLive];
for (const { r, evidence, status } of rows.filter((x) => x.status !== "verified")) {
  const bad = evidence.filter((e) => e.status !== "pass").map((e) => `${e.label} (${e.status})`);
  const why = bad.length ? bad.join("; ") : evidence.length ? "no fresh live check" : "no evidence";
  problems.push(`${r.id} ${status}: ${why}`);
}
console.log(parityLine);
console.log(`Tests: ${tests.length} cases, ${tests.filter((t) => t.tags.length).length} tagged. Live checks: ${live.length}.`);

const current = existsSync(join(ROOT, MATRIX)) ? read(MATRIX) : "";
if (checkMode) {
  if (current !== matrix) problems.unshift(`${MATRIX} is out of date. Run npm run parity.`);
} else {
  writeFileSync(join(ROOT, MATRIX), matrix);
  console.log(`Wrote ${MATRIX}.`);
}
for (const p of problems) console.log(`  - ${p}`);
if (problems.length) process.exit(1);
