# Changelog

## 0.8.3 - 2026-12-08

### Fixed

- The bundled agents' denies now hold when your `opencode.json` allows the action. Before, a top-level `read * allow` or `* allow` rule let both agents read `.env` files and let `pstack/comment-sicko` edit, write, and run shell commands. Both agents could also call `question` again. A permission hook now re-applies each bundled agent's own deny rules after yours. OpenCode still lists the denied tools, and each call returns a permission error.
- The bundled agents check a read against the file a symlink points to. Before, `pstack/comment-sicko` could read `.env` through a symlink inside the project with an ordinary name, even with no permission rules of your own.
- `watch-pr` treats a PR with no checks as clean. `--status-only` shows `no checks` and exits 0. Single-PR and `--stack` watches wait 120 seconds after first seeing a head commit with no checks, emitting `WAITING` with reason `no-checks-yet`, then report `READY`. The wait starts over if checks appear and later read as empty on the same commit. `--queued-stack` waits on the merge queue instead. Before, every mode gave up with a `status-query` blocker and an authentication hint, after about 12 minutes in `--status-only`. If your CI can take longer than 120 seconds to register its checks on a new push, use `--status-only` until the checks appear.
- `watch-pr --pr N` and `--stack-prs` resolve the PR through `gh`, the same way `watch-pr` with no PR number does. In a fork clone they used to query your fork through `origin`. When the fork had its own PR with that number, they could report `READY` for the wrong PR. If you pass only one of `--owner` and `--repo`, the other comes from the repository `gh` resolves, and the PR is looked up only in the repository you named. Resolving the PR and discovering the stack now retry like any other query, so a passing network failure at startup no longer ends a watch.
- `watch-pr --status-only` makes one pass and exits 7 at the first failed query. A PR or repository that does not exist, or a branch with no PR, stops every mode at once, with a message naming it. Before, both cases retried for about 12 minutes.
- `worktree-audit.sh` skips the worktree checked out on the base branch, read from the base's full ref name so a local base such as `release/next` works. In a bare repository, the audit took the bare directory for the main worktree, so it listed the trunk checkout and bucketed it `safe` once it had been idle for 4 days.
- `@recall`, `@automate-me`, session pickup, guide page 7, and the adapter list sessions with `--max-count 10000`. `opencode session list` returns only the newest 100 top-level sessions of a project by default, so older chats were missed.
- `log.sh` quotes a cell whose first non-space character is `=`, `+`, `-`, or `@`. A leading tab or newline became a space and let such a cell through unquoted. `@show-me-your-work` now says the script replaces tabs and newlines with spaces.
- `statechart` names the jar when Java reports that it cannot load TLC's `tla2sany` classes from `TLA2TOOLS` or the installed TLC. Before, it said SANY could not read your spec.
- `@reflect` warns against editing skills in OpenCode's package cache, normally `~/.cache/opencode/npm/`, instead of Cursor's `plugins/cache/`. `poteto-help` says to write a new skill under `.opencode/skills/<name>/SKILL.md`, as the adapter does, instead of saying `/create-skill` has no equivalent.
- The adapter resolves "the **x** principle skill" to the skill ID `principle-x`. It applies a skill's model-family rule to the `modelID` alone, so `claude-agent/fable#medium` and `claude-agent/opus#medium` are no longer the same family.

### Changed

- `npm test` fails when a shipped `opencode session list` command has no `--max-count`.

### Upgrade notes

- Update the pinned version to `@justjoshn/opencode-pstack@0.8.3`.

## 0.8.2 - 2026-12-07

### Fixed

- Leading skill mentions followed by smart apostrophes or Unicode ellipses now attach in OpenCode. Filename-like mentions still stay plain text.
- Worktree cleanup warns and withholds `safe` if the OpenCode session lookup is missing, incomplete, or fails. `LAST_CHAT` shows `?` when the audit cannot establish recent chat activity.
- A closed PR no longer counts as merge evidence. When Git ancestry cannot establish a merge, `safe` requires a merged PR with a head that matches the worktree's HEAD.
- `watch-pr --stack` checks the same connected open PRs regardless of which member you start from. Starting from a child PR no longer skips its siblings.
- `watch-pr --timeout` covers PR discovery and in-flight GitHub queries. At the deadline the watcher cancels its direct command and exits 5 with `TIMEOUT`, even when a wrapper's helper still holds the output pipes. The JSON timeout reason is `no-status` when there is no earlier status to report.
- Statechart names a missing view file before loading it and reports thrown values without an internal Node 26 loader excerpt. It still exits 2 and leaves the output directory unwritten.

## 0.8.1 - 2026-12-07

### Fixed

