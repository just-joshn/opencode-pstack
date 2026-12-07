# pstack in OpenCode

pstack skills use Cursor names. In OpenCode, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the folder that holds `skills/` and `docs/`, two levels above the base directory that OpenCode gives for a loaded pstack skill. If a Cursor field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

## Tools

| Cursor | OpenCode |
| --- | --- |
| `Task` | `subagent` |
| `AskQuestion` | `question`. A client without the interactive form, such as `opencode run`, cancels it, so ask in plain text there. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` if the session offers it. OpenCode offers it only when `experimental.todo` is `true`. Otherwise keep the list in your reply and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Call `skill` with `{"id":"<name>"}`, or `read` `<pstack>/skills/<name>/SKILL.md`, and follow it. pstack skills set `disable-model-invocation: true`, so OpenCode leaves them out of the advertised skill list, but `skill` still loads one by its ID. When you tell the user to type it, write `@<name>`. |
| `Grep`, `Glob` | `grep`, `glob`. Use `shell` with `rg` when the agent's permissions deny them. |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| `subagent_type: <name>` | `agent: "<name>"`. The `subagent` tool also takes `description` and `prompt`. |
| `subagent_type: generalPurpose` | `agent: "general"` |
| `poteto-agent`, `comment-sicko` | `agent: "poteto-agent"`, `agent: "comment-sicko"`. A subagent cannot start another subagent while `experimental.subagent_depth` is `1`, its default. |
| The `model:` line in `poteto-agent`'s file | The OpenCode tree removes it, because OpenCode reads an agent's `model` as `provider/model#variant`. Pass `model` only when the role's line in the model rule names a real model, mapped with the Models table. The user confirmed that line in `setup-pstack`, so it counts as the explicit choice the `subagent` tool requires. Otherwise omit `model`, so the agent runs on the session model, and say so. |
| `readonly: true` | `agent: "explore"`. It keeps `shell`, so the brief also says "do not edit files", and you check `git status` afterward. |
| `readonly: false` | `agent: "general"`. It keeps the session's MCP servers. It cannot use `question`. |
| `environment: "cloud"` | Call `worktree_create` in the `opencode` namespace and put the `directory` it returns in the brief. The worker's first call moves its own session to that directory with the session `move` utility. Name the branch or commit the worker checks out. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | Create the worker's worktree at `<b>` before you start it, with `git worktree add -b <new-branch> <path> <b>`, and check its HEAD. Do not tell the worker to check out `<b>`, because Git refuses a branch that another worktree has checked out. Never switch the parent's checkout. |
| `run_in_background: true` | Omit. Subagents always run in the background, and you receive a report when each one goes idle. |
| `resume` | Pass the `sessionID` that the earlier `subagent` call returned, only in poteto-mode's resume cases. OpenCode accepts only a child of the current session. |
| `file_attachments` | List the paths in the brief. |

## Models

| Cursor | OpenCode |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh-fast` | `model: "<id>#<effort>"`. `<id>` is the `provider/model` value that the `models` tool in the `opencode` namespace returns for that family and version, and `<effort>` must be one of that model's `variants`. If it is not, drop `#<effort>` and say so. Drop `-fast`. |
| A `gemini-*`, `gpt-*`, `grok-*`, or other slug | The same rule. When the `models` tool returns no match, omit `model` so the agent runs on its configured model or the session model, and say so. |
| `auto` or `inherit-parent` | Omit `model`. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `~/.config/opencode/pstack-models.md`. OpenCode loads it into every session when the `instructions` array in `~/.config/opencode/opencode.json` or `opencode.jsonc` lists it, so its role lines are already in context. If they are not, read the file. If the file or the role's line is missing, treat the skill's default slug as a suggestion. Omit `model` and say so, because the `subagent` tool takes `model` only for a choice the user made. |
| A role value `<id> <effort>`, such as `anthropic/claude-sonnet-5-5 high` | `model: "anthropic/claude-sonnet-5-5#high"` |

