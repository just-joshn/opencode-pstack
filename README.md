# pstack for OpenCode

Use [Lauren Tan's Cursor pstack](https://github.com/cursor/plugins/tree/main/pstack) skills and playbooks in OpenCode V2. The plugin registers pstack's OpenCode tree: its skills, its two agents, and the shared guide. The [OpenCode adapter](./docs/harness/opencode.md) maps the Cursor names in the skills to OpenCode.

## Install

This package targets OpenCode V2. The installation tests run against OpenCode `2.4.5`.

To use the `0.7.0` release once it is available on npm, add this plugin entry to your global or project `opencode.jsonc`. Merge the entry into your existing `plugins` array.

```jsonc
{
  "plugins": ["@justjoshn/opencode-pstack@0.7.0"]
}
```

To use this checkout instead, run `npm ci` in the checkout and use its absolute directory path in place of the npm entry. Reload OpenCode with `/reload` after changing the configuration.

Set `experimental.todo` to `true` for the native todo tool. Without it, the playbook keeps its checklist in the conversation.

## Start a task

1. Use [`@setup-pstack`](./skills/setup-pstack/SKILL.md) to choose a reasoning budget and role models. It checks your OpenCode model catalog, asks you to confirm each role, writes `~/.config/opencode/pstack-models.md`, and lists that file in `instructions`. It does not change the current chat model.
2. Attach [`@poteto-mode`](./skills/poteto-mode/SKILL.md) to a task. Give it a goal and a way to check the result.

```text
@poteto-mode Reproduce the duplicate notification after a retry. Fix it and verify that one notification arrives.
```

The parent session follows the matching [playbook](./skills/poteto-mode/playbooks/). Attach `@poteto-mode` again for a new task. To use one skill, attach it by ID, for example [`@how`](./skills/how/SKILL.md). This plugin does not register slash commands.

## Find the right workflow

| Use | For |
| --- | --- |
| [`@poteto-help`](./skills/poteto-help/SKILL.md) | Choose a skill or troubleshoot setup. |
| [`@how`](./skills/how/SKILL.md), [`@why`](./skills/why/SKILL.md), [`@teach`](./skills/teach/SKILL.md) | Trace code, explain decisions from the record, or learn a subsystem. |
| [`@architect`](./skills/architect/SKILL.md), [`@arena`](./skills/arena/SKILL.md), [`@swarm`](./skills/swarm/SKILL.md) | Design an interface, compare approaches, or split independent work. |
| [`@interrogate`](./skills/interrogate/SKILL.md), [`@no-comments`](./skills/no-comments/SKILL.md) | Review a diff or its comments. |
| [`@create-verification-skill`](./skills/create-verification-skill/SKILL.md), [`@statechart`](./skills/statechart/SKILL.md) | Set up project verification or inspect a TLA+ model or Lean proof. |

See the [shared pstack guide](./docs/guide/README.md) for examples and the [skill directory](./skills/) for the full set. When the guide writes a skill as `/skill-name`, type `@skill-name` in OpenCode.

## Subagents

OpenCode runs the bundled agents as subagents. The parent session keeps the task and its playbook.

| Agent ID | Purpose |
| --- | --- |
| [`poteto-agent`](./agents/poteto-agent.md) | Delegate part of a `poteto-mode` task. |
| [`comment-sicko`](./agents/comment-sicko.md) | Review comments and delete them as `@no-comments` directs. |

The agent files do not pin a model. A subagent gets a `model` only from a role you confirmed in `@setup-pstack`. Otherwise it runs on the session model. Parallel writers need separate worktrees, and installing the package does not create them.

pstack's skills mention Cursor Team Kit commands such as `/deslop`, `control-ui`, and `control-cli`, and Cursor services such as cloud agents and Bugbot. This package ships none of them. The [adapter](./docs/harness/opencode.md#cursor-only-features) says when to use an installed equivalent and when to skip the step.

## Upgrade from 0.6.0

- The agent IDs are now `poteto-agent` and `comment-sicko`, without the `pstack/` prefix.
- The package no longer ships the Cursor Team Kit skills (`deslop`, `control-ui`, `control-cli`, and the PR and CI skills), the `ci-watcher` and `thermo-nuclear-code-quality-review` agents, or the skills outside pstack's tree. Install them separately if you use them.
- The model rule moves to `~/.config/opencode/pstack-models.md` and stores each model as `<id> <effort>`. Run `@setup-pstack` once. It reads your 0.6.0 choices from `rules/pstack-models.md` as candidates and replaces that file's `instructions` entry.

See the [changelog](./CHANGELOG.md).

## Validate a change

Run `npm ci` and `npm test`. The tests check the docs and install a packed tarball in a clean OpenCode server. The install test attaches a skill and dispatches a native subagent with a scripted local model. The release workflow tests the archive it will publish.

To refresh pstack, get a copy of pstack's OpenCode tree (`harness/pstack/opencode` in [cursor/plugins](https://github.com/cursor/plugins) once it lands there). Run `node scripts/sync-pstack-tree.mjs /path/to/tree --check` to list the differences, then `--write` to apply them. The script mirrors `skills/`, `agents/`, `docs/guide/`, the adapter, `plugin.json`, and `LICENSE`, deletes files the tree dropped, and applies this repo's adapter edits. Each edit must match exactly once, so the script stops when the upstream adapter changes under it. Review the diff and run `npm test`.

## License

[MIT](./LICENSE).
