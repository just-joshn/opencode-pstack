# Changelog

## 0.7.0 - 2026-12-07

### Changed

- Rebuild the bundle from `cursor/plugins` at `dc596cc`. It vendors `pstack/` and the `cursor-team-kit` skills `deslop`, `control-cli`, and `control-ui`, then applies the checked-in `scripts/pstack-vendor.patch`. The OpenCode adapter validates model choices against the live catalog, keeps panel order, and requires explicit session IDs for transcript exports.
- `pstack/comment-sicko` uses read and search tools to report findings. The parent supplies the scoped diff and relevant history, and `@no-comments` applies accepted findings in the parent session.
- A prompt that starts with a bundled skill mention, such as `opencode run "@poteto-mode ..."`, attaches that skill once. A file or agent selected at the same position takes precedence.
- The `statechart` launcher runs from an installed package on Node with a `--require` hook, `strip-types.cjs`, that strips TypeScript types from its own scripts, because Node does not strip them under `node_modules`. It writes no cache and nothing into the package, so it works from a read-only install. On Deno it passes `--node-modules-dir=none`. `watch-pr` uses the package's `commander` dependency instead of installing into the package directory.
- The npm package excludes nested `node_modules` directories.
- `scripts/vendor-pstack.mjs` replaces the old generator. It can verify or export the vendored files from a pinned `cursor/plugins` checkout and the checked-in patch.

### Removed

- The agents `ci-watcher` and `thermo-nuclear-code-quality-review`.
- The skills `check-compiler-errors`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`, `loop-on-ci`, `make-pr-easy-to-review`, `new-branch-and-pr`, `pr-review-canvas`, `review-and-ship`, `run-smoke-tests`, `thermo-nuclear-code-quality-review`, `verify-this`, `weekly-review`, `what-did-i-get-done`, and `workflow-from-chats`. They were not part of pstack. `deslop`, `control-cli`, and `control-ui` remain because `poteto-mode` uses them.

### Upgrade notes

- Update the pinned version to `@justjoshn/opencode-pstack@0.7.0`. The model rule path stays `rules/pstack-models.md` under your OpenCode configuration directory.
- If you used a removed agent or skill, install it separately before upgrading.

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
