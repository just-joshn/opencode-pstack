#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PINNED_COMMIT = "ea36ce9a157adb2d05bcf9b7aa757e5c4b259edc";
const GITHUB = "https://github.com/cursor/plugins";
const ADAPTER = "docs/harness/opencode.md";
const GUIDE = "docs/guide";
const DEPENDENCY_SKILLS = ["control-cli", "control-ui", "deslop"];
const LINK = /\]\(([^)\s]+)\)/g;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const TERMS = [
  { key: "`Task`", re: /`Task`|\bTask (tool|subagent|call)/ },
  { key: "`AskQuestion`", re: /AskQuestion/ },
  { key: "todolist", re: /\btodo ?list\b/i },
  { key: "generalPurpose", re: /generalPurpose/ },
  { key: "poteto-agent", re: /poteto-agent/ },
  { key: "comment-sicko", re: /comment-sicko/ },
  { key: "`readonly: true`", re: /readonly: (true|false)|readonly\/Ask/ },
  { key: "`environment: \"cloud\"`", re: /environment: "(cloud|local)"/ },
  { key: "cloud_base_branch", re: /cloud_base_branch/ },
  { key: "`run_in_background: true`", re: /run_in_background/ },
  { key: "`resume`", re: /`resume`/ },
  { key: "`file_attachments`", re: /file_attachments/ },
  { key: "claude-", re: /\bclaude-[a-z]+-\d/ },
  { key: "grok-", re: /\bgrok-\d/ },
  { key: "gpt-", re: /\bgpt-\d/ },
  { key: "inherit-parent", re: /inherit-parent/ },
  { key: "pstack-models.mdc", re: /pstack-models\.mdc/ },
  { key: ".cursor/skills/", re: /\.cursor\/skills/ },
  { key: "~/.cursor/plugins/", re: /\.cursor\/plugins|\.cursor-plugin/ },
  { key: ".cursor/rules/", re: /\.cursor\/rules|always-applied rule/ },
  { key: "agent-transcripts", re: /agent-transcripts|\.cursor\/projects/ },
  { key: "Cursor-only features", re: /Bugbot|Cursor [Aa]utomation|cursor\.(sh|com)\/automations|[Cc]loud [Aa]gent|built-in PR tool/ },
];
const ROUTE_KEY = "Run another pstack skill";

