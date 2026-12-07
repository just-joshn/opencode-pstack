# Changelog

## 0.7.0 - 2026-12-07

### Changed

- Build the vendored skills and guide from a pinned public upstream revision and an OpenCode patch. `scripts/sync-pstack-tree.mjs` verifies or exports the snapshot without editing the checkout.
- A subagent gets a `model` only from a role you confirmed in `@setup-pstack`. Otherwise it runs on the session model.
- Worker worktrees are created at the base ref before the worker starts. The adapter finds the current session by `OPENCODE_SESSION_ID` and maps `/loop`, Custom Mode, `/visualize`, `/create-skill`, and the Cursor Team Kit commands.
- `statechart` and `watch-pr` run from a read-only npm install. The tarball excludes nested `node_modules` directories.

### Removed

- The Cursor Team Kit skills and notice, the `ci-watcher` and `thermo-nuclear-code-quality-review` agents, and the skills outside pstack's tree.
- `scripts/generate-pstack-harness-tree.mjs`, replaced by the sync script.

### Upgrade notes

- The bundled agents keep the `pstack/poteto-agent` and `pstack/comment-sicko` IDs.
- `@setup-pstack` keeps the existing `rules/pstack-models.md` in your active OpenCode config directory. If the rule is absent, it can import choices from the legacy `pstack/models.json` after validation and confirmation.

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
