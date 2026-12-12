import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const upstream = "69cc6836c79e0fe9ec02748f638d76b2caf0f554"
const github = "https://github.com/cursor/plugins"
const root = fileURLToPath(new URL("../", import.meta.url))
const adapter = "docs/harness/opencode.md"
const generated = ["agents", "skills", "docs/guide", "LICENSE", "LICENSES/cursor-team-kit.txt"]
const kitSkills = ["control-cli", "control-ui", "deslop"]
const adapterLine = `In OpenCode, read [the OpenCode adapter](../../${adapter}) once per session before you follow this skill. The adapter overrides Cursor-specific tools, paths, and instructions.`
const markdownLink = /\]\(([^)\s]+)\)/g
const namedSkillRoute = /the \*\*([a-z0-9]+(?:-[a-z0-9]+)*)\*\* skill|`\/([a-z0-9]+(?:-[a-z0-9]+)*)`/g
const cursorMappings = [
  [/`Task`|\bTask (tool|subagent|call)/, "`Task`"],
  [/AskQuestion/, "`AskQuestion`"],
  [/\btodo ?list\b/i, "Open a todolist"],
  [/`(?:Grep|Glob)`/, "`Grep`, `Glob`"],
  [/generalPurpose/, "`subagent_type: generalPurpose`"],
  [/poteto-agent|comment-sicko/, "`poteto-agent`, `comment-sicko`"],
  [/readonly: true|readonly\/Ask/, "`readonly: true`"],
  [/readonly: false/, "`readonly: false`"],
  [/environment: "cloud"/, '`environment: "cloud"`'],
  [/environment: "local"/, '`environment: "local"`'],
  [/cloud_base_branch/, "`cloud_base_branch:"],
  [/run_in_background/, "`run_in_background: true`"],
  [/`resume`/, "`resume`"],
  [/file_attachments/, "`file_attachments`"],
  [/\bclaude-[a-z]+-\d/, "`claude-<family>"],
  [/\b(?:gemini|grok|gpt)-\d/, "A `gemini-*` or other non-Claude slug"],
  [/inherit-parent/, "`auto` or `inherit-parent`"],
  [/pstack-models\.mdc/, "The `pstack-models.mdc` rule"],
  [/\.cursor\/skills/, "`.cursor/skills/`"],
  [/\.cursor\/plugins|\.cursor-plugin/, "`~/.cursor/plugins/`"],
  [/\.cursor\/rules|always-applied rule/, "`.cursor/rules/*.mdc`"],
  [/github\.com\/cursor\/plugins\/blob\/main\/pstack\//, "`https://github.com/cursor/plugins/blob/main/pstack/"],
  [/agent-transcripts|\.cursor\/projects/, "Transcripts in"],
  [/Cursor [Aa]utomation|cursor\.(sh|com)\/automations/, "Cursor Automations:"],
  [/Bugbot/, "Bugbot"],
  [/[Cc]loud [Aa]gent/, "Cursor cloud agents"],
  [/built-in PR tool/, "A built-in PR tool"],
]

function read(path) {
  return { bytes: readFileSync(path), executable: (statSync(path).mode & 0o111) !== 0 }
}

function filesUnder(root, path) {
  if (!existsSync(join(root, path))) return []
  const info = statSync(join(root, path))
  if (!info.isDirectory()) return [path]
  return readdirSync(join(root, path))
    .filter((name) => name !== ".DS_Store" && name !== "node_modules")
    .sort()
    .flatMap((name) => filesUnder(root, posix.join(path, name)))
}

function cursorTerms(markdown) {
  return [...markdown.matchAll(/^\| (.+?) \|/gm)]
    .map(([, term]) => term)
    .filter((term) => term !== "Cursor" && term !== "---")
}

function findWrappedSkills(files, guideTerms) {
  const wrappedSkills = new Set()
  const required = new Set()
  for (const [path, { bytes }] of files) {
    const skill = path.match(/^skills\/([^/]+)\/.*\.md$/)?.[1]
    if (!skill) continue
    const entry = `skills/${skill}/SKILL.md`
    if (!files.has(entry)) continue

    const text = bytes.toString("utf8")
    const mappings = cursorMappings.filter(([pattern]) => pattern.test(text)).map(([, fragment]) => fragment)
    const hasBareRoute = text.split("\n").some((line) =>
      [...line.matchAll(namedSkillRoute)].some(([, bold, command]) => {
        const name = bold ?? command
        return name !== skill && files.has(`skills/${name}/SKILL.md`) && !line.includes(`(../${name}/`)
      })
    )
    if (hasBareRoute) mappings.push("Run another pstack skill")
    for (const fragment of mappings) required.add(fragment)
    if (mappings.length) wrappedSkills.add(entry)
  }
  const missing = [...required].filter((fragment) => !guideTerms.some((term) => term.startsWith(fragment)))
  if (missing.length) throw new Error(`OpenCode adapter has no row for:\n${missing.join("\n")}`)
  return wrappedSkills
}

function render(source) {
  const pstack = join(source, "pstack")
  const kit = join(source, "cursor-team-kit")
  const files = new Map()
  for (const path of ["agents", "skills", "docs/guide", "LICENSE"]) {
    const inputs = filesUnder(pstack, path)
    if (!inputs.length) throw new Error(`Missing upstream input: ${join(pstack, path)}`)
    for (const input of inputs) files.set(input, { ...read(join(pstack, input)), origin: pstack })
  }
  const wrappedSkills = findWrappedSkills(files, cursorTerms(readFileSync(join(root, adapter), "utf8")))
  for (const id of kitSkills) {
    const path = `skills/${id}`
    if (!existsSync(join(kit, path, "SKILL.md"))) throw new Error(`Missing upstream skill: ${id}`)
    for (const input of filesUnder(kit, path)) files.set(input, { ...read(join(kit, input)), origin: kit })
  }
  files.set("LICENSES/cursor-team-kit.txt", read(join(kit, "LICENSE")))

  for (const [path, entry] of files) {
    if (path === "skills/poteto-mode/scripts/worktree-audit.sh") {
      const text = entry.bytes.toString("utf8")
        .replace(/# GNU coreutils[\s\S]*?(?=# PR state)/, "")
        .replace(/# Transcripts dir:[\s\S]*?(?=now=)/, "")
        .replace(/\t# Most recent chat[\s\S]*?(?=\tcase "\$dirty")/, [
          '\tlast=$(opencode api session.list --param "directory=$wt" --param limit=1 --param order=desc 2>/dev/null \\',
          `\t\t| jq -r '.data[0].time.updated // empty | (. / 1000 | floor | strftime("%Y-%m-%d"))' 2>/dev/null)`,
          '\tlast=${last:-unknown}',
          "",
          "",
        ].join("\n"))
        .replace(/\t\t\tif \[ "\$recent" = yes \][\s\S]*?(?= ;;)/,
          '\t\t\tif [ "$merged" = YES ] || [ "$pr" != "-" ]; then bucket=verify-session-usage\n\t\t\telse bucket=review; fi')
        .replaceAll(`awk '/^worktree /{print $2`, `awk '/^worktree /{print substr($0, 10)`)
        .replace("| while read -r wt;", "| while IFS= read -r wt;")
      entry.bytes = Buffer.from(text)
    }
    if (!path.endsWith(".md")) continue
    let text = entry.bytes.toString("utf8")
    if (wrappedSkills.has(path) || /^skills\/(?!principle-)[^/]+\/SKILL\.md$/.test(path)) {
      text = text.replace(/^---\n[\s\S]*?\n---\n(?:\n# [^\n]+\n)?/, (opening) => (
        `${opening}\n${adapterLine}\n`
      ))
    }
    if (path.startsWith("agents/")) {
      text = text.replace(/^---\n([\s\S]*?)\n---/, (_, header) => (
        `---\n${header.replace(/^(?:is_background|model):.*\n?/gm, "").trimEnd()}\nmode: subagent\n---`
      ))
    }
    if (path === "agents/poteto-agent.md") {
      text = text.replace(/\bTask spawn\b/, "subagent launch")
        .replace(/With no path, before any other work, search [^\n]+?(?= Navigate to a leaf)/,
          "If your parent gave you no path, load the `poteto-mode` skill by ID.")
    }
    if (path === "skills/poteto-help/SKILL.md") {
      text = text.replace(/^1\. Install with .+$/m, "1. Follow the [OpenCode installation steps](../../README.md#install).")
        .replace(/^pstack is built for Cursor, and it also installs in Claude Code .+$/m,
          "In OpenCode, slash commands also accept the `pstack:` prefix, as in `/pstack:poteto-mode`. The [OpenCode adapter](../../docs/harness/opencode.md) maps the Cursor names and explains how to report a skipped Cursor-only step.")
    }
    if (path === "skills/poteto-mode/playbooks/worktree-cleanup.md") {
      text = text.replace("The transcript scan is slow, so background it.",
        "The script queries OpenCode for each worktree's most recent session. `unknown` is inconclusive.")
        .replace("since a hand-typed `myrepo-worktrees/x` misses one that lives at `.cursor/worktrees/myrepo/x`",
          "because OpenCode can configure the worktree directory")
        .replaceAll("verify-recent-chat", "verify-session-usage")
        .replace("The lever has marked `safe` a worktree the user had pinned, so the pinned set wins.",
          "Ask the operator about pinned sessions if the sidebar is unavailable.")
        .replace("For every `verify-session-usage` row, or anything you doubt, fan subagents out to read the transcripts",
          "For every `verify-session-usage` row, or anything you doubt, use the OpenCode adapter to identify in-scope sessions and fan subagents out to read them")
        .replace(/^5\. Prune the confirmed set\..*$/m,
          "5. Prune the confirmed set. Use OpenCode's worktree removal for worktrees it manages. Use `git worktree remove <path>` for other Git worktrees. If removal reports uncommitted or untracked files, show the operator and obtain a decision before forcing removal. Confirm with `df -h /` and re-list.")
        .replace(/, `~\/Library\/Application Support\/Cursor` \(`state\.vscdb\.backup`, and `snapshots\/roots\/<root>` where a `<root>` named for a folder you opened as a workspace balloons\)/, "")
    }
    if (path === "docs/guide/01-setup.md") {
      text = text.replace(/## Install the plugin\n[\s\S]*?(?=## Pick your models)/,
        "## Install the plugin\n\nFollow [the OpenCode installation steps](../../README.md#install).\n\n")
        .replace("~/.cursor/rules/pstack-models.mdc", "~/.config/opencode/rules/pstack-models.md")
        .replace(".cursor/skills/verify-<app>/", ".opencode/skills/verify-<app>/")
        .replace(/^Watch the todo list\.[^\n]+/m,
          "Follow the todo list when enabled, or the checklist in the conversation. The first items come from the Feature playbook.")
        .replace(/From here you can type normal follow-ups\.[^\n]+/,
          "Follow up in the same session. Use `/poteto-mode` again when you start a new task.")
    }
    if (path.startsWith("docs/guide/")) {
      text = text.replace(/^(# .+\n)/, `$1\nThe [OpenCode adapter](../harness/opencode.md) maps the Cursor examples in this guide.\n`)
    }

    const upstreamDir = entry.origin === kit ? "cursor-team-kit" : "pstack"
    text = text.replace(markdownLink, (link, href) => {
      const target = href.split(/[?#]/, 1)[0]
      if (!target || /^(?:[a-z]+:|\/)/i.test(target)) return link
      const local = posix.normalize(posix.join(posix.dirname(path), target)).replace(/\/$/, "")
      const suffix = href.slice(target.length)
      if (local === "docs/harness/claude-code.md") return `](${posix.relative(posix.dirname(path), adapter)}${suffix})`
      if (files.has(local) || [...files.keys()].some((key) => key.startsWith(`${local}/`))) return link
      if (local === adapter || local === "README.md") return link
      const repositoryPath = posix.normalize(posix.join(upstreamDir, local))
      const original = join(source, repositoryPath)
      if (repositoryPath.startsWith("../") || !existsSync(original)) return link
      const kind = statSync(original).isDirectory() ? "tree" : "blob"
      return `](${github}/${kind}/${upstream}/${repositoryPath}${suffix})`
    })
    entry.bytes = Buffer.from(text)
  }
  return files
}

const args = process.argv.slice(2)
const check = args[0] === "--check"
if (check) args.shift()
if (args.length > 1 || args[0]?.startsWith("-")) {
  throw new Error("Usage: node scripts/generate-pstack-harness-trees.mjs [--check] [cursor-plugins-directory]")
}

let scratch
try {
  let source
  if (args.length) {
    source = resolve(args[0])
    const revision = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    const changes = execFileSync("git", [
      "-C", source, "status", "--porcelain=v1", "--untracked-files=all", "--", "pstack", "cursor-team-kit",
    ], { encoding: "utf8" })
    if (revision !== upstream || changes) {
      throw new Error(`The source checkout must be at ${upstream}, with clean pstack and cursor-team-kit trees.`)
    }
  } else {
    scratch = mkdtempSync(join(tmpdir(), "pstack-upstream-"))
    const archive = join(scratch, "source.tar.gz")
    execFileSync("curl", ["-fLsS", "--retry", "2", "-o", archive, `https://codeload.github.com/cursor/plugins/tar.gz/${upstream}`])
    execFileSync("tar", ["-xzf", archive, "-C", scratch, "--strip-components=1"])
    source = scratch
  }

  const expected = render(source)
  if (check) {
    const actual = generated.flatMap((path) => filesUnder(root, path))
    const drift = [...new Set([...expected.keys(), ...actual])].filter((path) => {
      if (!expected.has(path) || !existsSync(join(root, path))) return true
      const have = read(join(root, path))
      const want = expected.get(path)
      return have.executable !== want.executable || !have.bytes.equals(want.bytes)
    })
    if (drift.length) {
      console.error(`Generated files differ. Run npm run generate.\n${drift.join("\n")}`)
      process.exitCode = 1
    } else {
      console.log(`Generated pstack files match ${upstream}.`)
    }
  } else {
    for (const path of generated) rmSync(join(root, path), { recursive: true, force: true })
    for (const [path, { bytes, executable }] of expected) {
      const target = join(root, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
      chmodSync(target, executable ? 0o755 : 0o644)
    }
  }
} finally {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
}