const AGENT_PERMISSIONS = {
  "poteto-agent": [
    { action: "question", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "deny" },
    { action: "read", resource: ".env.*", effect: "deny" },
    { action: "read", resource: "*/.env.*", effect: "deny" },
    { action: "read", resource: "*.envrc", effect: "deny" },
    { action: "read", resource: ".envrc.*", effect: "deny" },
    { action: "read", resource: "*/.envrc.*", effect: "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ],
  "comment-sicko": [
    { action: "*", resource: "*", effect: "deny" },
    { action: "skill", resource: "why", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*/.ssh/*", effect: "deny" },
    { action: "external_directory", resource: "*/.aws/*", effect: "deny" },
    { action: "external_directory", resource: "*/.gnupg/*", effect: "deny" },
    { action: "external_directory", resource: "*/.local/share/opencode/*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "deny" },
    { action: "read", resource: ".env.*", effect: "deny" },
    { action: "read", resource: "*/.env.*", effect: "deny" },
    { action: "read", resource: "*.envrc", effect: "deny" },
    { action: "read", resource: ".envrc.*", effect: "deny" },
    { action: "read", resource: "*/.envrc.*", effect: "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "read", resource: "*.ssh/*", effect: "deny" },
    { action: "read", resource: "*id_rsa", effect: "deny" },
    { action: "read", resource: "*id_ed25519", effect: "deny" },
    { action: "read", resource: "*id_ecdsa", effect: "deny" },
    { action: "read", resource: "*id_dsa", effect: "deny" },
    { action: "read", resource: "*.aws/*", effect: "deny" },
    { action: "read", resource: "*.gnupg/*", effect: "deny" },
    { action: "read", resource: "*.netrc", effect: "deny" },
    { action: "read", resource: "*gh/hosts.yml", effect: "deny" },
    { action: "read", resource: "*opencode/auth.json", effect: "deny" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
  ],
};

function parseArgs(argv) {
  let check = false;
  let upstream = process.env.CURSOR_PLUGINS_DIR ?? "/tmp/cursor-plugins-upstream";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") check = true;
    else if (argv[i] === "--upstream" && argv[i + 1]) upstream = argv[++i];
    else if (argv[i] === "--revision") {
      console.log(PINNED_COMMIT);
      process.exit(0);
    } else if (!argv[i].startsWith("-")) upstream = argv[i];
  }
  return { check, upstream: resolve(upstream) };
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (name === ".DS_Store" || name === "node_modules") return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

function readEntry(path) {
  return { bytes: readFileSync(path), executable: (statSync(path).mode & 0o111) !== 0 };
}

function buildAgent(path) {
  const raw = readFileSync(path, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error(`Agent missing frontmatter: ${path}`);
  const fields = parse(match[1]);
  const body = match[2].trim();
  const baseName = fields.name;
  const permissions = AGENT_PERMISSIONS[baseName];
  if (!permissions) throw new Error(`No OpenCode permission profile defined for agent: ${baseName}`);
  const frontmatter = {
    name: `pstack/${baseName}`,
    description: fields.description,
    mode: "subagent",
    permissions,
  };
  const rendered = `---\n${stringify(frontmatter).trimEnd()}\n---\n\n${body}\n`;
  return { bytes: Buffer.from(rendered, "utf8"), executable: false };
}

function main() {
  const { check, upstream } = parseArgs(process.argv.slice(2));
  const pstack = join(upstream, "pstack");
  const teamKit = join(upstream, "cursor-team-kit");
  const pstackSkillsDir = join(pstack, "skills");
  const required = [
    pstackSkillsDir,
    join(pstack, "agents"),
    join(pstack, GUIDE),
    join(pstack, "LICENSE"),
    join(teamKit, "LICENSE"),
    ...DEPENDENCY_SKILLS.map((name) => join(teamKit, "skills", name)),
  ];
  const missing = required.filter((p) => !existsSync(p));
  if (missing.length > 0) {
    for (const p of missing) console.error(`FAIL missing required upstream input ${p}`);
    process.exit(1);
  }
  if (existsSync(join(upstream, ".git"))) {
    const head = execFileSync("git", ["-C", upstream, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (head !== PINNED_COMMIT) {
      console.error(`FAIL upstream HEAD ${head} does not match pinned commit ${PINNED_COMMIT}`);
      process.exit(1);
    }
  }

  const pstackSkills = readdirSync(pstackSkillsDir)
    .filter((name) => existsSync(join(pstackSkillsDir, name, "SKILL.md")))
    .sort();
  const allSkills = [...pstackSkills, ...DEPENDENCY_SKILLS].sort();

  const skillDirs = new Map([
    ...pstackSkills.map((name) => [name, join(pstackSkillsDir, name)]),
    ...DEPENDENCY_SKILLS.map((name) => [name, join(teamKit, "skills", name)]),
  ]);

  function classify(skill) {
    const dir = skillDirs.get(skill);
    const others = allSkills.filter((name) => name !== skill).join("|");
    const route = new RegExp(`the \\*\\*(?<bold>${others})\\*\\* skill|\`/(?<command>${others})\``, "g");
    const linksToSkill = (line, name) => line.includes(`(../${name}/`);
    const namesBareSkill = (line) =>
      [...line.matchAll(route)].some(({ groups }) => !linksToSkill(line, groups.bold ?? groups.command));
    const usesCursorNames = new Set();
    for (const filePath of walk(dir).filter((p) => p.endsWith(".md"))) {
      const text = readFileSync(filePath, "utf8");
      for (const term of TERMS) if (term.re.test(text)) usesCursorNames.add(term.key);
      if (text.split("\n").some(namesBareSkill)) usesCursorNames.add(ROUTE_KEY);
    }
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    const wrap = usesCursorNames.size > 0 && /^# /m.test(text);
    return { usesCursorNames, wrap };
  }

  const classes = new Map(allSkills.map((skill) => [skill, classify(skill)]));
  const problems = [];
  const users = new Map();
  for (const [skill, { usesCursorNames, wrap }] of classes) {
    if (usesCursorNames.size > 0 && !wrap) problems.push(`skills/${skill}/SKILL.md uses Cursor names but has no H1`);
    for (const key of usesCursorNames) users.set(key, [...(users.get(key) ?? []), skill]);
    const frontmatter = readFileSync(join(skillDirs.get(skill), "SKILL.md"), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const name = frontmatter.match(/^name:(.*)$/m)?.[1].trim().replace(/^(["'])(.*)\1$/, "$2");
    if (name !== skill) problems.push(`skills/${skill}/SKILL.md has name ${JSON.stringify(name ?? "")}, not ${skill}`);
    if (!SKILL_NAME.test(skill) || skill.length > 64) problems.push(`skills/${skill} is not valid kebab-case <= 64 chars`);
  }

  const adapterText = readFileSync(join(ROOT, ADAPTER), "utf8");
  for (const [key, using] of users) {
    if (!adapterText.includes(key)) {
      problems.push(`OpenCode adapter (${ADAPTER}) has no row for ${key}, used by ${using.join(", ")}`);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`FAIL ${problem}`);
    process.exit(1);
  }

  const files = new Map();
  for (const [skill, dir] of skillDirs) {
    for (const filePath of walk(dir)) {
      files.set(`skills/${skill}/${relative(dir, filePath)}`, readEntry(filePath));
    }
  }
  for (const filePath of walk(join(pstack, "agents"))) {
    const rel = relative(pstack, filePath);
    files.set(rel, rel.endsWith(".md") ? buildAgent(filePath) : readEntry(filePath));
  }
  for (const filePath of walk(join(pstack, GUIDE))) {
    files.set(relative(pstack, filePath), readEntry(filePath));
  }
  files.set("LICENSE", readEntry(join(pstack, "LICENSE")));
  files.set("LICENSES/cursor-team-kit/LICENSE", readEntry(join(teamKit, "LICENSE")));

  const adapterLine =
    `In OpenCode, read [the OpenCode adapter](../../${ADAPTER}) once per session before you follow this skill. ` +
    "It maps the Cursor names in pstack skills to OpenCode.";
  for (const [skill, { wrap }] of classes) {
    if (!wrap) continue;
    const key = `skills/${skill}/SKILL.md`;
    const text = files.get(key).bytes.toString("utf8");
    files.get(key).bytes = Buffer.from(text.replace(/^(# .*)\n+/m, `$1\n\n${adapterLine}\n\n`), "utf8");
  }

  const has = (target) =>
    target === ADAPTER ||
    target === "README.md" ||
    files.has(target) ||
    [...files.keys()].some((k) => k.startsWith(`${target}/`));

  const resolveUpstream = (from, href) => {
    const target = href.replace(/[#?].*/, "");
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
    const joined = posix.join(posix.dirname(from), target).replace(/\/$/, "");
    return existsSync(join(pstack, joined)) ? joined : undefined;
  };

  for (const [relPath, entry] of files) {
    if (!relPath.endsWith(".md")) continue;
    const rewritten = entry.bytes.toString("utf8").replace(LINK, (full, href) => {
      const target = resolveUpstream(relPath, href);
      if (!target || target.split("/")[0] === ".." || has(target)) return full;
      const kind = statSync(join(pstack, target)).isDirectory() ? "tree" : "blob";
      return `](${GITHUB}/${kind}/main/pstack/${target}${href.slice(href.search(/[#?]|$/))})`;
    });
    entry.bytes = Buffer.from(rewritten, "utf8");
  }

  const dangling = [];
  for (const [relPath, entry] of files) {
    if (!relPath.endsWith(".md")) continue;
    for (const [, href] of entry.bytes.toString("utf8").matchAll(LINK)) {
      const target = resolveUpstream(relPath, href);
      if (target && !has(target)) dangling.push(`${relPath} links to ${href}, missing from generated tree`);
    }
  }
  if (dangling.length > 0) {
    for (const item of dangling) console.error(`FAIL ${item}`);
    process.exit(1);
  }

  const managedRoots = ["skills", "agents", "docs/guide", "LICENSES", "LICENSE"];
  if (check) {
    const onDisk = new Map();
    for (const item of managedRoots) {
      const full = join(ROOT, item);
      if (!existsSync(full)) continue;
      if (statSync(full).isDirectory()) {
        for (const p of walk(full)) onDisk.set(relative(ROOT, p), readEntry(p));
      } else {
        onDisk.set(item, readEntry(full));
      }
    }
    const drifted = [...new Set([...files.keys(), ...onDisk.keys()])].sort().filter((k) => {
      const [want, have] = [files.get(k), onDisk.get(k)];
      return !want || !have || !want.bytes.equals(have.bytes) || want.executable !== have.executable;
    });
    if (drifted.length > 0) {
      for (const p of drifted.slice(0, 20)) console.error(`DRIFT ${p}`);
      console.error(`Generated tree is out of date (${drifted.length} files). Run node scripts/generate-opencode-pstack.mjs`);
      process.exit(1);
    }
    console.log(`opencode-pstack generated tree matches upstream (${allSkills.length} skills, 2 agents, ${files.size} files).`);
    return;
  }

  for (const item of managedRoots) rmSync(join(ROOT, item), { recursive: true, force: true });
  for (const [relPath, { bytes, executable }] of files) {
    const dest = join(ROOT, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    chmodSync(dest, executable ? 0o755 : 0o644);
  }
  const wrapped = [...classes.values()].filter(({ wrap }) => wrap).length;
  console.log(`Generated ${allSkills.length} skills (${wrapped} with OpenCode adapter header), 2 agents, ${files.size} total files.`);
}

main();
