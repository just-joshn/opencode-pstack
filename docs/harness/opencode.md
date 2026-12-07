# pstack in OpenCode V2

pstack's shared skills and guide use Cursor names. Read this adapter once per OpenCode session, including child sessions that execute pstack skills. `<pstack>` is the absolute path to the installed package containing `skills/` and `docs/`. Apply these mappings before following Cursor instructions or giving a user a prompt to copy. The current OpenCode tool schema, available models, permissions, and policies take precedence. Never pass a Cursor model slug directly to OpenCode.

This adapter targets OpenCode V2. Call direct tools by their advertised names. For tools listed in the Code Mode catalog, use their advertised namespaces and schemas through `execute`. Do not bypass a denied action through another tool.

## Tools

| Cursor | OpenCode V2 |
| --- | --- |
| `Task` | `subagent`, with `agent`, `description`, and `prompt`. See Subagent fields. |
| `AskQuestion` | `question`, with the choices and prompt expressed in its schema. If an interactive form is unavailable, ask in plain text and end the turn when an answer is required. Do not bypass a denied question action. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` when exposed. V2 enables it with `experimental.todo: true`; the default is `false`. Otherwise keep a checklist in the conversation and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Load `skill` with `{"id":"<name>"}` when the correct local skill is registered and permitted. If it is not registered, use `read` on `<pstack>/skills/<name>/SKILL.md` when permitted. Read the required supporting files. Do not substitute another skill with the same ID. Tell the user to type `@<name>` for a registered skill, or `/name` only when a matching custom command exists. |
| `Read`, `Write`, `Edit` | `read`, `write`, `edit`. Use `path` for the target and the actual V2 input schema. |
| `Grep`, `Glob` | `grep`, `glob`. Use `shell` with `rg` only if the corresponding native tool is unavailable and shell access is permitted. |
| `Shell`, `Bash` | `shell`. Use the current working directory or the explicit working-directory parameter exposed by the tool. |
| Cursor MCP tools | Use the corresponding connected MCP server tool if available and permitted. In Code Mode, use its advertised namespace. |

## Subagent fields

| Cursor | OpenCode V2 |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"`. |
| `poteto-agent`, `comment-sicko` | `agent: "pstack/poteto-agent"` and `agent: "pstack/comment-sicko"`. Use the actual registered IDs if a local configuration overrides them. Preserve the specialized agent instructions. |
| Cursor agent `model:` fields | The bundled OpenCode agents have no model pin. For a per-call override, supply a resolved `model` only when the user requested or confirmed it and the tool allows it. Never forward a Cursor slug or a separate `effort` field. |
| `readonly: true` | `agent: "explore"` for a read-only exploration task. It can execute shell commands, so tell it not to change files or other state and compare `git status --short` before and after. For enforced read-only work, use a custom subagent with explicit permissions as described below. Do not replace a required specialized agent with `explore` if doing so would discard its instructions; use a read-only definition of that agent instead. |
| `readonly: false` | `agent: "general"` or the required specialized agent. The child uses its own configured permissions, including any MCP tool access. |
| `environment: "cloud"` | No cloud flag. When local isolation is an acceptable substitute, create a separate Git worktree and move the child session to it. See Worktree isolation. Report that the worker runs locally. If remote execution is required, skip the step. |
| `environment: "local"` | Omit. The child starts in the parent's location unless moved. |
| `cloud_base_branch: <b>` | Resolve `<b>` to a Git ref and create or verify the isolated worktree at that ref. Include the base ref and resolved commit in the brief. Do not switch the parent's checkout. |
| `run_in_background: true` | Omit. V2 subagents run asynchronously and return a `sessionID` immediately. The parent receives a completion report when the child goes idle. |
| `run_in_background: false` | No synchronous flag. Wait for the completion report before dependent work. Do not sleep, poll, or duplicate the child's task. Work on independent steps or end the turn. |
| `resume` | Pass the previously returned child `sessionID` with `agent`, `description`, and the follow-up `prompt`. Omit `sessionID` for fresh work. Use only a child of the current parent, and respect the skill's restrictions on resuming agents. If continuation is unsupported by the running build, report it and start a fresh agent with the prior result if the skill permits. |
| `file_attachments` | Include absolute local paths and read instructions in `prompt`. This is a reference, not an attachment upload. Verify the child can read the files. |
| `description`, `prompt` | Keep both. The description is a short task label. The prompt includes all task context because a new child does not inherit the parent's conversation. |

Use the configured subagent IDs. For a fresh call that inherits the parent's model, the selected agent must have no configured model:

```json
{
  "agent": "general",
  "description": "Inspect authentication flow",
  "prompt": "Trace authentication in the current workspace and report the relevant files."
}
```