- A leading mention now attaches any registered skill, not only the bundled ones. Typing `@verify-<app>` at the start of a prompt attaches the project skill that `@create-verification-skill` writes. IDs with capitals, underscores, or dots, such as `@VerifyDemo`, `@verify_demo`, and `@verify.demo`, attach too. A mention matches an exact ID first, then one that differs only in case. The guide's `/verify-<app>` recipes attached nothing and now lead with `@verify-<app>`.
- Eleven example prompts in the guide and `poteto-help` put a skill mention after the start, such as `use @how first ... then use @why` and `ask @arena for a second opinion`. Typed or pasted, they attached no skill. Every example now leads with its mentions, and the README and `poteto-help` say that a later mention attaches only when you pick it from the TUI autocomplete.
- The overnight contract ended with `/loop until done`, and `poteto-help` said OpenCode had no equivalent. OpenCode ships `/goal`, which keeps a session working until a reviewer judges the finish condition met or the agent reports a blocker. A goal can also pause on its own, such as after 50 rounds, and `/goal resume` restarts it. The guide, `poteto-help`, and the adapter now send the `@poteto-mode` handoff first and then `/goal <finish condition>`. A mention inside `/goal` attaches nothing.
- Guide pages 2 and 7 told you to type `/in-cloud` and to use Cursor Projects, whose subagents keep working with the laptop closed. Neither exists in OpenCode. The pages now describe worktrees and a coordinator session, and say that subagents stop when the OpenCode server stops.
- Five guide illustrations showed Cursor commands on their signs and cards, such as `/poteto-mode`, `/how`, `/tdd`, and `/loop`. They now read `@poteto-mode`, `@how`, `@tdd`, and `/goal`, matching their alt text.
- `poteto-help` said that until you run `@setup-pstack` every role keeps its default model. Without the model rule, every role runs on the chat's model, and each review panel runs all its seats on that one model.
- `worktree-audit.sh` read `opencode session list`, which omits child sessions, so it could bucket a worktree `safe` while a pstack delegate was working in it. The audit now pages through `opencode api get "/api/session?limit=1000"`, which includes delegated sessions.

### Changed

- `npm test` fails when an example prompt in the README, the guide, or `poteto-help` mentions a bundled skill after the start of the prompt. The check uses the plugin's own mention parser, which moved to `mentions.mjs`. It also rejects `/loop` and `/in-cloud` in the guide and accepts OpenCode's `/goal`.

### Upgrade notes

- Update the pinned version to `@justjoshn/opencode-pstack@0.8.1`.
- For an overnight run, send the `@poteto-mode` handoff, then `/goal` with the finish condition.

## 0.8.0 - 2026-12-07

### Fixed

- A malformed `SKILL.md` or agent file no longer disables the whole plugin or breaks the agent list. The plugin skips that file, logs `[pstack] skipped <path>: <reason>` to the server log, and registers everything else. An agent file must have a `name`, a `description`, a `mode` of `subagent`, `primary`, or `all`, and `permissions` as a list of `{action, resource, effect}` rules. A file with a UTF-8 byte order mark now loads.
- A skill picked from the TUI autocomplete at the start of a prompt is stored once, not twice.
- Every skill mention in the leading run of a prompt attaches, so `@tdd @unslop fix the bug` attaches both. A mention may now end with `...`, `)`, `"`, or `'s`. A filename such as `@how.md`, `@how's.md`, or `@how..md`, a path such as `@how/x`, and a longer id such as `@how-x` do not attach.
- `pstack/comment-sicko` denies reads of `.env`, `.env.*`, `.envrc`, and `.envrc.*` files instead of asking, so an unattended review no longer stalls on a permission prompt or gets cancelled by `opencode run`. It also cannot read SSH keys, `.aws`, `.gnupg`, `.netrc`, GitHub CLI tokens, or OpenCode's `auth.json`, including through a project path or symlink and under a custom `XDG_DATA_HOME`. `.env.example` and source files such as `config.env.ts` stay readable. Files under a `.env.d` directory stay denied.
- `pstack/poteto-agent` denies `.env` reads instead of inheriting OpenCode's default prompt, and it can no longer call the `question` tool. Either one blocked a background delegate forever.
- `worktree-audit.sh` handles worktree paths that contain spaces. When `gh` or `jq` is missing or `gh` is signed out, it prints a warning, shows `?` in the PR column, and buckets no worktree `safe`.
- `watch-pr` stops at once with "gh is not authenticated" instead of retrying for about 12 minutes. It prints a clear error when Bun or `gh` is missing, and it never runs `bun install` inside the package.
- `statechart --help` and `log.sh --help` print usage and exit 0. `statechart` names a missing spec file instead of its TLC config.
- The guide, skills, and descriptions told you to type `/poteto-mode`, `/setup-pstack`, and other slash commands, which do nothing in OpenCode. They now use `@<skill>`. Guide page 5 no longer says `@deslop` is missing from the package.
- Skills and guide pages that pointed at `~/.cursor/rules/pstack-models.mdc`, `.cursor/skills/`, or Cursor transcripts now give the OpenCode paths and commands. `poteto-help` describes OpenCode installation and use.

### Changed

- `npm test` checks every shipped Markdown file for broken links and fails on any `/<bundled-skill>` mention outside a path or URL, including inside bold, emphasis, links, and HTML.
- The adapter covers Custom Mode, `/add-plugin`, `make-bot-ui`, Origin, and Project workers. Its setup section says where to find the `models` tool, recommends `inherit-parent` for a role with no available default, and has setup print the rule instead of writing it when it cannot ask you to confirm.
- The README lists OpenCode behavior the plugin cannot change and the limit of the reviewer's secret guard. OpenCode checks `grep` against the search pattern, so a `grep` over a folder that contains a secret file, such as the project or your home folder, can still return its lines.
- The npm package leaves out the `statechart` build output and test suites except the Lean replay fixtures. It drops from 685 files to 252.

