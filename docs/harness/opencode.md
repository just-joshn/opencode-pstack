# pstack in OpenCode

pstack skills use Cursor names. Read this adapter once per session and apply its mappings before following the skills. `<pstack>` is the installed folder containing `skills/` and `docs/`, two levels above the base directory of a loaded pstack skill. The live OpenCode tool schemas, permissions, and policies take precedence. Use direct tools by their advertised names and Code Mode tools through `execute` at their advertised paths. Do not use another tool to bypass a denied action.

## Tools

| Cursor | OpenCode |
| --- | --- |
| `Task` | `subagent`, with `agent`, `description`, and `prompt`. Record the returned `sessionID`. |
| `AskQuestion` | Use `question` if permitted and the client supports the form. If the client is noninteractive, ask in plain text and end the turn when the workflow needs an answer. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` if the session offers it. OpenCode offers it only when `experimental.todo` is `true`. Otherwise keep the list in your reply and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Call `skill` with `{"id":"<name>"}`, or `read` `<pstack>/skills/<name>/SKILL.md`, and follow it. pstack skills set `disable-model-invocation: true`, so OpenCode leaves them out of the advertised skill list, but `skill` still loads one by its ID. When you tell the user to type it, write `@<name>`. |
| `Grep`, `Glob` | Use `grep` and `glob`. Use `shell` with `rg` only if the native tool is unavailable, shell is permitted, and the search itself is permitted. A denial is not unavailability. |
| `Read`, `Write`, `Edit`, `Bash` | Use the available `read`, `write`, `edit` or `patch`, and `shell` tools with their live schemas. |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| `subagent_type: <name>` | `agent: "<name>"`. The `subagent` tool also takes `description` and `prompt`. |
| `subagent_type: generalPurpose` | `agent: "general"` |
| `poteto-agent`, `comment-sicko` | Use `agent: "pstack/poteto-agent"` and `agent: "pstack/comment-sicko"`. Start a poteto delegate's kickoff with `Read <pstack>/skills/poteto-mode/worker.md before anything else.` Use the absolute path and include the absolute path to `poteto-mode/SKILL.md`. Subagent nesting defaults to one level. |
| The `model:` line in `poteto-agent`'s file | The bundled agent file has no `model` line, because OpenCode reads an agent's `model` as `provider/model#variant`. Pass `model` only when the role's line in the model rule names a real model, mapped with the Models table. The user confirmed that line in `setup-pstack`, so it counts as the explicit choice the `subagent` tool requires. Otherwise omit `model`, so the agent runs on the session model, and say so. |
| `readonly: true` | Use `agent: "explore"` for exploratory work. It can run shell commands. Scope the brief and instruct it not to change state. If the workflow requires enforced read-only access, use a specialized agent with explicit read-only permissions. A clean Git status is not an access boundary. |
| `readonly: false` | Use `agent: "general"` unless the workflow names a specialized agent. Check the chosen agent's permissions and MCP access. |
| `environment: "cloud"` | When local work suffices, give each writer a separate worktree and its verified starting commit. If available, have the child move its session into that worktree and verify the location before editing. Otherwise use worktree-scoped calls only if those suffice. Skip tasks that require the hosted environment or enforced isolation. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | Create the worker's worktree at `<b>` before you start it, with `git worktree add -b <new-branch> <path> <b>`, and check its HEAD. Do not tell the worker to check out `<b>`, because Git refuses a branch that another worktree has checked out. Never switch the parent's checkout. |
| `run_in_background` | Omit. Subagents always run in the background. Use the child's idle report before starting dependent work. Do not poll or duplicate its work. |
| `resume` | Pass the `sessionID` that the earlier `subagent` call returned, only in poteto-mode's resume cases. OpenCode accepts only a child of the current session. |
| `file_attachments` | List the paths in the brief. |

## Models

| Cursor | OpenCode |
| --- | --- |
| Cursor model slugs, including Claude, Gemini, GPT, and Grok | Resolve the underlying family, release, and reasoning target against the live catalog. Use `providerID/modelID#variant` for a user-confirmed override. Do not pass a Cursor slug, `-fast` suffix, or separate `effort` field. |
| `auto` or `inherit-parent` | Omit `model` and keep the required specialized agent. It inherits the parent model if its profile has no configured model. Check local overrides before claiming inheritance. |
| The Cursor rule `~/.cursor/rules/pstack-models.mdc` | Use `rules/pstack-models.md` under the directory returned by `opencode debug paths config`. If the rule is missing or a role has no confirmed selection, use the configured agent model or inherit the parent model and report the fallback. |
| A confirmed role value | Store `providerID/modelID#variant`, or `providerID/modelID` if the user chose the supported model default. Revalidate it in the current catalog before passing it. An unavailable variant needs a new choice. Do not silently omit the variant or change its effort. |

Use the advertised `models` tool or `opencode api get /api/model`. Check that each selected chat model and variant is available. Identify panel members by the vendor of the underlying model. Two gateways to the same vendor do not count as independent judges. Preserve panel order and report any seats that could not be filled.

## setup-pstack

Resolve `<config>` with `opencode debug paths config`. Follow the skill with these OpenCode substitutions:

- **Detect.** Read the live chat model IDs and supported variant IDs as described above. If detection fails, ask for the exact choices. Do not infer availability from an upstream default.
- **Load.** Keep `<config>/rules/pstack-models.md` and its existing registration. Preserve its confirmed selectors, budget, and panel order. If the rule is absent, read `roles` and `budget` from `<config>/pstack/models.json` when it exists. Treat those values as choices to validate and confirm. Leave the JSON file intact. Apply old-default migrations only to values known to be legacy Cursor defaults.
- **Choose.** Treat Cursor defaults as target families, releases, and efforts. Keep the skill's budget ladder and its separate Gemini panel target. Read a native selector's variant after `#`. Offer the highest supported, verified effort at or below the target in the same family, or mark the role as needing a choice. Do not treat an unnamed default as a known effort. Show the exact selectors, aliases, and unresolved roles before asking the user to confirm.
- **Write and register.** Write only `<config>/rules/pstack-models.md` with no frontmatter. Keep the `# defaults: 3` marker, budget line, and role labels. Store native selectors or `inherit-parent` and `auto`, with panel entries in comma-separated lists. Merge the rule's absolute path into the existing global `opencode.json` or `opencode.jsonc` `instructions` array. Preserve unrelated settings and instruction paths. Read back the rule and configuration, then reload and confirm the rule is loaded.

## Paths

| Cursor | OpenCode |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `<config>/skills/`. Write new OpenCode verification skills under `.opencode/skills/`. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Call `skill` with `{"id":"poteto-mode"}` when it resolves to this installation. The base directory it reports is `<pstack>/skills/poteto-mode`. The npm release version is in `<pstack>/package.json`. `plugin.json` records the source plugin version. |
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
| Other Cursor commands, plugins, or MCP tools, such as `/deslop`, `control-ui`, `control-cli`, `/in-cloud` | Use an installed equivalent only when it does the same job with the same permissions. Otherwise report the skipped step and any required gate it leaves unverified. |
