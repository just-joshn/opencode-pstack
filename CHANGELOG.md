# Changelog

## [3.0.0] - 2026-12-11

### Breaking changes

- Renamed the repository, npm package, and OpenCode plugin ID to `pstack-opencode-adaptor`. Update any Git install target or local checkout path that uses the old name. If you disable the plugin by ID, replace `-opencode-pstack` with `-pstack-opencode-adaptor` in OpenCode's `plugins` config.

## [2.0.0] - 2026-12-11

### Changed

- Rebuilt the adapter against the documented OpenCode v2.5.1 plugin API. The plugin ID is now `opencode-pstack`; update any `-pstack` disable entry to `-opencode-pstack`. The `pstack/` agent IDs and `/pstack:` commands keep their names.
- Generate skills, agent instructions, and the guide from the pinned `cursor/plugins` sources. Run `npm run check:upstream` to check the generated files.
- Give `pstack/poteto-agent` the packaged instruction paths in its system prompt. Skill activation uses OpenCode's native mentions and commands.
- Use OpenCode sessions in the worktree audit. An absent session record leaves checkout usage unknown.
- Replace the parity matrix and its scripts with a packed-plugin integration test. Add the checkout directory to `plugins` in `opencode.jsonc` for a local installation.

### Reviewer permissions

- Keep `pstack/comment-sicko` limited to `read`, `glob`, and `grep` in model requests. The adapter uses OpenCode's native path permissions for file reads.
