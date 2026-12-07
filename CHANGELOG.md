# Changelog

## 0.6.0 - 2026-12-07

### Changed

- Package Cursor pstack's skills and agents as an OpenCode V2 plugin. The installer registers the bundled skill tree and native subagent definitions.
- Start a task with `@poteto-mode`. Use `@setup-pstack` to choose models from your OpenCode catalog. Setup can use choices from the previous `pstack/models.json` file as candidates for confirmation.
- Test the npm tarball in a clean OpenCode 2.4.5 server before release. The smoke test loads the adapter, runs a native delegate on the selected model variant, and checks that the parent receives the result.

### Upgrade notes

- The plugin no longer registers `/poteto-mode`, `--on`, the custom `pstack_*` tools, the RPC export, or the status panels. Use OpenCode's native tools and the [adapter](./docs/harness/opencode.md) for equivalent workflows. The adapter lists steps that still require a Cursor service.

[Changelog for 0.5.0 and earlier](https://github.com/just-joshn/opencode-pstack/blob/v0.5.0/plugins/pstack/CHANGELOG.md)
