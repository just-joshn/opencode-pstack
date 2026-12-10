# opencode-pstack

`opencode-pstack` is a native OpenCode v2 plugin for Cursor's [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) skills, agents, and `cursor-team-kit` dependencies (`deslop`, `control-cli`, and `control-ui`).

The plugin uses `@opencode/plugin` (`Plugin.define`) and ships [the OpenCode adapter](./docs/harness/opencode.md), the OpenCode v2 equivalent of Cursor's [Claude Code adapter](https://github.com/cursor/plugins/blob/main/harness/pstack/claude-code/docs/harness/claude-code.md). Read [the shared pstack guide](./docs/guide/README.md) for workflow examples.

## Install

Install from GitHub with the CLI. It installs the package and adds it to `plugins` in your global config.

```sh
opencode plugin add github:just-joshn/opencode-pstack
```

To run from a local checkout, install its runtime dependencies, then add the checkout directory to `plugins` in `opencode.jsonc`.

```sh
git clone https://github.com/just-joshn/opencode-pstack.git
cd opencode-pstack
npm install --omit=dev
```

```jsonc
{
	"$schema": "https://opencode.ai/config.json",
	"plugins": ["/absolute/path/to/opencode-pstack"]
}
```

Use one install method, not both. See [Troubleshooting](#troubleshooting).

## Configure

Run `/setup-pstack`, `/pstack:setup-pstack`, or `@setup-pstack`. It reads your live OpenCode model catalog, asks for a budget, and writes the model rule to `<config>/rules/pstack-models.md`. `<config>` is the output of `opencode debug paths config`. It also adds the rule's absolute path to `instructions` in `<config>/opencode.jsonc` (or `opencode.json`), so every session loads it.

The rule holds one line per role, such as `feature, refactoring: anthropic/claude-opus-5-5#xhigh`. Edit a line to change that role's model, or rerun `/setup-pstack`. A role with no line uses the skill's default.

## Use

1. Run `/setup-pstack` once, as in [Configure](#configure).
2. Start a task with `/poteto-mode`, `/pstack:poteto-mode`, or `@poteto-mode`, followed by your goal and verification bar.

The plugin registers every bundled skill (all of `pstack` plus `deslop`, `control-cli`, and `control-ui` from `cursor-team-kit`) in three places.

- Native OpenCode skills through `ctx.skill.transform`. The model discovers skills with `autoinvoke: true` and loads any skill by exact ID through the `skill` tool or `@<skill-id>`.
- Slash commands through `ctx.command.transform`. Every skill registers `/pstack:<skill-id>`, and also `/<skill-id>` when no existing command uses that name.
- Headless leading mentions through `ctx.session.hook("prompt")`. Leading `@<skill-id>` mentions attach automatically in `opencode run`.

## Bundled agents

The plugin registers two subagents without pinned model slugs so each inherits the parent model unless the caller passes `model` to `subagent`.

- [`pstack/poteto-agent`](./agents/poteto-agent.md). Delegate worker subagent (`mode: subagent`). Its first prompt arrives with `worker.md` and the `poteto-mode` skill attached. It is not offered `question`, and it is denied reads of `.env` and `.envrc` files (including symlink targets), while `*.env.example` stays readable.
- [`pstack/comment-sicko`](./agents/comment-sicko.md). Read-only comment reviewer (`mode: subagent`). It is offered only `read`, `glob`, and `grep`, and every other call is refused, along with reads of secret files (including symlink targets). This holds under a global `allow *` permission rule.

Both agents keep these rules even when your config or another plugin defines an agent with the same ID. To run one with different rules, define your own agent under another name in `agents`.

## Update

For a plugin installed with `opencode plugin add`, check for and apply updates.

```sh
opencode plugin check
opencode plugin update
```

A `github:just-joshn/opencode-pstack` install stays on the commit it installed until you run `opencode plugin update`. To update automatically, install `github:just-joshn/opencode-pstack#main` instead. OpenCode then checks for a newer commit on startup and every 24 hours.

For a local checkout, pull and reinstall, then restart OpenCode or run `opencode reload`.

```sh
git pull
npm install --omit=dev
```

## Remove

1. Remove the plugin. Run `opencode plugin remove <spec>` with the spec in your `plugins` list, such as `github:just-joshn/opencode-pstack`. For a local checkout, delete its path from `plugins`.
2. If `/setup-pstack` ran, delete `<config>/rules/pstack-models.md` and its entry in the `instructions` array of `<config>/opencode.jsonc` (or `opencode.json`). `<config>` is the output of `opencode debug paths config`.

## Troubleshooting

- The plugin does not load. Run `opencode api GET /api/plugin`. A plugin that failed to load has `state.status` set to `failed` and its load error in `state.error`.
- pstack is configured twice, for example through a GitHub spec and a local path. Check the `plugins` array and `opencode plugin list`, and keep one pstack entry.
- `Model "x" is not available`. The model rule names a model your providers no longer offer. Rerun `/setup-pstack`.
- A skill's question is cancelled in `opencode run`. Headless runs cancel the `question` tool with an error. The skills then ask in plain text, so answer in your next prompt.
- `/reload` fails once with `Directory not found` right after a pstack worker's worktree was removed. OpenCode 2.5.1 fails the first reload after removing a worktree it had opened. Run `/reload` again.
- You need more detail. Add `--print-logs` to print logs to stderr, and add `--standalone` to include server logs.

## Regenerate and verify parity

The vendored tree is built from [`cursor/plugins`](https://github.com/cursor/plugins) at a pinned commit. `node scripts/generate-opencode-pstack.mjs --revision` prints it. Each command below reads the upstream checkout from `CURSOR_PLUGINS_DIR`, and that checkout must be at the pinned commit.

```sh
export CURSOR_PLUGINS_DIR=/path/to/cursor-plugins
node scripts/generate-opencode-pstack.mjs --check
npm test
npm run parity
```

`npm test` runs five checks in sequence.

1. `npm run typecheck` checks `src/` against the pinned `@opencode/plugin` with `tsc --noEmit`.
2. `npm run check:upstream` verifies the generated files match the pinned `cursor/plugins` commit.
3. `npm run check:parity` audits the SDK contract, skill and agent inventory, guide assets, adapter coverage against `claude-code.md`, and all internal Markdown links and heading anchors.
4. `npm run test:unit` runs unit tests for mention parsing, permission evaluation, path boundaries, and malformed profile handling.
5. `npm run test:integration` packs a tarball, installs it with `npm install --omit=dev`, starts a real OpenCode server from the pinned `@opencode/cli`, and runs end-to-end tests against live HTTP APIs and CLI commands.

### Parity matrix

[`docs/parity/requirements.json`](./docs/parity/requirements.json) lists every behavior pstack needs in OpenCode. Each requirement maps to one row of Cursor's Claude Code adapter or names its own source. `npm run parity` checks that mapping, runs the checks and tests above, and writes [`docs/parity/matrix.md`](./docs/parity/matrix.md) with a parity percentage.

- The contract check fails when the Claude Code adapter has a row that no requirement maps, or a row with no counterpart in [the OpenCode adapter](./docs/harness/opencode.md).
- A test counts as evidence for the requirement IDs in brackets at the start of its title, such as `[CC-SUB-RESUME] ...`.
- Live checks in [`docs/parity/live-checks.json`](./docs/parity/live-checks.json) record real OpenCode sessions. A live check counts only while the adapter's sha256 matches the one it recorded, so any adapter change means rerunning them.
- A requirement is verified when it has evidence, all of it passes, and it has a fresh live check if it needs one. Parity is verified requirements over all requirements.

`npm run parity -- --check` fails when the committed matrix is out of date or any requirement is not verified. CI runs it on every pull request.
