# pstack-opencode-adaptor

This adapter runs [Lauren Tan's pstack](https://github.com/cursor/plugins/tree/main/pstack) in OpenCode. It includes the upstream skills, their scripts and references, both subagents, the guide, and the three Cursor Team Kit skills pstack calls.

## Install

Use OpenCode v2.5.1. From a checkout of this repository, run `npm ci`. Add the absolute checkout directory to `plugins` in your project or global `opencode.jsonc`.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/pstack-opencode-adaptor"],
}
```

OpenCode also supports [installing a Git revision](https://opencode.ai/docs/plugins/#manage). For a revision that includes this adapter, use:

```sh
opencode plugin add 'github:just-joshn/pstack-opencode-adaptor#<commit>'
```

To disable the plugin by ID, append `"-pstack-opencode-adaptor"` to `plugins`.

## Use pstack

1. Run `/setup-pstack` to choose models and reasoning effort for each role.
2. Start a task with `/poteto-mode <task>` or `@poteto-mode <task>`.
3. Run `/poteto-help` to find a workflow. If you already have a command with the same name, use `/pstack:poteto-mode`, `/pstack:setup-pstack`, or `/pstack:<skill-id>`. Both command names activate the skill by its OpenCode ID. A skill you already configured with that ID keeps precedence.

The [pstack guide](docs/guide/README.md) explains the workflows. The [OpenCode adapter](docs/harness/opencode.md) translates the Cursor examples and lists the features that need a different workflow in OpenCode.

## Regenerate and verify

The generator reads the shared `pstack/` and `cursor-team-kit/` sources from a [pinned revision of cursor/plugins](https://github.com/cursor/plugins/tree/69cc6836c79e0fe9ec02748f638d76b2caf0f554). It preserves executable script modes and uses this repository's [OpenCode adapter](docs/harness/opencode.md) for the mappings.

```sh
npm ci
npm run generate
npm run check:upstream
npm test
```

Generation uses `curl` and `tar` to fetch the pinned archive. To use a clean upstream checkout at that commit instead, run `npm run generate -- /path/to/cursor/plugins` or `npm run check:upstream -- /path/to/cursor/plugins`.

The integration test packs the plugin and loads it in an isolated OpenCode v2 server. It requires `opencode` on `PATH` and does not need a provider account.
