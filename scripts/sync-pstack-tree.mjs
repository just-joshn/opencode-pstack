import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const MANAGED = ["skills", "agents", "docs/guide", "docs/harness/opencode.md", "plugin.json", "LICENSE"];
const ADAPTER = "docs/harness/opencode.md";

// Each edit must match the tree's adapter exactly once. `why` names the evidence for the change.
const ADAPTER_EDITS = [
  {
    why: "skill.ts resolve() loads a skill by ID even when disable-model-invocation hides it from the list",
    old: "| `read` `<pstack>/skills/<name>/SKILL.md` and follow it. pstack skills set `disable-model-invocation: true`, so the `skill` tool does not list them. When you tell the user to type it, write `@<name>`. |",
    new: "| Call `skill` with `{\"id\":\"<name>\"}`, or `read` `<pstack>/skills/<name>/SKILL.md`, and follow it. pstack skills set `disable-model-invocation: true`, so OpenCode leaves them out of the advertised skill list, but `skill` still loads one by its ID. When you tell the user to type it, write `@<name>`. |",
  },
  {
    why: "the subagent tool's model field says never to set it unless the user asked for that model",
    old: "Pass `model` on every `subagent` call that starts `poteto-agent`, mapped with the Models table. |",
    new: "Pass `model` only when the role's line in the model rule names a real model, mapped with the Models table. The user confirmed that line in `setup-pstack`, so it counts as the explicit choice the `subagent` tool requires. Otherwise omit `model`, so the agent runs on the session model, and say so. |",
  },
  {
    why: "same model-field contract, for a missing rule",
    old: "If the file or the role's line is missing, use the skill's default slug. |",
    new: "If the file or the role's line is missing, treat the skill's default slug as a suggestion. Omit `model` and say so, because the `subagent` tool takes `model` only for a choice the user made. |",
  },
  {
    why: "an undetected default is a choice for the user, not a silent fallback",
    old: "A default with no detected `id` is `inherit-parent`.",
    new: "A default with no detected `id` needs a choice. Offer `inherit-parent`.",
  },
  {
    why: "git refuses to check out a branch that another worktree has checked out",
    old: "| `cloud_base_branch: <b>` | Tell the worker to check out `<b>` first. |",
    new: "| `cloud_base_branch: <b>` | Create the worker's worktree at `<b>` before you start it, with `git worktree add -b <new-branch> <path> <b>`, and check its HEAD. Do not tell the worker to check out `<b>`, because Git refuses a branch that another worktree has checked out. Never switch the parent's checkout. |",
  },
  {
    why: "subagent.ts rejects a sessionID that is not a child of the calling session",
    old: "| `resume` | Pass the `sessionID` that the earlier `subagent` call returned. |",
    new: "| `resume` | Pass the `sessionID` that the earlier `subagent` call returned, only in poteto-mode's resume cases. OpenCode accepts only a child of the current session. |",
  },
  {
    why: "shell.ts sets OPENCODE_SESSION_ID; the newest session can belong to a concurrent chat",
    old: "The newest session whose `directory` is the workspace is the current session. Run `opencode session export <id>` to print one session as JSON.",
    new: "The current session's ID is in the `OPENCODE_SESSION_ID` environment variable of `shell`. Do not take the newest session as the current one, because another session in the same workspace can be newer. Run `opencode session export <id>` to print one session as JSON, and add `--sanitize` when you share it.",
  },
  {
    why: "this package registers skills through a plugin, so the skills array can be empty; the skill tool reports the real directory",
    old: "| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | The paths in the `skills` array of `~/.config/opencode/opencode.json` or `opencode.jsonc`, and the `plugin.json` in the parent of each of those `skills/` folders. |",
    new: "| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Call `skill` with `{\"id\":\"poteto-mode\"}`. The base directory it reports is `<pstack>/skills/poteto-mode`, and `<pstack>/plugin.json` holds the version. This works whether the npm plugin or the `skills` array installed pstack. |",
  },
  {
    why: "opencode-pstack 0.6.0 wrote the rule to rules/pstack-models.md as provider/model#variant",
    old: "- Defaults. Map each default slug with the rows above:",
    new: "- Load. If `~/.config/opencode/pstack-models.md` is missing and `~/.config/opencode/rules/pstack-models.md` exists, opencode-pstack 0.6.0 wrote it. Read its role values as the current choices and rewrite each `<id>#<effort>` as `<id> <effort>`. After you write the new rule, remove the old path from the `instructions` array. Leave the old file in place.\n- Defaults. Map each default slug with the rows above:",
  },
  {
    why: "pstack skills use these Cursor names and the tree's adapter leaves them unmapped",
    old: "| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |",
    new: [
      "| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |",
      "| Cursor `/loop` | Use an OpenCode automation only when the session offers one and the user allows unattended runs. Keep the finish condition, interval, and stop rule. Otherwise skip with the line. |",
      "| Custom Mode, Option+Enter, Alt+Enter | Attach `@poteto-mode` to each task. OpenCode has no persistent mode. |",
      "| `/visualize`, the built-in `/create-skill` | Draw a Mermaid chart for `/visualize`. For `/create-skill`, write a `SKILL.md` under `.opencode/skills/<name>/`. |",
      "| Other Cursor commands, plugins, or MCP tools, such as `/deslop`, `control-ui`, `control-cli`, `/in-cloud` | Use an installed equivalent only when it does the same job with the same permissions. Otherwise skip with the line. Do not invent a replacement. |",
    ].join("\n"),
  },
];

