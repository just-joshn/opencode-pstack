# Set up pstack

## Install the plugin

Follow the [README](../../README.md#install). To enable the todo list, merge `"todo": true` into `experimental` in your OpenCode configuration.

## Pick your models

Attach [`@setup-pstack`](../../skills/setup-pstack/SKILL.md). Choose a budget, review the available models and variants for each role, then confirm the selections. Use `inherit-parent` for a role that should use the parent session's model. With the bundled agents, this omits the child model override.

Setup writes `rules/pstack-models.md` under the directory returned by `opencode debug paths config`. It registers the rule in your global `instructions` array. The [adapter's setup section](../harness/opencode.md#setup-pstack) explains the rule format.

## Run your first task

Attach `@poteto-mode` and give it a goal you can check.

```text
@poteto-mode add a --json flag to this command. keep the text output byte-identical. verify both.
```

Attach the skill again for a new task. In the rest of the shared guide, translate Cursor slash commands to `@` skill mentions where the skill is bundled. Use the [OpenCode adapter](../harness/opencode.md) for Cursor tools, models, and services.

Next, [route work through Poteto mode](./02-poteto-mode.md).
