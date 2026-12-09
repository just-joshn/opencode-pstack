# pstack in OpenCode

pstack skills use Cursor names. In OpenCode, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the installed plugin folder that holds `skills/`, `agents/`, and `docs/`. If a Cursor field has no row, drop it and say so. Never pass a field or value the live tool schema rejects.

## Tools

| Cursor | OpenCode |
| --- | --- |
| `Task` | `subagent`. Supply `agent`, `description`, and `prompt` (plus optional `model` and `sessionID`). Record the returned `sessionID`. |
| `AskQuestion` | `question` when the client supports interactive prompts. In headless `opencode run`, `question` is auto-rejected, so ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` if enabled (`experimental.todo: true`). Otherwise keep the checklist in your reply and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Call the `skill` tool with `{ "id": "<name>" }`. `disable-model-invocation: true` hides a skill from the advertised list (`autoinvoke: false`) while still allowing explicit loading by ID. If `skill` is unavailable, `read` `<pstack>/skills/<name>/SKILL.md`. Tell the user to type `/<name>`, `/pstack:<name>`, or `@<name>`. A principle cited as "the **x** principle skill" has ID `principle-x`. |
| `Read`, `Write`, `Edit`, `Bash` | `read`, `write`, `edit`, `shell`. |
| `Grep`, `Glob` | `grep`, `glob` (or `shell` with `rg` when not exposed). |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"`. It inherits the session's MCP tools. |
| `poteto-agent`, `comment-sicko` | `agent: "pstack/poteto-agent"` and `agent: "pstack/comment-sicko"`. Every `pstack/poteto-agent` kickoff starts with `Read <pstack>/skills/poteto-mode/worker.md before anything else.` using the absolute path, plus the absolute `poteto-mode/SKILL.md` path. If no path was passed, `pstack/poteto-agent` loads `poteto-mode` via the `skill` tool (`{ "id": "poteto-mode" }`) or reads `<pstack>/skills/poteto-mode/SKILL.md`. For `no-comments`, pass the scoped diff and history to `pstack/comment-sicko` (read-only) and apply accepted edits in the parent. |
| The `model:` line in `poteto-agent`'s file | Dropped when registering `pstack/poteto-agent` so no Cursor slug ever reaches the API. Map the role model with the Models table on every `subagent` call. |
| `readonly: true` | `agent: "explore"` for read-only codebase exploration. It can run `shell`, so also state "do not edit files" in the brief and verify `git status` afterward. For enforced read-only review, use `pstack/comment-sicko`. |
| `readonly: false` | `agent: "general"` unless the skill names a pstack agent. |
| `environment: "cloud"` | Omit. Create a separate Git worktree locally, verify its `HEAD`, and pass the absolute worktree path and expected commit in the brief. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | Prepare the worker's Git worktree at `<b>` before spawning and pass its path in the brief. |
| `run_in_background: true` | Omit. OpenCode v2 subagents always run in the background and notify the parent when idle. |
| `resume` | Pass `sessionID` (the ID returned by `subagent`), the same `agent`, and a follow-up `prompt` only in poteto-mode's strict resume cases. Omit `sessionID` for a fresh child. |
| `file_attachments` | List absolute file paths in the brief. |

## Models

| Cursor | OpenCode |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Resolve the live `providerID/modelID#variant` (e.g. `anthropic/claude-opus-5-5#xhigh`) from the OpenCode catalog (`opencode api get /api/model`). Drop `-fast`. Never guess provider, model, or variant IDs. |
| A `gemini-*` or other non-Claude slug (including `grok-*` and `gpt-*`) | Resolve via the live OpenCode catalog (`providerID/modelID#variant`). If unavailable, omit `model` so the child inherits the parent session model, and say so. |
| `auto` or `inherit-parent` | Omit `model`. Both bundled pstack agents have no pinned model, so omitting `model` inherits the parent session model. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `<config>/rules/pstack-models.md`, where `<config>` is the output of `opencode debug paths config` (normally `~/.config/opencode`). Add its absolute path to the `instructions` array in `<config>/opencode.jsonc` (or `opencode.json`) so OpenCode loads it into every session. If the role lines are not in context, read the file. |
| A role value `<model> <effort>`, such as `opus high` | Store native `providerID/modelID#variant` (or `providerID/modelID` when using an explicitly accepted default) and pass it as `model` to `subagent`. |

