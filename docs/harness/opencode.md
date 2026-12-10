# pstack in OpenCode

pstack skills use Cursor names. In OpenCode, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the installed plugin folder that holds `skills/`, `agents/`, and `docs/`. If a Cursor field has no row, drop it and say so. Never pass a field or value the live tool schema rejects.

## Tools

| Cursor | OpenCode |
| --- | --- |
| `Task` | `subagent`. Supply `agent`, `description`, and `prompt` (plus optional `model` and `sessionID`). Record the returned `sessionID`. |
| `AskQuestion` | `question` when the client supports interactive prompts. In headless `opencode run`, `question` is cancelled with an error, so ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` if enabled (`experimental.todo: true`). Otherwise keep the checklist in your reply and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Call the `skill` tool with `{ "id": "<name>" }`. `disable-model-invocation: true` hides a skill from the advertised list (`autoinvoke: false`) while still allowing explicit loading by ID. If `skill` is unavailable, `read` `<pstack>/skills/<name>/SKILL.md`. Tell the user to type `/<name>`, `/pstack:<name>`, or `@<name>`. A principle cited as "the **x** principle skill" has ID `principle-x`. |
| `Read`, `Write`, `Edit`, `Bash` | `read`, `write`, `edit`, `shell`. |
| `Grep`, `Glob` | `grep`, `glob` (or `shell` with `rg` when not exposed). |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"`. It inherits the session's MCP tools. |
| `poteto-agent`, `comment-sicko` | `agent: "pstack/poteto-agent"` and `agent: "pstack/comment-sicko"`. Every `pstack/poteto-agent` kickoff starts with `Read <pstack>/skills/poteto-mode/worker.md before anything else.` using the absolute path, plus the absolute `poteto-mode/SKILL.md` path. The plugin also attaches `worker.md` and the `poteto-mode` skill to the first prompt of every `pstack/poteto-agent` session, so a worker that sees both in context needs no search. For `no-comments`, pass the scoped diff and history to `pstack/comment-sicko`, which can only `read`, `glob`, and `grep`. It cannot run git or `/why`, so the parent runs `/why` where no-comments step 2 calls for it, and applies accepted edits. |
| The `model:` line in `poteto-agent`'s file | Dropped when registering `pstack/poteto-agent` so no Cursor slug ever reaches the API. Map the role model with the Models table on every `subagent` call. |
| `readonly: true` | `agent: "explore"` for read-only codebase exploration. It can run `shell`, and a global `allow` rule in `opencode.json(c)` overrides its edit denial, so also state "do not edit files" in the brief and verify `git status` afterward. For enforced read-only review, use `pstack/comment-sicko`. |
| `readonly: false` | `agent: "general"` unless the skill names a pstack agent. |
| `environment: "cloud"` | Omit. Before spawning, create an OpenCode worktree of `<repo>`, the absolute repository path, with `opencode api POST /api/worktree -H "x-opencode-directory:<repo>" -d '{"projectID":"<id>","name":"<task>"}'`, with `<id>` from `project.id` in `opencode api GET /api/location -H "x-opencode-directory:<repo>"`. This works for any repository. `opencode api` ignores the working directory, so always pass `<repo>` in that header. When `<repo>` is the session's own project, `opencode.worktree_create({ name })` in Code Mode does the same. Both return the worktree `directory` with no branch checked out. Run `git -C <directory> switch -c <task-branch>` so the worker commits onto a branch, then check `git -C <directory> rev-parse HEAD`. Spawn the worker with a kickoff of only the `worker.md` line and `Your task arrives after this session moves into its worktree.`, with no task details, so it cannot start work in the parent checkout. When it goes idle, move it with `opencode.session.move({ sessionID, directory })` or `opencode api POST /api/session/<sessionID>/move -H "x-opencode-directory:<repo>" -d '{"directory":"<directory>"}'`, then send the task with the same `sessionID`. Its tools now run in the worktree. After the worker's last turn, check that `<task-branch>` holds its commits, then remove the worktree with `opencode.worktree_remove` or `opencode api DELETE /api/worktree -H "x-opencode-directory:<repo>" -d '{"projectID":"<id>","directory":"<directory>","force":false}'`. Removal keeps `<task-branch>` but discards commits that are on no branch, and the worker session can take no further prompt. Use `git worktree add -b <task-branch>` only when the `opencode` CLI is unavailable, and then put the absolute directory and expected commit in the brief. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | Add `"branch":"<b>"` (the starting ref) to the `POST /api/worktree` body above, since `worktree_create` takes no ref. Check that the worktree `HEAD` equals `git rev-parse <b>`, then create `<task-branch>` there as above. |
| `run_in_background: true` | Omit. OpenCode v2 subagents always run in the background. The parent receives `<background-result kind="subagent" state="completed">` with the child's final text, or `state="error"` with the failure. Stop a running child with `opencode api POST /api/session/<sessionID>/interrupt`. |
| `resume` | Pass `sessionID` (the ID returned by `subagent`), the same `agent`, and a follow-up `prompt` only in poteto-mode's strict resume cases. Omit `sessionID` for a fresh child. |
| `file_attachments` | List absolute file paths in the brief. |

