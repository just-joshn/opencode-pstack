#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UPSTREAM = resolve(process.env.CURSOR_PLUGINS_DIR ?? process.argv[2] ?? "/tmp/cursor-plugins-upstream");
const DEPENDENCY_SKILLS = ["control-cli", "control-ui", "deslop"];
const LINK_RE = /\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;

const failures = [];
const checks = [];

function record(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) failures.push(`${name}: ${detail}`);
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (name === ".DS_Store" || name === "node_modules") return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

function headingAnchors(filePath) {
  const seen = new Map();
  const anchors = new Set();
  let fence;
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (m) {
      if (!fence) fence = m[1];
      else if (m[1].startsWith(fence) && !m[2].trim()) fence = undefined;
      continue;
    }
    const h = !fence && line.match(/^#{1,6}\s+(.*?)\s*$/);
    if (!h) continue;
    const plain = h[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "");
    const slug = plain.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count ? `${slug}-${count}` : slug);
  }
  return anchors;
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf8");
record(
  "opencode-v2-sdk-contract",
  Boolean(pkg.dependencies?.["@opencode/plugin"]) &&
    pkg.exports?.["."] === "./src/index.ts" &&
    indexSrc.includes('from "@opencode/plugin"') &&
    indexSrc.includes("Plugin.define("),
  `@opencode/plugin=${pkg.dependencies?.["@opencode/plugin"]}, export=${pkg.exports?.["."]}`,
);

const pstackDir = join(UPSTREAM, "pstack");
const teamKitDir = join(UPSTREAM, "cursor-team-kit");
const claudeAdapterPath = join(UPSTREAM, "harness/pstack/claude-code/docs/harness/claude-code.md");

