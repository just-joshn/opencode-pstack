# Set up pstack

## Install the plugin

Follow the [README](../../README.md#install). To enable the todo list, merge `"todo": true` into `experimental` in your OpenCode configuration.

## Pick your models

Attach [`@setup-pstack`](../../skills/setup-pstack/SKILL.md). Choose a budget, review the available models and variants for each role, then confirm the selections. Use `inherit-parent` for a role that should use the parent session's model. With the bundled agents, this omits the child model override.

Setup writes `rules/pstack-models.md` under the directory returned by `opencode debug paths config`. It registers the rule in your global `instructions` array. The [adapter's setup section](../harness/opencode.md#setup-pstack) explains the rule format.

If you upgrade from 0.5.0 or earlier, rerun `@setup-pstack`. Those versions stored role choices in `<config>/pstack/models.json`, and nothing reads that file now. Setup offers your old choices as candidates and leaves the file in place.

## Accept the verification offers, or don't

At the end of setup, `@setup-pstack` looks for a way to prove app behavior in your project, either a `verify-*` skill or an existing harness. If it finds neither, it offers once to generate one with [`@create-verification-skill`](../../skills/create-verification-skill/SKILL.md).

Say yes and it writes `.opencode/skills/verify-<app>/`, a project-local skill that teaches agents to drive your app the way a user does. It proves the skill works once before handing it over. Say no and setup moves on. You can run `@create-verification-skill` yourself any time. [Verify and ship](./06-verify-and-ship.md#create-a-project-verification-skill) covers it in depth.

If you're new to pstack, say yes. An agent that can check its own work keeps going until the check passes. An agent that can't hands every result back to you to check by hand. Of everything in this guide, the verification skill pays off the most.

Then setup offers once to generate a formal verification skill with [`@create-formal-verification-skill`](../../skills/create-formal-verification-skill/SKILL.md), unless the project already has one. Tests check the cases someone thought to write. A formal verification skill checks one key property of your code, such as "a job never runs twice at once", in every case within a stated scope. Say yes when your code has concurrency, retries, a state machine, or a parser, where a bug is costly and tests rarely reach the case that breaks. Otherwise say no, and run it later if that changes. [Verify and ship](./06-verify-and-ship.md#prove-a-property-with-a-formal-verification-skill) covers it.

After setup, start a new chat. The model rule applies to new sessions.

## Keep the cost in check

pstack spends extra tokens on subagents and review panels. That's the price of the rigor. To spend fewer:

- Rerun `@setup-pstack` and pick a smaller reasoning budget or cheaper models. A strong model in the main chat with cheaper, faster models in the code roles is a good split.
- Set a role to `auto` or `inherit-parent` so it runs on the chat's own model.
- Shorten a panel list. Each entry runs one subagent.
- Save `@poteto-mode` for work that needs rigor. A small, obvious edit doesn't.

## Run your first task

Attach `@poteto-mode` and give it a goal you can check.

```text
@poteto-mode add a --json flag to this command. keep the text output byte-identical. verify both.
```

Attach the skill again for a new task. The rest of the guide mentions skills with `@` too. Use the [OpenCode adapter](../harness/opencode.md) for Cursor tools, models, and services.

Next, [route work through Poteto mode](./02-poteto-mode.md).
