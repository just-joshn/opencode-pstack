import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const upstreamTree = "harness/pstack/claude-code/skills";
const claudePreamble = "In Claude Code, read [the Claude Code adapter](../../docs/harness/claude-code.md) once per session before you follow this skill. It maps the Cursor names in pstack skills to Claude Code.";
const openCodePreamble = "Read [the OpenCode adapter](../../docs/harness/opencode.md) once per session before following this skill. Its mappings apply to the Cursor instructions below and in supporting files.";
const setupPreamble = "Read the [OpenCode setup substitutions](../../docs/harness/opencode.md#setup-pstack) before following this skill. They take precedence over the Cursor paths, model syntax, and tool names below.";
const openCodeHelp = "In OpenCode, load a skill with `@<skill-id>`, for example `@poteto-mode`. The [OpenCode adapter](../../docs/harness/opencode.md) maps the Cursor instructions and lists steps that require a Cursor service.";

const [checkout, mode = "--check", ...extra] = process.argv.slice(2);
if (!checkout || !["--check", "--write"].includes(mode) || extra.length) {
  console.error("Usage: node scripts/generate-pstack-harness-tree.mjs <cursor/plugins checkout> [--check|--write]");
  process.exit(1);
}

const git = (...args) => execFileSync("git", ["-C", checkout, ...args]);
const source = git("rev-parse", "HEAD").toString().trim();
const tree = `${source}:${upstreamTree}`;
const entries = git("ls-tree", "-rz", tree).toString().split("\0").filter(Boolean);
if (!entries.length) throw new Error(`No upstream skill files at ${tree}`);

function adaptSkill(path, text) {
  text = text.replace(claudePreamble, path === "setup-pstack/SKILL.md" ? setupPreamble : openCodePreamble);
  if (path === "ketchup/SKILL.md" && !text.includes(openCodePreamble)) {
    text = text.replace("# Ketchup\n\n", `# Ketchup\n\n${openCodePreamble}\n\n`);
  }
  if (path === "poteto-help/SKILL.md") {
    text = text.replace(
      /^pstack is built for Cursor, and it also installs in Claude Code[^\n]+\n\nOther tools can read the skills[^\n]+/m,
      openCodeHelp,
    );
  }
  if (text.includes("docs/harness/claude-code.md")) {
    throw new Error(`${path} still refers to the Claude Code adapter.`);
  }
  return text;
}

const drift = [];
for (const entry of entries) {
  const [, fileMode, blob, path] = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(entry) ?? [];
  if (!path) throw new Error(`Expected an upstream regular file: ${entry}`);
  const destination = join(root, "skills", path);
  for (let directory = dirname(destination); directory !== root; directory = dirname(directory)) {
    if (lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink: ${directory}`);
    }
  }
  const current = lstatSync(destination, { throwIfNoEntry: false });
  if (current && !current.isFile()) throw new Error(`Expected a regular file: ${destination}`);

  let bytes = git("cat-file", "blob", blob);
  if (path.endsWith("/SKILL.md")) bytes = Buffer.from(adaptSkill(path, bytes.toString()));
  const executable = fileMode === "100755";
  if (!current || !bytes.equals(readFileSync(destination)) ||
      executable !== ((current.mode & 0o111) !== 0)) {
    drift.push({ path, destination, bytes, executable });
  }
}

for (const { path, destination, bytes, executable } of drift) {
  console.log(`skills/${path}`);
  if (mode === "--write") {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
    chmodSync(destination, executable ? 0o755 : 0o644);
  }
}
console.log(`${source}: ${entries.length} shared skill files, ${drift.length} ${mode === "--write" ? "updated" : "different"}.`);
if (mode === "--check" && drift.length) process.exitCode = 1;
