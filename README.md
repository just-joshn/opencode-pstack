# opencode-pstack

`opencode-pstack` is a native OpenCode v2 plugin for Cursor's [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) skills, agents, and `cursor-team-kit` dependencies (`deslop`, `control-cli`, and `control-ui`).

The plugin uses `@opencode/plugin` (`Plugin.define`) and ships [the OpenCode adapter](./docs/harness/opencode.md), the OpenCode v2 equivalent of Cursor's [Claude Code adapter](https://github.com/cursor/plugins/blob/main/harness/pstack/claude-code/docs/harness/claude-code.md). Read [the shared pstack guide](./docs/guide/README.md) for workflow examples.

## Install

Install from a local checkout or a GitHub repository in `opencode.jsonc`:

```jsonc
{
	"$schema": "https://opencode.ai/config.json",
	"plugins": ["/absolute/path/to/opencode-pstack"]
}
```

For a local checkout, install runtime dependencies with `npm install --omit=dev` before pointing `plugins` at the checkout directory. To install from GitHub once merged, run `opencode plugin add github:just-joshn/opencode-pstack`.

## Use

1. Run `/setup-pstack`, `/pstack:setup-pstack`, or `@setup-pstack` to inspect your live OpenCode models and write `<config>/rules/pstack-models.md`.
2. Start a task with `/poteto-mode`, `/pstack:poteto-mode`, or `@poteto-mode`, followed by your goal and verification bar.

The plugin registers all 63 bundled skills (60 from `pstack` and 3 from `cursor-team-kit`) in three places.

- Native OpenCode skills through `ctx.skill.transform`. The model discovers skills with `autoinvoke: true` and loads any skill by exact ID through the `skill` tool or `@<skill-id>`.
- Slash commands through `ctx.command.transform`. Every skill registers `/pstack:<skill-id>`, and also `/<skill-id>` when no existing command uses that name.
- Headless leading mentions through `ctx.session.hook("prompt")`. Leading `@<skill-id>` mentions attach automatically in `opencode run`.

## Bundled agents

The plugin registers two subagents without pinned model slugs so each inherits the parent model unless the caller passes `model` to `subagent`.

- [`pstack/poteto-agent`](./agents/poteto-agent.md). Delegate worker subagent (`mode: subagent`). Denies `question` and reads of `.env` and `.envrc` files, while keeping `*.env.example` readable.
- [`pstack/comment-sicko`](./agents/comment-sicko.md). Read-only comment reviewer (`mode: subagent`). Allows `read`, `glob`, and `grep`, and denies edits, shell commands, and secret files (including symlink targets), even under a global `allow *` permission rule.

## Regenerate and verify parity

The vendored tree (63 skills, 2 agents, 17 guide assets, and 2 licenses, totaling 629 generated files) is built from [`cursor/plugins`](https://github.com/cursor/plugins) at commit `1d1b72adc74c5cfef7a5fbcf8efffb6987f925ce`.

```sh
node scripts/generate-opencode-pstack.mjs /path/to/cursor-plugins --check
npm test
```

`npm test` runs five checks in sequence.

1. `npm run typecheck` checks `src/` against `@opencode/plugin@2.5.0` with `tsc --noEmit`.
2. `npm run check:upstream` verifies the 629 generated files match the pinned `cursor/plugins` commit.
3. `npm run check:parity` audits the SDK contract, skill and agent inventory, guide assets, adapter coverage against `claude-code.md`, and all internal Markdown links and heading anchors.
4. `npm run test:unit` runs unit tests for mention parsing, permission evaluation, path boundaries, and malformed profile handling.
5. `npm run test:integration` packs a tarball, installs it with `npm install --omit=dev`, starts a real OpenCode v2.5.0 server, and runs 12 end-to-end tests against live HTTP APIs and CLI commands.
