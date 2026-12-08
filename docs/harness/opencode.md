# pstack in OpenCode

pstack skills use Cursor names. Read this file once per parent or child session. `<pstack>` means the installed folder that holds `skills/` and `docs/`. Use the live tool schema and permissions. These mappings take precedence over Cursor-specific instructions in the skills, playbooks, agents, and guide. See [installation](../../README.md#install).

## Tools

| Cursor | OpenCode |
| --- | --- |
| `Task` | `subagent`. Supply `agent`, `description`, and `prompt`. Record the returned `sessionID`. |
| `AskQuestion` | `question` when the client supports its interactive form. Map `allow_multiple` to `multiple` if the live schema offers it. Otherwise ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | Use `todowrite` if the session offers it. It is enabled by `experimental.todo`, which defaults to `false`. Otherwise keep the list in your reply and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Use `skill` with the exact `id` when it resolves to this installation and access is permitted. `disable-model-invocation: true` hides a skill from the advertised list but still allows explicit loading by ID. If the correct local copy is not registered, use `read` on `<pstack>/skills/<name>/SKILL.md` if permitted. Tell the user to type `@<name>`. The bundle installs no slash commands. A principle cited as "the **x** principle skill" has the ID `principle-x`. |
| `Read`, `Write`, `Edit`, `Grep`, `Glob`, `Bash` | Use the available `read`, `write`, `edit` or `patch`, `grep`, `glob`, and `shell` tools and their live schemas. Code Mode tools use their advertised paths through `execute`. A denied tool is not a reason to use a different tool for the same operation. |
| Parallel Task calls | Start independent `subagent` calls without waiting for each result. Use the exposed tool catalog; `execute` combines tools available in Code Mode. Do not sleep, poll, or duplicate child work. |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"` |
| `poteto-agent`, `comment-sicko` | Use `agent: "pstack/poteto-agent"` and `agent: "pstack/comment-sicko"`. A poteto delegate kickoff starts with `Read <pstack>/skills/poteto-mode/worker.md before anything else.` Substitute the absolute path and include the absolute `poteto-mode/SKILL.md` path. For `no-comments`, the parent passes the scoped diff and any relevant history as text or readable files. The bundled reviewer uses `read`, `glob`, and `grep` to inspect that evidence and reports findings. The parent verifies the findings and applies accepted changes. |
| The `model:` line in `poteto-agent`'s file | The OpenCode agent has no configured model. Use the Models table for each spawn so a Cursor slug never reaches the API. |
| `readonly: true` | `agent: "explore"` for exploratory work. It can run shell commands, so instruct it not to change state. If the workflow requires enforced read-only access, use the appropriate specialized agent with explicit permissions for the necessary tools. A clean Git status is not proof of enforced read-only access. |
| `readonly: false` | `agent: "general"` unless the skill names a pstack agent. The child uses its configured permissions. Check that required MCP tools are available. |
| `environment: "cloud"` | Omit. For disjoint local work, create a separate Git worktree and verify its `HEAD` before spawning. Give the child the absolute directory and the expected commit. If the runtime exposes the OpenCode session move utility, direct the child to move its own session and verify its location in a later call before editing. Otherwise use absolute paths and worktree-scoped calls if those suffice. A worktree separates checkouts. Skip when the step requires cloud execution or enforced isolation. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | Prepare the worker's separate worktree at `<b>` or its verified commit before spawning. Verify its HEAD. Never change the parent's shared checkout to the worker's branch. |
| `run_in_background: true` | Omit. Subagents run in the background and notify the parent when idle. |
| `run_in_background: false` | Omit. Use the child's idle report as the completion signal before dependent work. |
| `resume` | Pass the returned `sessionID`, the same `agent`, and a follow-up `prompt` only in poteto-mode's strict resume cases. Omit `sessionID` for a fresh child. Only continue a child of the current session. |
| `file_attachments` | List absolute paths in the brief. |

The v2.4.5 `subagent` schema accepts `agent`, `description`, `prompt`, optional `model`, and optional `sessionID`. There is no `effort`, cloud, or worktree field. Its `model` description restricts overrides to models or variants the user explicitly requests. Use the live schema if it differs. The default subagent depth is one. If a nested spawn is denied, do permitted work directly or have the parent delegate. Say so; do not change `experimental.subagent_depth` without approval.

## Models

| Cursor | OpenCode |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Resolve the actual available `providerID/modelID#variant` for that family, version, and effort. Drop the Cursor `-fast` suffix. Do not guess provider IDs, model IDs, or variants. Pass `model` only for a model or variant the user explicitly chose. |
| A `gemini-*` or other non-Claude slug (including `grok-` and `gpt-`) | Use the same catalog lookup. If unavailable, use a verified same-family alternative only when explicitly approved. Otherwise omit `model` and say so. |
| `auto` or `inherit-parent` | Omit `model`. Use an agent with no configured model so it inherits the parent session model. Keep `pstack/poteto-agent` for pstack delegates. If local configuration adds an agent model, do not claim inheritance until that override is resolved. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `<config>/rules/pstack-models.md`, where `<config>` is the output of `opencode debug paths config`, normally `~/.config/opencode`. Include its absolute path in the global `instructions` array. If the role lines are not in context, read the file. If a role has no confirmed choice, use the configured agent model or inherit the parent model and report the fallback. |
| A role value `<model> <effort>` or Cursor slug | Store `providerID/modelID#variant` for a named variant or `providerID/modelID` for an explicitly accepted model default. `inherit-parent` and `auto` remain valid. A selector confirmed for a role is an explicit choice for that role. Revalidate it for the current project before use. |

The `models` tool is not in the top-level tool list. It lives inside `execute`; find it with `search`. It hides older versions of each model family unless you pass `all: true`. `opencode models` prints only `provider/model` with no variants, so use `opencode api get /api/model` for `providerID`, `modelID`, and `variants`. Filter to the current provider first. Use exact provider, model, and variant IDs from the live catalog. Match a requested budget to a variant with verified effort at or below it. If the user accepts a model default whose effort cannot be verified, pass `providerID/modelID` and report the effort as unspecified. Do not equate `fast` or an unnamed default with a known reasoning level. If the calling skill asks to change effort, use the approved variant or ask for an explicit choice. Preserve panel order and report inherited or dropped seats. Determine the vendor from the underlying model, not a gateway provider ID. Apply a skill's model-family rule to the `modelID` alone, without `providerID/` or `#variant`. So `claude-agent/fable#medium` is in the `fable` family, `claude-agent/opus#medium` in `opus`, and `anthropic/claude-fable-5-2#high` in `claude-fable-*`. If no different vendor is verified and approved for the cross-judge, skip it and say why.

## setup-pstack

OpenCode loads the files named in `instructions` alongside discovered `AGENTS.md` files. Follow the skill's steps with these changes:

- Detect. Enumerate available chat models and variants as in Models, with `all: true` so older entitled versions appear. Use `providerID/modelID#variant`, not a Cursor slug. If a variant or its effort cannot be verified, do not assume it is supported.
- Load. Read `<config>/rules/pstack-models.md` first and preserve confirmed native selectors and panel order. If the file is absent and `<config>/pstack/models.json` exists from package version 0.5.0 or earlier, use its roles and budget as candidates for confirmation. Nothing reads that file now. Leave it intact and tell the user to expect no role models until the new rule is written.
- Defaults. Resolve each default slug against the detected catalog, keeping the family, version, and target effort: Opus 5.5 `xhigh`, Opus 5.5 `high`, Fable 5.2 `high`, and Gemini 4 Neon `xhigh`. Drop `-fast`. If no verified match exists, mark it as needing a choice and recommend `inherit-parent` for that role. Offer `auto` too. Preserve the nine role labels, panel order, and repeated seats.
- Budget. Keep the three labels and effort ladder from the skill. Select an available variant of the same family at the target effort or the highest verified effort below it. Use the variant after `#`, not a Cursor suffix, for effort. If no comparable variant is available, offer the model default with unspecified effort and require explicit acceptance for that role. Keep a previously confirmed default selector if the model is still available and the user does not replace it. Preserve user-selected families and panel lengths on reruns. Apply old-slug migrations only to legacy Cursor values. Tell the user what changed. Validate every chat model ID and every named variant against the catalog. Confirm the full set of choices before writing. If the `question` tool is unavailable or cancelled, as it is in headless `opencode run`, print the proposed rule and do not write it. Write only after the user confirms in a reply.
- Write. Write `<config>/rules/pstack-models.md` with no frontmatter. Keep the `# defaults: 3` marker, the `# budget` line and the role labels from step 5. Explain that inheritance aliases omit the `subagent` tool's `model` and require an agent without a configured model. Merge the rule's absolute path into the active global `opencode.json` or `opencode.jsonc` `instructions` array. Preserve other settings and keep role lines out of `AGENTS.md` and `CLAUDE.md`. Read both files back and reload if the rule is not in context.

If a selector is rejected or becomes unavailable, do not pass it again. Ask for a new explicit choice or inherit the parent model and report the fallback. For a cross-judge, skip rather than claim unverified vendor independence.

## Paths

| Cursor | OpenCode |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.opencode/skills/`, `<config>/skills/`. The npm package registers bundled skills with paths that keep sibling files available. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | OpenCode loads this package through `plugins`. Locate `<pstack>` through the registered skill path. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md` or additional files named in `instructions`. Do not assume `.mdc` discovery. The model rule uses its own instruction file. See Models. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists. The bundle ships the skills, `docs/guide/`, and `README.md`. Read the local copy and never fetch it. Give the user `https://github.com/just-joshn/opencode-pstack/blob/main/<path>` when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `opencode session list --format json --max-count 10000` finds candidate top-level sessions of the current project. Without `--max-count` it returns only the newest 100. Use a returned child ID or `GET /api/session?parentID=<sessionID>` for children. Confirm each ID and its project/location before running `opencode session export <sessionID>`. Never substitute the newest session for the current one. Exports are JSON. Inspect their shape before processing and use `--sanitize` for shared exports. Skip transcript-dependent work when the session or workspace cannot be verified. |

## Cursor-only features

OpenCode has no Cursor Automations, Bugbot, Cursor cloud agents, or Cursor built-in PR tool. When a step needs one, put one line in your reply, `Skipped in OpenCode: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | OpenCode |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. OpenCode has its own automations, not the Cursor routine or webhook contract. Do not silently create substitute automations. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command that the step gives. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | Use local worktrees for disjoint outputs as in Subagent fields where permitted. Skip a step that needs the cloud agent itself, such as its dashboard status or its own machine. |
| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |
| Other Cursor commands, plugins or unavailable MCP tools | Use a separately installed, documented equivalent only if it provides the required behavior and permissions. Otherwise skip with the line. This package bundles `deslop`, `control-cli`, and `control-ui` from `cursor-team-kit`. Load them by ID. Do not invent a replacement for `/in-cloud`. |
| `/loop` | OpenCode's built-in `/goal <finish condition>` keeps a session working across turns. When the agent ends a turn, a reviewer checks the condition and sends it back to work until the condition holds or the agent reports a blocker. The goal can also pause on its own, such as after 50 rounds or when its reviewer gives no verdict, and `/goal resume` restarts it. Only the user can start it, and an active goal shows as a message that begins `A goal is now active for this session.` When a step calls for `/loop` and no goal is active, tell the user once to send `/goal` with the finish condition, then keep working. Under a goal, end each turn with the condition's current state. Use an authorized OpenCode automation only for a time or event wake that `/goal` cannot express. |
| Custom Mode | OpenCode has no mode that keeps a skill on every turn. Tell the user to attach `@poteto-mode` at the start of each new task. |
| `/add-plugin`, Customize in the sidebar | Add the package to `plugins` in `opencode.json` or `opencode.jsonc`. See the [README install steps](../../README.md#install). |
| `make-bot-ui` | The skill needs Cursor Automations, so skip it with the line. Do not build a substitute webhook. |
| Origin, the forge behind the `origin` and `origin pr` commands | Use `gh`, or the forge command the step gives. The playbooks use `origin` only when `command -v origin` succeeds and fall back to `gh`. |
| Project worker | A Cursor Project coordinator that directs workers. Use `subagent` with `agent: "pstack/poteto-agent"`. Start its kickoff with the `worker.md` line from Subagent fields. |
| `/visualize` | Use Mermaid or a configured diagram tool. |
| `/create-skill` | Use a registered authoring skill or write native OpenCode skill files under `.opencode/skills/` using the [skill format](https://opencode.ai/docs/skills/). |

## References

- [Cursor's Claude Code adapter](https://github.com/cursor/plugins/blob/main/harness/pstack/claude-code/docs/harness/claude-code.md)
- [OpenCode v2 tools](https://opencode.ai/docs/tools/), [agents](https://opencode.ai/docs/agents/), [skills](https://opencode.ai/docs/skills/), [models](https://opencode.ai/docs/models/), [commands](https://opencode.ai/docs/commands/), [config](https://opencode.ai/docs/config/), [instructions](https://opencode.ai/docs/instructions/), [plugins](https://opencode.ai/docs/plugins/)
- [OpenCode CLI commands](https://opencode.ai/docs/cli/commands/), [CLI paths](https://opencode.ai/docs/cli/), [v2.4.5 subagent schema](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/tool/plugin/subagent.ts)