const [tree, mode = "--check", ...extra] = process.argv.slice(2);
if (!tree || !["--check", "--write"].includes(mode) || extra.length) {
  console.error("Usage: node scripts/sync-pstack-tree.mjs <pstack OpenCode tree> [--check|--write]");
  process.exit(1);
}

function files(base, path) {
  const full = join(base, path);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full).filter((name) => name !== ".DS_Store").flatMap((name) => files(base, join(path, name)));
}

function adaptAdapter(text) {
  for (const { why, old, new: replacement } of ADAPTER_EDITS) {
    const count = text.split(old).length - 1;
    if (count !== 1) throw new Error(`Adapter edit matched ${count} times (${why}): ${old.slice(0, 80)}`);
    text = text.replace(old, () => replacement);
  }
  return text;
}

function pruneEmpty(directory) {
  for (const name of readdirSync(directory)) {
    const child = join(directory, name);
    if (statSync(child).isDirectory()) pruneEmpty(child);
  }
  if (!readdirSync(directory).length) rmSync(directory, { recursive: true });
}

const wanted = new Map();
for (const path of MANAGED.flatMap((entry) => files(tree, entry))) {
  let bytes = readFileSync(join(tree, path));
  if (path === ADAPTER) bytes = Buffer.from(adaptAdapter(bytes.toString()));
  wanted.set(path, { bytes, executable: (statSync(join(tree, path)).mode & 0o111) !== 0 });
}
if (!wanted.has(ADAPTER)) throw new Error(`No ${ADAPTER} in ${tree}`);

const changed = [];
for (const [path, { bytes, executable }] of wanted) {
  const target = join(root, path);
  const same = existsSync(target) && bytes.equals(readFileSync(target)) &&
    executable === ((statSync(target).mode & 0o111) !== 0);
  if (!same) changed.push(path);
}
const removed = MANAGED.flatMap((entry) => files(root, entry)).filter((path) => !wanted.has(path));

for (const path of changed) {
  console.log(`write  ${path}`);
  if (mode !== "--write") continue;
  const { bytes, executable } = wanted.get(path);
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
  chmodSync(join(root, path), executable ? 0o755 : 0o644);
}
for (const path of removed) {
  console.log(`remove ${path}`);
  if (mode === "--write") rmSync(join(root, path));
}
if (mode === "--write") pruneEmpty(join(root, "skills"));

console.log(`${tree}: ${wanted.size} files, ${changed.length} ${mode === "--write" ? "written" : "different"}, ${removed.length} ${mode === "--write" ? "removed" : "extra"}.`);
if (mode === "--check" && (changed.length || removed.length)) process.exitCode = 1;
