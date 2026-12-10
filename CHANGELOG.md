# Changelog

All notable changes to `opencode-pstack` are documented in this file.

## [1.1.0] - 2026-12-09

### Security

- Under a global `allow *`, `pstack/comment-sicko` could run Code Mode (`execute`), `worktree_create`, `opencode_session_move`, and plugin tools that skip `permission.assert`. A `context` hook now removes every tool that a bundled agent's rules deny outright, so `pstack/comment-sicko` is offered only `read`, `glob`, and `grep`.

### Added

- `pstack/poteto-agent` sessions start with `worker.md` and the `poteto-mode` skill attached to their first prompt, through the native `prompt` hook. Follow-ups via `sessionID` do not attach them again.
- `docs/parity/requirements.json` holds the parity contract: every row of the pinned Claude Code adapter plus runtime and packaging requirements. `npm run parity` checks it against upstream, runs the type check, drift check, audit, and tagged tests, and writes `docs/parity/matrix.md` with the measured parity. `docs/parity/live-checks.json` records real-model checks keyed to the adapter's sha256.
- The live suite now runs against OpenCode 2.5.1 and covers:
  - tool schemas, `question` in `opencode run`, background results, resume, failure, cancellation, variants, and model inheritance;
  - native worktrees at a base ref, task branches that survive worktree removal, transcripts, and project skill discovery;
  - reload, restart, uninstall, `opencode plugin add`/`remove` from a Git specifier, and the absence of config writes.
- CI (`.github/workflows/ci.yml`) and `.node-version`, replacing the workflows removed in 1.0.0.
- README sections for install, configure, update, remove, and troubleshooting.

### Changed

- Bundled agents keep their permission rules when your config or another plugin defines the same agent ID. Before, your definition replaced them. The plugin still leaves your `description`, `mode`, and `system` alone. To run an agent with different rules, define it under another name.
- `pstack/poteto-agent` is no longer offered `question`, which its rules already denied.
- Pinned `cursor/plugins` to `ea36ce9a157adb2d05bcf9b7aa757e5c4b259edc`. Upstream `pstack/`, `harness/pstack/`, `cursor-team-kit/`, and `scripts/` are byte-identical to the previous pin.
- `@opencode/plugin` and `@opencode/cli` moved from 2.5.0 to 2.5.1.
- `docs/harness/opencode.md`:
  - `environment: "cloud"` and `cloud_base_branch` map to native OpenCode worktrees (`opencode.worktree_create`, or `opencode api POST /api/worktree` with `branch`) instead of hand-made Git worktrees. The worker gets a task branch, because OpenCode checks worktrees out with no branch and removal discards commits on no branch. The worker session moves into the worktree with `opencode.session.move` before it gets its task, so its tools run there. Every `opencode api` call passes the `x-opencode-directory` header.
  - `pstack/comment-sicko` cannot run git or `/why`, so the parent runs `/why` during `no-comments`.
  - `run_in_background` documents completed, error, and interrupt results.
  - `readonly: true` warns that a global `allow` rule overrides `explore`'s edit denial.
  - Child sessions are listed with `opencode api GET "/api/session?parentID=<id>"`.
  - The skip line reads `Skipped in OpenCode V2: <step>. <reason>.` It is written verbatim, once per skipped step, and never when nothing was skipped.
  - Setup-pstack recommends `inherit-parent` for any default model missing from the catalog, panel seats included, and treats `providerID/modelID` as the family and `#variant` as the effort.
  - A missing rule file or role line falls back to the skill default. Transcript reads stay within the current project's sessions. Bugbot triage uses the forge command that the step gives.

### Fixed

- The generator exits 1 when a required upstream input is missing (`pstack/agents`, `pstack/docs/guide`, either LICENSE, or a `cursor-team-kit` dependency skill).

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