## setup-pstack

OpenCode loads files listed in `instructions` in `opencode.json(c)` into every session, so `setup-pstack` writes its rule under `<config>/rules/pstack-models.md` and registers its path in `instructions`. Follow its steps with these changes:

- Detect. Inspect available models and variants via `opencode api get /api/model` (or via `execute` Code Mode if exposed), not `opencode models` (which omits variants). Record selectors as `providerID/modelID#variant`. Never write a `-fast` suffix.
- Defaults. Resolve each default Cursor slug against the detected catalog (`claude-opus-5-5-xhigh-fast` maps to `xhigh`, `claude-opus-5-5-high-fast` maps to `high`, `claude-fable-5-2-high` maps to `high`, and `gemini-4-neon-xhigh` maps to `xhigh`). If a model is unavailable, recommend `inherit-parent` for that role.
- Budget. Map the chosen budget (`large`, `medium`, `small`) to the highest verified variant at or below the target effort in the same family. Confirm every role before writing.
- Write. Write `<config>/rules/pstack-models.md` with no frontmatter, keeping the `# defaults: 3` line, the `# budget` line, and one line per role. Add the rule's absolute path to the global `opencode.json(c)` `instructions` array without removing existing entries. Never put role lines in `AGENTS.md` or `CLAUDE.md`.

## Paths

| Cursor | OpenCode |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `~/.config/opencode/skills/` (OpenCode also discovers `.claude/skills/` and `.agents/skills/`). |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Configured via `plugins` in `opencode.json(c)` or installed with `opencode plugin add`. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md` or file paths in `opencode.json(c)` `instructions`. OpenCode never reads `.mdc` files. The model rule uses `<config>/rules/pstack-models.md` via `instructions`. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists (`skills/`, `agents/`, `docs/guide/`, `docs/harness/opencode.md`, and `README.md`). Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `opencode session list --format json --max-count 10000` lists top-level sessions for the current project (default without `--max-count` is 100). Child sessions are queried via `GET /api/session?parentID=<sessionID>`. Export a verified session with `opencode session export <sessionID>` (add `--sanitize` before sharing). |

## Cursor-only features

OpenCode has no Cursor Automations, Bugbot, Cursor cloud agents, or Cursor built-in PR tool. When a step needs one, put one line in your reply, `Skipped in OpenCode: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | OpenCode |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. OpenCode does not implement the Cursor routine or webhook contract. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command (`gh`). Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to a local Git worktree, as in Subagent fields. Skip a step that needs the cloud agent dashboard or cloud machine itself. |
| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |

## Other Cursor names

| Cursor | OpenCode |
| --- | --- |
| `/loop` | OpenCode's built-in `/goal <finish condition>` keeps a session working across turns until the finish condition holds. Only the user can start it; tell the user once to send `/goal <condition>`, then keep working. |
| Custom Mode | OpenCode has no mode that auto-attaches a skill on every turn. Tell the user to start each task with `/poteto-mode` (or `@poteto-mode`). |
| `/add-plugin` | Run `opencode plugin add <package-or-git-spec>` or add the plugin entry to `plugins` in `opencode.json(c)`. |
| Project worker | Use `subagent` with `agent: "pstack/poteto-agent"` and open the kickoff with the `worker.md` line. |
| `/visualize` | Render a Mermaid diagram in your reply. |
| `/create-skill` | Write `.opencode/skills/<name>/SKILL.md` following the OpenCode skills spec. |
| `deslop`, `control-cli`, `control-ui` from `cursor-team-kit` | Bundled directly by `opencode-pstack`. Invoke as `/deslop`, `/control-cli`, `/control-ui` (or `@deslop`, `@control-cli`, `@control-ui`, or via the `skill` tool). |
| `make-bot-ui` | Needs Cursor Automations, so skip with the line. |
