# Changelog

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
