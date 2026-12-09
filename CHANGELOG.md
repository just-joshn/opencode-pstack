# Changelog

All notable changes to `opencode-pstack` are documented in this file.

## [1.0.1] - 2026-12-09

### Changed

- Updated the pinned upstream `cursor/plugins` commit in `scripts/generate-opencode-pstack.mjs` and `README.md` from `cdc384e8db8b16cd19717e2d12ed5597c10eaeeb` to `1d1b72adc74c5cfef7a5fbcf8efffb6987f925ce`.
- Split the 8 non-skipped Cursor mappings (`/loop`, Custom Mode, `/add-plugin`, Project worker, `/visualize`, `/create-skill`, `cursor-team-kit` skills, and `make-bot-ui`) out of `Cursor-only features` into a dedicated `Other Cursor names` section in `docs/harness/opencode.md`.
- Updated `docs/harness/opencode.md` to include `README.md` and the user-link guidance in the `Paths` table, document the no-path `poteto-mode` fallback for `pstack/poteto-agent`, remove the non-existent `patch` tool reference, and remove the unverified `.opencode/plugins/` auto-load claim.

### Added

- Added live integration test 12 in `test/parity.test.mjs` verifying that `<config>/rules/pstack-models.md` registered in `opencode.jsonc` `instructions` loads into session system prompts.

## [1.0.0] - 2026-12-09

### Added

- Initial native OpenCode v2 plugin (`@opencode/plugin@2.5.0`, `Plugin.define`) bundling all 60 `pstack` skills, 3 `cursor-team-kit` dependency skills (`deslop`, `control-cli`, `control-ui`), 2 subagents (`pstack/poteto-agent`, `pstack/comment-sicko`), 17 guide assets, and `docs/harness/opencode.md`.
