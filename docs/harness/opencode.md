# pstack in OpenCode v2

The shared pstack skills use Cursor names. This adapter takes precedence over Cursor-specific instructions in the skills, playbooks, and guide. Read it once per session. Resolve relative links from the file that names them. `<pstack>` is the installed plugin directory containing `skills/`, `agents/`, and `docs/`.

## Tools

| Cursor | OpenCode v2 |
| --- | --- |
| `Task` | Use `subagent` with `agent`, a short `description`, and a complete `prompt`. Record its returned `sessionID`. See [Tools](https://opencode.ai/docs/tools/#subagent). |
| `AskQuestion` | Use `question` when the client supports its interactive form. Otherwise ask in the chat. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` if the session exposes it. Otherwise keep the checklist in the conversation and update it at each phase. [Set `experimental.todo` to `true`](https://opencode.ai/docs/config/#todos) to enable the tool. |
| Run another pstack skill (`/name` or "the **name** skill") | Call `skill` with `{ "id": "<name>" }`. Users can type `@<name>`, `/<name>`, or `/pstack:<name>`. Use `principle-<name>` for a leaf principle. `disable-model-invocation: true` hides a skill from automatic discovery and leaves explicit activation available. See [Skills](https://opencode.ai/docs/skills/#loading). |
| `Read`, `Write`, `Edit`, `Bash` | Use `read`, `write`, `edit` or `patch`, and `shell` as exposed by the session. |
| `Grep`, `Glob` | Use `grep` and `glob`. |

## Subagent fields

| Cursor | OpenCode v2 |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"`. |
| `poteto-agent`, `comment-sicko` | Use `agent: "pstack/poteto-agent"` and `agent: "pstack/comment-sicko"`. Start each kickoff with `Read <absolute path to worker.md> before anything else.` Include the absolute path to `skills/poteto-mode/SKILL.md` for `pstack/poteto-agent`. The worker also receives the absolute `worker.md` and adapter paths in its system prompt. The comment reviewer can read, glob, and grep. Pass it the scoped files or a saved diff. The parent runs Git and the `why` skill for findings that need history. |
| The `model:` line in `poteto-agent`'s file | Choose a verified model for the role. The packaged worker has no pinned model. If the `subagent` tool does not expose a model override and the role requires one, report the limitation. |
| `readonly: true` | Use `explore` for exploration and tell it to leave files unchanged. `explore` can run shell commands. Use `pstack/comment-sicko` for comment review with the narrower permissions. |
| `readonly: false` | Use `general` unless the workflow names a pstack agent. |
| `environment: "cloud"` | Use a local OpenCode worktree for checkout isolation. See [Worktrees](#worktrees). |
| `environment: "local"` | Omit the field. |
| `cloud_base_branch: <b>` | Pass the starting ref as `branch` when you create the worktree through the API. |
| `run_in_background: true` | Omit the field. Subagents run in the background. Continue when the child reports that it is idle. To stop it, use the documented `session.interrupt` operation. |
| `resume` | For a permitted follow-up, pass the same `sessionID` and a new `prompt`. Use a fresh child otherwise. |
| `file_attachments` | Include absolute paths in the brief. |

Only pass fields accepted by the tool in your session. See [Agents](https://opencode.ai/docs/agents/) and [Permissions](https://opencode.ai/docs/permissions/).

### Worktrees

1. Use `tools.opencode.worktree_create({ name })` in Code Mode to create a worktree in the current project. For an explicit starting ref or a different project, use the [OpenCode API](https://opencode.ai/docs/build/api/#tag-worktree). Get `project.id` from `GET /api/location` with the `location[directory]` query parameter set to the absolute repository path. Send `POST /api/worktree` with `{ "projectID": "<id>", "name": "<task>", "branch": "<starting-ref>" }`. Omit `branch` to use the default starting point.
2. Use the returned `directory`. Verify `HEAD` and create a branch there if the workflow needs commits and the worktree has a detached `HEAD`.
3. Launch the child with only its kickoff line and an instruction to wait for the worktree move. After it goes idle, move it with `tools.opencode.session.move({ sessionID, directory })` or `POST /api/session/{sessionID}/move` with `{ "directory": "<absolute-path>" }`. Send the task in a later tool call using the same session ID.
4. When the workflow calls for cleanup, verify the child is finished and its work is on the expected branch. Remove the worktree with `tools.opencode.worktree_remove({ directory, force: false })` for the current project, or `DELETE /api/worktree` with `{ "projectID": "<id>", "directory": "<absolute-path>", "force": false }`.

The bundled `worktree-audit.sh` queries OpenCode for the latest session at each worktree's exact directory. A session may refer to other checkouts. Cross-check project and child sessions before classifying a checkout, and treat missing evidence as unknown.

## Models

| Cursor | OpenCode v2 |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Treat these as role defaults to look up in OpenCode's live catalog. Use the returned `providerID`, model `id`, and `variants[].id`. Use `providerID/modelID#variant` for verified selectors. Never pass a Cursor slug or infer a variant from its suffix. |
| A `gemini-*` or other non-Claude slug | Look it up in the same catalog. Omit the override if no matching selector is available and say why. |
| `auto` or `inherit-parent` | Omit the model override. With no model configured on the child agent, it inherits the parent session's model. |
| A role value `<model> <effort>`, such as `opus high` | Write `providerID/modelID#variant` or `providerID/modelID` when you select the provider default. The first `/` separates the provider ID from the model ID. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | Read `<config>/rules/pstack-models.md` through OpenCode's `instructions` config. |

Use [OpenCode's model references](https://opencode.ai/docs/models/#references). Compare the same model across variants by catalog identity. When the workflow needs a different vendor, use the underlying model vendor. A routing provider alone does not establish that two models come from different vendors.

### `/setup-pstack`

Apply the upstream role and budget steps with the following OpenCode changes.

1. Get the project model catalog with `GET /api/model`. Set the `location[directory]` query parameter to the active project's absolute path. Use only enabled models and their listed variants. If a default cannot be resolved, offer `inherit-parent` or a confirmed selector. Keep already verified user choices on reruns.
2. Use `opencode debug paths config` to find the OpenCode config directory. Read `rules/pstack-models.md` there if it exists. Keep the upstream `# defaults: 3` and `# budget:` lines, the same role names, and one role per line. Write Markdown with no `alwaysApply` frontmatter.
3. Use the verified variants at or below the target effort for each role. Preserve `inherit-parent` and `auto`. If the catalog cannot prove the requested model or variant, ask before writing it.
4. Write the role file and add its absolute path to the global `instructions` array in `opencode.json` or `opencode.jsonc`. Preserve other config and instruction entries. Do not set the root `model` or pin a workflow model on the plugin agents in place of the role file. See [Instructions](https://opencode.ai/docs/instructions/#configuration).
5. For a project verification skill, write `.opencode/skills/<skill-id>/SKILL.md` and keep its scripts and references beside it.

## Paths and transcripts

| Cursor | OpenCode v2 |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/` and `~/.config/opencode/skills/`. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Use `plugins` in `opencode.json(c)`, or `opencode plugin add <package-or-git-spec>`. A package declares its server part in `package.json` `exports`. |
| `.cursor/rules/*.mdc`, always-applied rules | Use `AGENTS.md` or the `instructions` array. Store the pstack model rule separately as described above. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | Read the corresponding local file under `<pstack>` when it is present. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | Use `opencode session list --format json` or `GET /api/session`. Scope API results by `project` or exact `directory`. Use `parentID=null` for root sessions, `parentID=<sessionID>` for children, and follow `cursor.next` to page. Identify the current session by its ID, independent of the list order. Use `opencode session export <sessionID>` to read an in-scope transcript. Use `--sanitize` before sharing an export. |

## Cursor-only features

For each step that needs a Cursor-only feature, write `Skipped in OpenCode V2: <step>. <reason>.` on a line of its own. If a later step needs an unavailable value, name its placeholder in that line. Continue with the steps that can run.

| Cursor | OpenCode v2 |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | For a timed check, use the available OpenCode automation tool or the [documented experimental automation API](https://opencode.ai/docs/build/api/#tag-experimental). Use the `at`, `every`, or `cron` trigger that matches the task, and stop the schedule when its finish condition holds. Skip the Cursor webhook contract, sender-key flow, `update_state` calls, and wake payloads. |
| Bugbot | Read existing Bugbot threads with the forge CLI and judge each comment. Skip any step that requires configuring or starting the Cursor integration itself. |
| Cursor cloud agents | Use subagents in local worktrees for Cursor cloud agents and Projects. Skip the Cursor cloud dashboard and remote machine operations. |
| A built-in PR tool | Use the forge CLI in the playbook. This is a supported substitute. |
| `/loop` | If the playbook specifies a recurring wake, use an OpenCode automation for that interval. Do not assume a continuation command provides a timed wake. |
| Custom Mode | Use `/poteto-mode` or `@poteto-mode` when starting a new task. |
| `/create-skill` | Write a project skill using [OpenCode's skill format](https://opencode.ai/docs/skills/#create). |
| `cursor-team-kit` | `deslop`, `control-cli`, and `control-ui` are bundled. Load them like other pstack skills. |
| `/visualize` | Use the named visualization tool if available. Otherwise return a Mermaid diagram in the conversation. |
| `make-bot-ui` | Skip the parts that depend on the Cursor webhook contract. |