## setup-pstack

OpenCode loads each file that the `instructions` array lists into every session, so `setup-pstack` writes its rule to `~/.config/opencode/pstack-models.md`. Follow its steps with these changes:

- Detect. The detected models are the `id` values that the `models` tool in the `opencode` namespace returns, each with an effort from its `variants`. Write a real model as `<id> <effort>`, such as `anthropic/claude-sonnet-5-5 high`. The effort is the last token, so the budget step works as written.
- Load. If `~/.config/opencode/pstack-models.md` is missing and `~/.config/opencode/rules/pstack-models.md` exists, opencode-pstack 0.6.0 wrote it. Read its role values as the current choices and rewrite each `<id>#<effort>` as `<id> <effort>`. After you write the new rule, remove the old path from the `instructions` array. Leave the old file in place.
- Defaults. Map each default slug with the rows above: `claude-opus-5-5-xhigh-fast` is the Claude Opus 5.5 `id` with `xhigh`, `claude-opus-5-5-high-fast` is that `id` with `high`, `claude-fable-5-2-high` is the Claude Fable 5.2 `id` with `high`, and `gemini-4-neon-xhigh` is the Gemini 4 Neon `id` with `xhigh`. A default with no detected `id` needs a choice. Offer `inherit-parent`.
- Write. Write `~/.config/opencode/pstack-models.md` with no frontmatter, then the comment lines, the `# budget` line, and one line per role from step 5. Overwrite the whole file. Then make sure the `instructions` array in `~/.config/opencode/opencode.jsonc`, or `opencode.json` when only that file exists, lists `~/.config/opencode/pstack-models.md`. Add the entry when it is missing and keep every other setting. Never put the role lines in `AGENTS.md` or `CLAUDE.md`.

## Paths

| Cursor | OpenCode |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `~/.config/opencode/skills/` |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Call `skill` with `{"id":"poteto-mode"}`. The base directory it reports is `<pstack>/skills/poteto-mode`, and `<pstack>/plugin.json` holds the version. This works whether the npm plugin or the `skills` array installed pstack. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md`, or `CLAUDE.md` in a directory that has no `AGENTS.md`. OpenCode does not discover `.mdc` files. The model rule is the exception. See Models. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists. The tree ships the skills, `docs/guide/`, and `README.md`. Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | Run `opencode session list --format json` from the workspace. It lists this project's sessions, newest first, with `id` and `directory`. The current session's ID is in the `OPENCODE_SESSION_ID` environment variable of `shell`. Do not take the newest session as the current one, because another session in the same workspace can be newer. Run `opencode session export <id>` to print one session as JSON, and add `--sanitize` when you share it. A subagent run is a child session whose ID the `subagent` call returned, and the list leaves it out. Read only this workspace's sessions. |

## Cursor-only features

OpenCode has no Cursor Automations, Bugbot, Cursor cloud agents, or built-in PR tool. When a step needs one, put one line in your reply, `Skipped in OpenCode: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | OpenCode |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command that the step gives. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to a worktree, as in Subagent fields. Skip a step that needs the cloud agent itself, such as its dashboard status or its own machine. |
| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |
| Cursor `/loop` | Use an OpenCode automation only when the session offers one and the user allows unattended runs. Keep the finish condition, interval, and stop rule. Otherwise skip with the line. |
| Custom Mode, Option+Enter, Alt+Enter | Attach `@poteto-mode` to each task. OpenCode has no persistent mode. |
| `/visualize`, the built-in `/create-skill` | Draw a Mermaid chart for `/visualize`. For `/create-skill`, write a `SKILL.md` under `.opencode/skills/<name>/`. |
| Other Cursor commands, plugins, or MCP tools, such as `/deslop`, `control-ui`, `control-cli`, `/in-cloud` | Use an installed equivalent only when it does the same job with the same permissions. Otherwise skip with the line. Do not invent a replacement. |