if (existsSync(join(pstackDir, "skills"))) {
  const upstreamSkills = readdirSync(join(pstackDir, "skills"))
    .filter((n) => existsSync(join(pstackDir, "skills", n, "SKILL.md")))
    .sort();
  const expectedSkills = [...upstreamSkills, ...DEPENDENCY_SKILLS].sort();
  const actualSkills = readdirSync(join(ROOT, "skills"))
    .filter((n) => existsSync(join(ROOT, "skills", n, "SKILL.md")))
    .sort();
  const missingSkills = expectedSkills.filter((s) => !actualSkills.includes(s));
  const extraSkills = actualSkills.filter((s) => !expectedSkills.includes(s));
  record(
    "skill-inventory-parity",
    missingSkills.length === 0 && extraSkills.length === 0,
    `${actualSkills.length}/${expectedSkills.length} skills (60 pstack + 3 cursor-team-kit), missing=[${missingSkills.join(",")}], extra=[${extraSkills.join(",")}]`,
  );

  let totalSupportFiles = 0;
  let mismatchedSupportFiles = 0;
  for (const skill of expectedSkills) {
    const srcDir = upstreamSkills.includes(skill)
      ? join(pstackDir, "skills", skill)
      : join(teamKitDir, "skills", skill);
    const dstDir = join(ROOT, "skills", skill);
    for (const srcFile of walk(srcDir)) {
      const rel = relative(srcDir, srcFile);
      const dstFile = join(dstDir, rel);
      totalSupportFiles++;
      if (!existsSync(dstFile)) {
        mismatchedSupportFiles++;
        continue;
      }
      if (!rel.endsWith(".md") && !readFileSync(srcFile).equals(readFileSync(dstFile))) {
        mismatchedSupportFiles++;
      }
    }
  }
  record(
    "skill-supporting-files-parity",
    mismatchedSupportFiles === 0,
    `${totalSupportFiles - mismatchedSupportFiles}/${totalSupportFiles} skill files verified`,
  );

  const upstreamAgents = readdirSync(join(pstackDir, "agents")).filter((f) => f.endsWith(".md")).sort();
  const actualAgents = readdirSync(join(ROOT, "agents")).filter((f) => f.endsWith(".md")).sort();
  let agentBodyMatches = 0;
  let agentHasCursorModel = false;
  for (const file of upstreamAgents) {
    const upRaw = readFileSync(join(pstackDir, "agents", file), "utf8");
    const locRaw = readFileSync(join(ROOT, "agents", file), "utf8");
    const upBody = upRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    const locMatch = locRaw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    const locFm = locMatch ? parse(locMatch[1]) : {};
    const locBody = locMatch ? locMatch[2].trim() : "";
    if (upBody === locBody) agentBodyMatches++;
    if (locFm.model !== undefined) agentHasCursorModel = true;
  }
  record(
    "agent-parity",
    upstreamAgents.length === actualAgents.length && agentBodyMatches === upstreamAgents.length && !agentHasCursorModel,
    `${agentBodyMatches}/${upstreamAgents.length} agents matched upstream bodies, cursorModelStripped=${!agentHasCursorModel}`,
  );

  const upGuides = walk(join(pstackDir, "docs/guide")).map((p) => relative(join(pstackDir, "docs/guide"), p)).sort();
  const locGuides = walk(join(ROOT, "docs/guide")).map((p) => relative(join(ROOT, "docs/guide"), p)).sort();
  record(
    "guide-and-license-parity",
    JSON.stringify(upGuides) === JSON.stringify(locGuides) &&
      existsSync(join(ROOT, "LICENSE")) &&
      existsSync(join(ROOT, "LICENSES/cursor-team-kit/LICENSE")),
    `${locGuides.length}/${upGuides.length} guide assets + 2 licenses present`,
  );

  if (existsSync(claudeAdapterPath)) {
    const claudeMd = readFileSync(claudeAdapterPath, "utf8");
    const opencodeMd = readFileSync(join(ROOT, "docs/harness/opencode.md"), "utf8");
    const claudeSections = [...claudeMd.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
    const opencodeSections = [...opencodeMd.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
    const missingSections = claudeSections.filter((s) => !opencodeSections.includes(s));

    const claudeRows = [...claudeMd.matchAll(/^\| ([^|]+) \|/gm)]
      .map((m) => m[1].trim())
      .filter((cell) => cell !== "Cursor" && !/^-+$/.test(cell));
    const missingRows = claudeRows.filter((row) => {
      const token = row.split(",")[0].trim();
      return !opencodeMd.includes(token);
    });
    record(
      "adapter-claude-code-parity",
      missingSections.length === 0 && missingRows.length === 0,
      `${claudeSections.length - missingSections.length}/${claudeSections.length} sections, ${claudeRows.length - missingRows.length}/${claudeRows.length} table rows mapped (missingRows=[${missingRows.join("; ")}])`,
    );
  }
} else {
  record("upstream-checkout-present", false, `Upstream checkout not found at ${UPSTREAM}`);
}

const mdFiles = [
  "README.md",
  ...walk(join(ROOT, "docs")).map((p) => relative(ROOT, p)),
  ...walk(join(ROOT, "skills")).map((p) => relative(ROOT, p)),
  ...walk(join(ROOT, "agents")).map((p) => relative(ROOT, p)),
].filter((f) => f.endsWith(".md"));

const brokenLinks = [];
for (const file of mdFiles) {
  const text = readFileSync(join(ROOT, file), "utf8");
  for (const m of text.matchAll(LINK_RE)) {
    const href = m[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
    const [target, anchor] = href.split("#");
    const resolved = target ? posix.join(posix.dirname(file), target) : file;
    const disk = join(ROOT, resolved);
    if (!existsSync(disk)) {
      brokenLinks.push(`${file} -> ${href} (missing file)`);
    } else if (anchor && resolved.endsWith(".md") && !headingAnchors(disk).has(decodeURIComponent(anchor))) {
      brokenLinks.push(`${file} -> ${href} (missing anchor #${anchor})`);
    }
  }
}
record(
  "markdown-link-integrity",
  brokenLinks.length === 0,
  `${mdFiles.length} markdown files checked, ${brokenLinks.length} broken links${brokenLinks.length ? `: ${brokenLinks.slice(0, 5).join(", ")}` : ""}`,
);

for (const c of checks) {
  console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
}
if (failures.length > 0) {
  process.exit(1);
}
