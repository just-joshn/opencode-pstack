# Changelog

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