The npm package registers the [bundled agent profiles](../../agents/) with `mode: subagent`. For a manual install, copy the profiles into a project or global OpenCode `agents` directory. Keep each profile's `name` field, which sets its agent ID. Pass the absolute path to `skills/poteto-mode/SKILL.md` in the poteto agent's brief. If a required specialized agent is missing, report it.

For strict read-only work, use a separate subagent with the required agent body and [OpenCode permissions](https://opencode.ai/docs/permissions/#agents) that allow only the necessary reads. Agent rules apply after ordinary global permissions, so preserve narrower denies and use [hard policies](https://opencode.ai/docs/permissions/#policies) for restrictions that must never be overridden. The built-in `explore` agent and a clean Git status are not security boundaries. By default, subagent nesting is limited to one level. Do not increase `experimental.subagent_depth` without authorization.

### Worktree isolation

For a local replacement for a Cursor cloud task, use OpenCode's `opencode.worktree_create` utility when available. It returns the worktree `directory`; its configured strategy determines the starting checkout. If the task requires a particular base ref, verify the resulting checkout matches it. Alternatively, with permission, use Git directly:

```sh
git worktree add -b <unique-branch> <absolute-worktree-path> <base-ref>
```

Use a distinct directory and branch for each independent writer. Give the child the absolute path, base commit, and scope. A native child starts in the parent's location. If the session move utility is available, instruct the child to move to its worktree before editing. In a later tool call, verify the child's location and Git HEAD. If session relocation is unavailable, use explicit absolute paths and worktree-scoped shell commands only when those meet the isolation requirement. A worktree separates checkouts. It does not restrict filesystem access. If safe isolation cannot be established, skip the isolated task. Preserve worktrees with uncommitted work.

## Models

| Cursor | OpenCode V2 |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]` | Resolve the exact family and release to an available `provider/model` ID and a supported reasoning variant. Use `model: "provider/model#variant"` for an authorized override or native agent definition. Do not assume the Cursor `-fast` suffix has an equivalent; omit it unless an exact available model or variant implements that behavior. Report the difference. |
| `gemini-*` or another non-Claude slug | Resolve it against the available chat-model catalog, using the appropriate provider and variant. V2 is not limited to Claude. If there is no verified match, request a choice or use the authorized inheritance fallback and report it. |
| `auto` or `inherit-parent` | Treat these as pstack aliases, not OpenCode model IDs. Keep the specialized agent and omit the per-call `model`. The bundled agent definitions have no configured model, so they inherit the parent's model. If a local override sets an agent model, use an otherwise identical definition without a model, or explicitly pass the confirmed parent model and variant when authorized. |
| The rule `~/.cursor/rules/pstack-models.mdc` | Use `rules/pstack-models.md` under the OpenCode config directory. Register it in the global `instructions` array. If the rule is absent from context, read it when permitted. Treat upstream defaults as suggestions for model setup. Without an authorized role choice, use the configured agent model or inherit the parent model. |
| A role value `<model> <effort>` | Normalize to `provider/model#variant` (or `provider/model` when there is no selected variant). Separate `effort` and `variant` fields do not belong in the V2 `subagent` call. |

The model override syntax is `providerID/modelID#variant`. Discover chat models using the advertised `models` tool or `opencode api get /api/model`. In the API result, use `providerID` and `modelID` from enabled chat models and check `variants` for the supported variant IDs. A model ID alone does not establish variant availability.

A fresh child uses an explicit authorized model override first, then its agent's configured model, then the parent's model. A continued child normally retains its selected model when the same agent is used and no override is passed. The `subagent` schema restricts explicit overrides to models or variants the user requests. The role choices explicitly confirmed in `setup-pstack` constitute the requested per-role selection; an unconfirmed upstream default is not authorization to override the model. When no confirmed mapping is available, use the selected agent's validated default or parent inheritance and report the effective fallback. Do not change the entire session's model to implement a single worker's role.

For Arena and other panels, retain the role's list order and worker count, including inheritance entries. Identify model families and vendors from the actual underlying model, not from the gateway's provider ID. Multiple Anthropic models served by different providers are still one vendor. Do not count an inheritance alias or an unresolved model as an independent cross-vendor judge. If the required panel cannot be formed, report the reduced coverage.

## setup-pstack

OpenCode V2 does not automatically load arbitrary Markdown files in a `rules/` directory. Register the dedicated pstack model file explicitly. Follow the existing skill's role labels, default targets, user confirmation, and optional verification steps, with these substitutions:

- **Detect.** Enumerate available chat-model IDs and their supported variants from the current project. Use the actual available model catalog, not the `subagent` schema's string field as a list of models. If detection fails, ask for the exact IDs and variants rather than guessing. `auto` and `inherit-parent` remain pstack aliases.
- **Load.** Read `~/.config/opencode/rules/pstack-models.md` (or the resolved config path). If it is absent and the old OpenCode plugin's `pstack/models.json` exists under the same config directory, use its `roles` and `budget` as candidates for confirmation. Validate every candidate against the current catalog and leave the JSON file intact. Preserve confirmed native role values and panel order. Drop retired roles as the skill directs. Apply old-default migrations only to values known to be legacy Cursor defaults.
- **Defaults.** Resolve `claude-opus-5-5-xhigh-fast` to the available Opus 5.5 model at `xhigh`; resolve `claude-opus-5-5-high-fast` to the same release at `high`; resolve `claude-fable-5-2-high` to Fable 5.2 at `high`; resolve `gemini-4-neon-xhigh` to Gemini 4 Neon at `xhigh`. These are target families, releases and reasoning levels, not guaranteed OpenCode catalog entries. If a target does not exist, mark it as needing a choice. Do not silently substitute a different model family or vendor.
- **Budget.** Keep the original `large`, `medium`, and `small` budget choices and its `xhigh`, `high`, `medium`, `low` target ladder. Apply the budget to each default role target, preserve user-selected families, and use the closest supported variant at or below the resulting target within that family. Parse reasoning from the substring after `#`, not the last hyphen or whitespace token. Keep the original separate Gemini panel target. Do not assume that `max`, provider-default reasoning, or a model without named variants equals `xhigh` or another ladder step. When no comparable variant is available, request a choice or explicit acceptance of unspecified reasoning.
- **Confirm and validate.** Display every role, full model reference, reasoning variant, and unresolved value. Keep the original panel semantics, including one worker per panel entry and one eligible cross-vendor judge. Ask for confirmation of the mapped choices. Every real reference written must name an available chat model and, if present, a supported variant. Inheritance aliases do not require catalog validation.
- **Write.** Overwrite only the dedicated `pstack-models.md` file, with no YAML frontmatter. Retain the `# defaults: 3` marker, `# budget` line, and the exact role labels from the setup skill. Write real values as `provider/model#variant` or `provider/model` and panel values as comma-separated lists. Use `inherit-parent` or `auto` literally in the rule, never in a model API call. Do not put the role lines in `AGENTS.md`.
- **Register.** Resolve the global configuration directory with `opencode debug paths config` when needed. Merge the following entry into the active global `opencode.json` or `opencode.jsonc`. Preserve all existing fields and instruction entries. Use the resolved absolute path if the config directory differs from the default. Do not create a second conflicting config file or overwrite the full config.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "instructions": ["~/.config/opencode/rules/pstack-models.md"]
}
```

Keep the rule format below. Angle-bracketed values are placeholders to replace with validated choices; do not write them as actual model values.

```text
# pstack model configuration for OpenCode V2.
# auto and inherit-parent request the parent session's model.
# Real values use provider/model#variant; lists preserve their order.
# defaults: 3
# budget: large (xhigh)
feature, refactoring: <opus-xhigh>
bug-fix: <opus-xhigh>
perf-issue: <opus-xhigh>
hillclimb: <opus-xhigh>
judgment and prose: <opus-xhigh>
arena runners: <fable-high>, <opus-high>, <gemini-xhigh>
arena cross-judge pool: <opus-high>, <gemini-xhigh>
swarm workers: <opus-high>
interrogate reviewers: <fable-high>, <opus-high>, <gemini-xhigh>
```

After writing, read the rule and confirm the references, budget, and registration. If the rule has not reached the current session, use `/reload` and check again. The rule gives the agent instructions for choosing subagent models. The plugin does not change the current chat model or independently apply the rule.

## Paths

| Cursor | OpenCode V2 |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `~/.config/opencode/skills/`. For a separate pstack directory, register its `skills/` path in the V2 `skills` array. |
| `.cursor/agents/`, `~/.cursor/agents/` | `.opencode/agents/`, `~/.config/opencode/agents/`. Keep the bundled `name` fields to register the same IDs as the npm plugin. |
| Cursor slash commands | `.opencode/commands/<name>.md`, `~/.config/opencode/commands/<name>.md`, or the V2 `commands` config. Registered skills use `@<skill-id>`; a slash command must exist separately. |
| `/add-plugin pstack` or Cursor's Customize menu | Follow the [OpenCode installation instructions](../../README.md#install). Do not give Cursor installation instructions to OpenCode users. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Follow the [versioned OpenCode installation](../../README.md#install). OpenCode loads the package's server entry point, which registers the bundled skills and agents. OpenCode does not use the Cursor manifest. |
| `.cursor/rules/*.mdc`, always-applied rules | Project `AGENTS.md`, global `~/.config/opencode/AGENTS.md`, or files explicitly registered in `instructions`. Convert Markdown content rather than copying Cursor rule metadata. The dedicated model rule is defined above. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | Use `<pstack>/<path>` when it exists, including local `skills/`, `docs/guide/`, and `README.md`. Read the local version. Give the upstream URL when the user needs a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | Use `opencode session list --format json` to find candidate sessions and `opencode session export <sessionID>` to obtain a JSON transcript. Prefer `--sanitize` for sharing. Identify the correct session and its workspace before exporting. Use returned child IDs or V2 `GET /api/session?parentID=<sessionID>` to identify children and `GET /api/session/<sessionID>/message` for paginated messages if needed. Restrict access to this workspace and its relevant child sessions. Do not infer a session from timestamps alone or assume the Cursor JSONL layout. |

For a manual install without the npm plugin, keep the distribution together at `~/.config/opencode/pstack/` and copy its agent definitions to `~/.config/opencode/agents/pstack/`. Add the distribution's skill directory to the existing configuration:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "skills": ["~/.config/opencode/pstack/skills"]
}
```

The parent and child briefs must point to the actual local distribution, not to a guessed package-cache path. Use the same version of the skills, guides, agent bodies, and this adapter.

## Cursor-only features

When a step requires a Cursor service with no configured equivalent, report `Skipped in OpenCode V2: <step>. <reason>.` and proceed to independent steps. Leave an explicit placeholder for any missing output required later. Do not fabricate credentials, remote agents, URLs, completed reviews, or routine states. Do not treat an unavailable prerequisite as completed.

| Cursor | OpenCode V2 |
| --- | --- |
| Cursor Automations: routines, `update_state` calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | No documented drop-in compatibility with these Cursor APIs. Skip with the line. `opencode run` supports scripts and CI, but does not implement the Cursor routine protocol. Use a separately configured automation integration only when the required behavior is available and authorized. |
| Cursor `/loop` | Use a native OpenCode automation when the runtime exposes one and the user authorizes unattended execution. Carry over the finish condition, interval or event, and stop rule. Otherwise skip the unattended part and perform any independent checks in the active turn. |
| Cursor Custom Mode, including Option+Enter and Alt+Enter | Attach `@poteto-mode` to the task. Attach it again for a new task. The package does not provide a persistent mode or `--on`. |
| Bugbot | Treat existing Bugbot review comments as ordinary forge review threads and use the skill's forge command to triage them. Skip a step that starts, waits for, or configures Bugbot when no authorized Bugbot integration supports it. |
| Cursor cloud agents | Use a local worktree only for steps where local execution is sufficient, as described above. Skip steps that depend on Cursor's hosted machine, remote dashboard, cloud status, or secrets. A local child session is not a Cursor cloud agent. |
| `/visualize` and the built-in `/create-skill` | Use Mermaid or a configured chart tool for `/visualize`. For `/create-skill`, use a registered authoring skill if available, or write a native `SKILL.md` under `.opencode/skills/` as documented in [OpenCode Skills](https://opencode.ai/docs/skills/). |
| A built-in PR tool | Use the forge command already specified by the skill, such as `gh pr create`, through `shell`, or an available authorized forge MCP tool. This is a substitution, not a skip. |

## References

The installed-package smoke test uses OpenCode 2.4.5. See the [installation guide](../guide/01-setup.md) to install the plugin.

- [Cursor pstack Claude Code adapter](https://github.com/cursor/plugins/blob/main/harness/pstack/claude-code/docs/harness/claude-code.md)
- [Cursor setup-pstack skill](https://github.com/cursor/plugins/blob/main/pstack/skills/setup-pstack/SKILL.md)
- [Cursor poteto-agent definition](https://github.com/cursor/plugins/blob/main/pstack/agents/poteto-agent.md)
- [OpenCode V2 tools](https://opencode.ai/docs/tools/)
- [OpenCode 2.4.5 subagent source](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/tool/plugin/subagent.ts)
- [OpenCode V2 agents](https://opencode.ai/docs/agents/)
- [OpenCode V2 models](https://opencode.ai/docs/models/)
- [OpenCode V2 skills](https://opencode.ai/docs/skills/)
- [OpenCode V2 permissions](https://opencode.ai/docs/permissions/)
- [OpenCode V2 instructions](https://opencode.ai/docs/instructions/)
- [OpenCode V2 config](https://opencode.ai/docs/config/)
- [OpenCode V2 config schema](https://opencode.ai/config.json)
- [OpenCode V2 commands](https://opencode.ai/docs/commands/)
- [OpenCode V2 CLI commands](https://opencode.ai/docs/cli/commands/)
- [OpenCode V2 CLI paths](https://opencode.ai/docs/cli/)
- [OpenCode V2 plugins](https://opencode.ai/docs/plugins/)
- [OpenCode V2 server API](https://opencode.ai/docs/build/api)
- [OpenCode migration from V1](https://opencode.ai/docs/migrate-v1/)
- [Git worktree](https://git-scm.com/docs/git-worktree)