### Upgrade notes

- Update the pinned version to `@justjoshn/opencode-pstack@0.8.0`.
- If you upgrade from 0.5.0 or earlier, rerun `@setup-pstack`. Nothing reads `<config>/pstack/models.json` anymore.
- `watch-pr` needs [Bun](https://bun.sh). Outside an npm install, run `bun install --cwd <package>/skills/poteto-mode/scripts` once.

## 0.7.0 - 2026-12-07

### Changed

- Vendor the skills, agents, and guide from `cursor/plugins` at `dc596cc`. The bundle takes `pstack/` and the `cursor-team-kit` skills `deslop`, `control-cli`, and `control-ui`, then applies the checked-in `scripts/pstack-vendor.patch`. `scripts/vendor-pstack.mjs` checks or exports that result from a local `cursor/plugins` checkout, and CI fails when the committed files drift from it.
- Rewrite the OpenCode adapter. It now documents the OpenCode 2.4.5 `subagent` schema and the `@no-comments` reviewer flow.
- Each bundled agent's system prompt starts with an instruction to read the installed adapter at its absolute path.
- `pstack/poteto-agent` loads `poteto-mode` with the `skill` tool when its kickoff has no paths, instead of stopping.
- `pstack/comment-sicko` can only read and search files, and it reports findings without editing. The parent supplies the scoped diff and relevant history, and `@no-comments` applies accepted findings in the parent session.
- A prompt that starts with a bundled skill mention, such as `opencode run "@poteto-mode ..."`, attaches that skill once. The mention may be capitalized or followed by `:`, `,`, `;`, `!`, `?`, or a sentence-ending `.`. A filename such as `@how.md` does not match. A file or agent selected at the same position takes precedence.
- `statechart` now runs on Node from an installed package. In 0.6.0 it exited with an error there, because Node does not strip TypeScript types under `node_modules`. A `--require` hook, `strip-types.cjs`, strips the types of its own scripts. The launcher writes no cache and nothing into the package, so it also runs from a read-only install. On Deno it passes `--node-modules-dir=none`.
- `watch-pr` uses the package's `commander` dependency instead of installing dependencies into the package directory.
- `worktree-audit.sh` reads OpenCode sessions with `opencode session list` when `opencode` is on `PATH`. It also counts git activity in a worktree from the last 4 days, so a worktree in use by OpenCode is bucketed `verify-recent-chat` instead of `safe`.
- The npm package excludes nested `node_modules` directories.

### Removed

- The agents `ci-watcher` and `thermo-nuclear-code-quality-review`.
- The skills `check-compiler-errors`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`, `loop-on-ci`, `make-pr-easy-to-review`, `new-branch-and-pr`, `pr-review-canvas`, `review-and-ship`, `run-smoke-tests`, `thermo-nuclear-code-quality-review`, `verify-this`, `weekly-review`, `what-did-i-get-done`, and `workflow-from-chats`. They come from Cursor's `cursor-team-kit` plugin, not pstack. `deslop`, `control-cli`, and `control-ui` remain because `poteto-mode` uses them.
- `scripts/generate-pstack-harness-tree.mjs`, replaced by `scripts/vendor-pstack.mjs`.
- The adapter's instructions for installing without the npm plugin.

### Upgrade notes

- Update the pinned version to `@justjoshn/opencode-pstack@0.7.0`. The model rule path stays `rules/pstack-models.md` under your OpenCode configuration directory.
- If you used a removed agent or skill, install it separately before upgrading.
- `@no-comments` now edits files in the parent session. The comment reviewer no longer changes files.

## 0.6.0 - 2026-12-07

### Changed

- Package Cursor pstack's skills and agents as an OpenCode V2 plugin. The plugin registers the bundled skill tree and native subagents when OpenCode loads it.
- Start a task with `@poteto-mode`. Use `@setup-pstack` to choose models from your OpenCode catalog. Setup can use choices from the previous `pstack/models.json` file as candidates for confirmation.
- Document OpenCode installation and skill invocation in the README. The OpenCode adapter explains how to use the shared guide and what to do when a Cursor service is unavailable.
- Add a maintainer script that refreshes the shared skills in place from the Claude Code tree in an external `cursor/plugins` checkout.
- Check local documentation links, headings, skill names, and agent IDs in `npm test`. The release workflow also tests the npm tarball in a clean OpenCode 2.4.5 server.

### Upgrade notes

- The plugin no longer registers `/poteto-mode`, `--on`, the custom `pstack_*` tools, the RPC export, or the status panels. Use OpenCode's native tools and the [adapter](./docs/harness/opencode.md) for equivalent workflows. The adapter lists steps that still require a Cursor service.

[Changelog for 0.5.0 and earlier](https://github.com/just-joshn/opencode-pstack/blob/v0.5.0/plugins/pstack/CHANGELOG.md)