## Models

| Cursor | OpenCode |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Resolve the live `providerID/modelID#variant` (e.g. `anthropic/claude-opus-5-5#xhigh`) from the OpenCode catalog (`opencode api GET /api/model`). Drop `-fast`. Never guess provider, model, or variant IDs. |
| A `gemini-*` or other non-Claude slug | Includes `grok-*` and `gpt-*`. Resolve via the live OpenCode catalog (`providerID/modelID#variant`). If unavailable, omit `model` so the child inherits the parent session model, and say so. |
| `auto` or `inherit-parent` | Omit `model`. Both bundled pstack agents have no pinned model, so omitting `model` inherits the parent session model. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `<config>/rules/pstack-models.md`, where `<config>` is the output of `opencode debug paths config` (normally `~/.config/opencode`). Add its absolute path to the `instructions` array in `<config>/opencode.jsonc` (or `opencode.json`) so OpenCode loads it into every session. If the role lines are not in context, read the file. If the file or the role's line is missing, use the skill's default slug, mapped with this table. |
| A role value `<model> <effort>`, such as `opus high` | Store native `providerID/modelID#variant` (or `providerID/modelID` when using an explicitly accepted default) and pass it as `model` to `subagent`. |

## setup-pstack

OpenCode loads files listed in `instructions` in `opencode.json(c)` into every session, so `setup-pstack` writes its rule under `<config>/rules/pstack-models.md` and registers its path in `instructions`. Follow its steps with these changes:

- Detect. Inspect available models and variants via `opencode api GET /api/model` (or via `execute` Code Mode if exposed), not `opencode models` (which omits variants). Record selectors as `providerID/modelID#variant`. Never write a `-fast` suffix. Where the skill compares families or efforts, the family is `providerID/modelID` and the effort is the `#variant`, so the budget step works as written.
- Defaults. Resolve each default Cursor slug against the detected catalog (`claude-opus-5-5-xhigh-fast` maps to `xhigh`, `claude-opus-5-5-high-fast` maps to `high`, `claude-fable-5-2-high` maps to `high`, and `gemini-4-neon-xhigh` maps to `xhigh`). If a default model is not in the catalog, recommend `inherit-parent` for that role or panel seat, even when another vendor is available. Offer a detected model there only when the user asks to change that role.
- Budget. Map the chosen budget (`large`, `medium`, `small`) to the highest verified variant at or below the target effort in the same family. Confirm every role before writing.
- Write. Write `<config>/rules/pstack-models.md` with no frontmatter, keeping the `# defaults: 3` line, the `# budget` line, and one line per role. Add the rule's absolute path to the global `opencode.json(c)` `instructions` array without removing existing entries. Never put role lines in `AGENTS.md` or `CLAUDE.md`.

## Paths

| Cursor | OpenCode |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `~/.config/opencode/skills/` (OpenCode also discovers `.claude/skills/` and `.agents/skills/`). |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Configured via `plugins` in `opencode.json(c)` or installed with `opencode plugin add`. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md` or file paths in `opencode.json(c)` `instructions`. OpenCode never reads `.mdc` files. The model rule uses `<config>/rules/pstack-models.md` via `instructions`. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists (`skills/`, `agents/`, `docs/guide/`, `docs/harness/opencode.md`, and `README.md`). Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `opencode session list --format json --max-count 10000` lists top-level sessions for the current project, newest first, so the first entry is the current session (default without `--max-count` is 100). Read only sessions from that list and their children. List a session's child sessions with `opencode api GET "/api/session?parentID=<sessionID>"`. Export a verified session with `opencode session export <sessionID>` (add `--sanitize` before sharing). |

## Cursor-only features

OpenCode has no Cursor Automations, Bugbot, Cursor cloud agents, or Cursor built-in PR tool. When a step needs one, put one line in your reply, `Skipped in OpenCode V2: <step>. <reason>.`, then go on to the next step. Write that line verbatim on its own line, once per skipped step and never when nothing was skipped. Saying in other words that you skipped a step does not count. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line, as in `Skipped in OpenCode V2: create the webhook routine. OpenCode has no Cursor Automations. Placeholder: <WEBHOOK_URL>.`

| Cursor | OpenCode |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. OpenCode does not implement the Cursor routine or webhook contract. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command that the step gives, such as `gh`. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to an OpenCode worktree that the worker session moves into, as in Subagent fields. Skip a step that needs the cloud agent dashboard or cloud machine itself. |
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
