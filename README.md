# pstack for OpenCode

Use [Lauren Tan's Cursor pstack](https://github.com/cursor/plugins/tree/main/pstack) skills and playbooks in OpenCode V2. The plugin registers the bundled skills and agents. The [OpenCode adapter](./docs/harness/opencode.md) translates Cursor-specific instructions.

## Install

This package targets OpenCode V2. The installation tests run against OpenCode `2.4.5`.

To use the `0.6.0` release once it is available on npm, add this plugin entry to your global or project `opencode.jsonc`. Merge the entry into your existing `plugins` array.

```jsonc
{
  "plugins": ["@justjoshn/opencode-pstack@0.6.0"]
}
```

To use this checkout instead, run `npm ci` in the checkout and use its absolute directory path in place of the npm entry. Reload OpenCode with `/reload` after changing the configuration.

Set `experimental.todo` to `true` for the native todo tool. If the tool is unavailable, the playbook can keep its checklist in the conversation.

## Start a task

1. Use [`@setup-pstack`](./skills/setup-pstack/SKILL.md) to choose a reasoning budget and role models. This asks the agent to check your OpenCode model catalog and save the choices you confirm. It does not install models or change the current chat model.
2. Attach [`@poteto-mode`](./skills/poteto-mode/SKILL.md) to a task. Give it a goal and a way to check the result.

```text
@poteto-mode Reproduce the duplicate notification after a retry. Fix it and verify that one notification arrives.
```

The parent session follows the matching [playbook](./skills/poteto-mode/playbooks/). Attach `@poteto-mode` again for a new task. To use an individual skill, attach it by ID, for example [`@how`](./skills/how/SKILL.md). This plugin does not register slash commands for its skills.

## Find the right workflow

| Use | For |
| --- | --- |
| [`@poteto-help`](./skills/poteto-help/SKILL.md) | Choose a skill or troubleshoot setup. |
| [`@how`](./skills/how/SKILL.md), [`@why`](./skills/why/SKILL.md), [`@teach`](./skills/teach/SKILL.md) | Trace code, explain decisions from the record, or learn a subsystem. |
| [`@architect`](./skills/architect/SKILL.md), [`@arena`](./skills/arena/SKILL.md), [`@swarm`](./skills/swarm/SKILL.md) | Design an interface, compare approaches, or split independent work. |
| [`@interrogate`](./skills/interrogate/SKILL.md), [`@no-comments`](./skills/no-comments/SKILL.md), [`@deslop`](./skills/deslop/SKILL.md) | Review a diff, review comments, or clean up generated code. |
| [`@create-verification-skill`](./skills/create-verification-skill/SKILL.md), [`@statechart`](./skills/statechart/SKILL.md) | Set up project verification or inspect a TLA+ model or Lean proof. |

See the [shared pstack guide](./docs/guide/README.md) for examples and the [skill directory](./skills/) for the full set. When a guide example names a bundled skill as `/skill-name`, use `@skill-name` in OpenCode. For Cursor-only features, use the [adapter's mappings](./docs/harness/opencode.md#cursor-only-features).

## Subagents and services

OpenCode runs the bundled agents as subagents. The parent session stays responsible for the task and its playbook.

| Agent ID | Purpose |
| --- | --- |
| [`pstack/poteto-agent`](./agents/poteto-agent.md) | Delegate part of a `poteto-mode` task. |
| [`pstack/comment-sicko`](./agents/comment-sicko.md) | Review comments and make scoped comment deletions as directed by `@no-comments`. |
| [`ci-watcher`](./agents/ci-watcher.md) | Inspect PR checks through `gh`. |
| [`thermo-nuclear-code-quality-review`](./agents/thermo-nuclear-code-quality-review.md) | Review maintainability using the bundled rubric. |

Agents use OpenCode's permissions and model selection. The bundled agent definitions do not pin models. Parallel writers need separate worktrees; installing the package does not create them.

The package includes the Team Kit skills `deslop`, `control-cli`, and `control-ui`. It does not provide Cursor cloud workers, Bugbot, or Benny. Unattended steps require a configured wake mechanism. If a required service is unavailable, follow the [adapter's substitutions and skip rules](./docs/harness/opencode.md#cursor-only-features).

## Upgrade from 0.5.0

Use `@poteto-mode` and `@setup-pstack` in place of the old slash commands. The `--on` flag, custom `pstack_*` tools, RPC export, and status panels are no longer part of this package.

If the OpenCode model rule is missing, `@setup-pstack` can read choices from the old `pstack/models.json` as candidates. It checks them against the current catalog and asks for confirmation before writing `rules/pstack-models.md` under your OpenCode config directory. See the [setup guide](./docs/guide/01-setup.md#pick-your-models) and [changelog](./CHANGELOG.md).

## Validate a change

Run `npm ci` and `npm test`. The tests check the docs and install a packed tarball in a clean OpenCode server. The install test attaches a skill and dispatches a native subagent with a scripted local model. The release workflow tests the archive it will publish.

To refresh shared skills, check out the desired revision of [cursor/plugins](https://github.com/cursor/plugins) outside this repo. Run `node scripts/generate-pstack-harness-tree.mjs /path/to/plugins --check` to compare its Claude Code skill files with this repo. Use `--write` to update `skills/` in place, then review the diff and run `npm test`. The script leaves local-only files, the shared guide, and OpenCode agent definitions alone. Review upstream deletions separately.

## License

[MIT](./LICENSE). See the separate [Cursor Team Kit notice](./LICENSES/cursor-team-kit/LICENSE).
