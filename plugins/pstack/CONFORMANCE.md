# Conformance

## Audit of the live OpenCode Build plugin guides

The December 5, 2026 audit used the six live pages below and tested the npm package against OpenCode 2.4.3, the release
pstack targets. The integration suite also passed on 2.4.5 with the assertion for the pinned CLI version omitted.

| OpenCode guide                                              | What applies to pstack                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Build on OpenCode](https://opencode.ai/docs/build/)        | pstack extends OpenCode as a plugin. It does not embed an OpenCode server or implement a separate client application.                                                                                                                                                                                          |
| [Building plugins](https://opencode.ai/docs/build/plugins/) | `package.json` uses `@opencode/plugin` and exports the server entrypoint as `.` and the standalone contract as `./rpc`. The install examples use `plugins` in `opencode.json(c)`. The integration suite installs the npm tarball before loading it.                                                            |
| [Server](https://opencode.ai/docs/build/plugins/server/)    | The default export uses `Plugin.define`. `setup` reads options and location metadata, registers synchronous transforms and runtime hooks, uses scoped storage, and aborts its server event subscription on unload. History, model setup, and run status pass the tool's cancellation signal to their requests. |
| [TUI](https://opencode.ai/docs/build/plugins/cli/)          | The package's `./tui` export adds the read-only `/pstack-status` dialog.                                                                                                                                                                                                                                       |
| [GUI](https://opencode.ai/docs/build/plugins/gui/)          | The `./gui-experimental` export adds a read-only Desktop status panel. A private 2.4.3 managed server serves the installed bundle; a test window renders it through the real status RPC. The Electron window was unavailable.                                                                                  |
| [Plugin RPC](https://opencode.ai/docs/build/plugins/rpc/)   | `./rpc` exports a contract built with `Rpc.define`, JSON Schema inputs and outputs, and `events: {}`. `setup` registers the handlers. The installed-package tests verify a Node consumer can call `identity` and `status`, OpenCode rejects invalid input, and TypeScript recognizes the declared methods.     |

The six guides do not cover every API pstack uses. The pinned plugin SDK exposes `experimental.idle` and
`ctx.experimental.automation`, and pstack uses them for continuation and native timers and event watches. It also uses
the built-in `/goal` RPC contract, native tool calls, and the experimental job client for remote worker cleanup. The
[OpenAPI reference](https://opencode.ai/docs/openapi.json) specifies the automation and job endpoints and the MCP
configuration fields. The pinned SDK and integration tests cover behavior the guides omit. In particular, an execution
event does not replace the idle hook's phase or its background work snapshot.

## Earlier OpenCode documentation audit

The audit compares pstack's interfaces and examples with the [OpenCode `dev` documentation][oc-dev] at
`40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b`. It uses the [OpenCode 2.4.3 source][oc-release] and an isolated 2.4.3
server to check behavior the docs do not cover. The vendor check verifies the pstack and Team Kit text separately
against `upstream/substitutions.yaml`.

| Official documentation                                                                                                        | What pstack implements and verifies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Plugins][oc-plugins], [Building plugins][oc-build], [Config][oc-config], [Formatting][oc-formatters]                         | `plugins/pstack/package.json` exports `.` and `./rpc`. `index.ts` default-exports `Plugin.define({ id: "pstack", setup })` with unload cleanup. The README shows a directory under `plugins`, the `package`/`options` form, and the documented `experimental.todo` and `experimental.subagent_depth` keys. The installed tarball test loads the package in a private server.                                                                                                                                              |
| [Agents][oc-agents], [Tools][oc-tools], [Permissions][oc-permissions]                                                         | Both bundled Markdown agent files (`poteto-agent.md`, `comment-sicko.md`) use `mode: subagent`, ordered `permissions`, and the Markdown body as the system prompt. Role/seat variants are generated dynamically from them. Workers keep the configured agent ID (or role variant). A role or explicit request selects the session/variant model; otherwise the destination agent's model takes precedence over the parent's.                                                                                              |
| [Skills][oc-skills], [Policies][oc-policies]                                                                                  | Bundled skill IDs come from paths, not display names. `metadata.opencode/autoinvoke` wins over `disable-model-invocation`; frontmatter is optional. The package registers real file paths. The native registry resolves project overrides, policy-denied skills are unavailable, and the slash commands check `skill` permission before attaching a skill. A hidden skill is still explicitly loadable.                                                                                                                   |
| [Commands][oc-commands], [Attachments][oc-attachments], [Instructions][oc-instructions], [Compaction][oc-compaction]          | Command transforms keep the selected session and delivery mode. When a command rewrites text, it retains the attachments and removes stale mention offsets. Persistent mode attaches the current skill to each prompt through the `prompt` hook and keeps a keyed instruction. Compaction and fork behavior are tested against OpenCode transcripts and instruction entries.                                                                                                                                              |
| [Server plugins][oc-server], [Plugin RPC][oc-rpc], [JavaScript client][oc-client], [HTTP API][oc-api], [CLI commands][oc-cli] | The port uses synchronous transforms, native hooks, plugin-scoped storage, location-aware RPC, and public worktree, session, and event APIs. Placement passes the tool's cancellation signal to reads, waits, Git commands and the session requests its cleanup can undo; it checks the signal around worktree creation, automation creation and follow-up prompts, which a cancelled request could leave behind unseen. CLI readback uses `skill.list`, `config.get`, `session.list`, and `experimental.session.export`. |
| [Models][oc-models], [Providers][oc-providers], [MCP servers][oc-mcp]                                                         | Models and variants are resolved from the catalog at the worker's location. Catalog membership is distinct from paid account access. Timers and MCP event watches go through the experimental 2.4.3 automation API and its `automation_create` tool, which requests no permission of its own. An event watch requests `opencode_watch_mcp_event` against the server name and needs a connected MCP server that advertises push support; the MCP servers page does not cover events, so this comes from the 2.4.3 source.  |

### OpenCode 2.4.3 details

- The `dev` docs describe an optional Markdown agent `name` override. [The 2.4.3 agent loader][oc-agent-source]
  already supports it. Setting the model on the session preserves the configured agent's prompt and permissions.
  A follow-up to an old seat ID restores the configured agent and keeps the session's model.
- pstack registers `poteto-agent.md`, `comment-sicko.md`, and generated role variants through `ctx.agent.transform`.
  OpenCode applies configuration after plugins, as it does to built-in agents ([2.4.3 boot order][oc-plugin-order]): global
  `permissions` follow each bundled agent's own rules, and `agents.<id>` rules follow both. A broad global allow can
  therefore loosen a bundled deny, as it can for `general`. During a pstack run, pstack's permission hook still
  denies `question` to the run's workers and child sessions. To keep another bundled deny, such as Comment Sicko's
  `subagent` deny, under a broad global rule, repeat it under `agents.<id>.permissions`.
- The Promise plugin context's `model.list` reads its own location in [2.4.3][oc-plugin-host] and on `dev`.
  Local placement waits for the destination plugin instance and reads its catalog there. OpenCode can evaluate a
  local plugin's modules separately for each location, so the instances in one server process share these catalog
  readers through a process-wide registry. Remote placement uses the host's HTTP client with the explicit
  destination location.
- [2.4.3 prompt admission][oc-prompt-source] resolves skill attachments through the location registry. Its
  `skill` tool separately applies `skill` permissions. Before pstack attaches a skill through a slash command
  or persistent mode, it asserts `skill` permission against the skill ID.
- The [Tools][oc-tools] page says the parent receives a `<subagent>` message. OpenCode 2.4.3 and `dev` both send
  it as [`<background-result kind="subagent">`][oc-subagent-source].
- The [2.4.3 plugin API][oc-plugin-source] exposes `ctx.experimental.automation` and the `experimental.idle` session
  hook. The docs do not cover either. The continuation and MCP tests exercise both against isolated servers.
- If a Promise `execute.before` hook throws, OpenCode fails the tool call. pstack uses this to reject shell commands
  that would start outside the worker's checkout. `context.tool.call` applies the same checks as a model call.
  pstack uses it for the native `subagent` and `automation_create` tools.
- A role can name one of six effort levels: `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`. The role file
  rejects `max`, custom variant names allowed by [Models][oc-models], and the `thinking` variant 2.4.3 adds to
  toggle-only models. Use `inherit-parent` or `auto` for those models.
- [Claude Agent][oc-claude-agent] references such as `claude-agent/opus#high` resolve and count as Anthropic, and a
  Claude Agent model named Fable is restricted outside panels like Anthropic's. The upstream defaults name Anthropic API
  model IDs, so `/setup-pstack` asks for a choice when Claude Agent is the only Claude route.
- The role file is `pstack/models.json` under the directory printed by `opencode debug paths config`. OpenCode uses
  `OPENCODE_CONFIG_DIR` when set, or the `opencode` subdirectory of `XDG_CONFIG_HOME` or `~/.config`.
- Bundled skills keep upstream frontmatter that V2 accepts but does not interpret: `paths` on
  `typescript-best-practices`, and `icon` and `color` on `poteto-mode`. `typescript-best-practices` does not attach
  itself to TypeScript files; it also sets `disable-model-invocation: true`, so it loads only when it is named.
- Importing `@justjoshn/opencode-pstack/rpc` evaluates only the contract, its JSON Schema, and `package.json`.
  `test/unit/rpc.test.ts` checks the modules a fresh process loads. The TypeScript declaration reads the same schema.

### Verification at an earlier revision

- At that revision, 144 unit and integration tests passed with private OpenCode 2.4.3 servers and isolated `HOME` and
  XDG directories. The suite installed and loaded the tarball. It covered project skill overrides and denies, persistent
  mode after restart, native compaction and forks, legacy seat follow-ups, and a worker on a model configured only in its
  destination checkout.
  It also covered the fixes from the second audit pass: a continuation round's later steps, a refused native
  `subagent` call, cancellation of placement requests, `external_directory` for the role file, persistent mode's
  refusal handling, read-only workers' deny rules, queued `/poteto-mode` tasks, `canonical` vendors, and the modules
  `@justjoshn/opencode-pstack/rpc` loads.
- Separate private-server checks at the earlier revision confirmed that relative plugin paths resolve from the config document, `-oc-pstack`
  disables the earlier entry, and an `ask` skill rule requires approval for both `/poteto-mode --on` and its
  subsequent prompt attachments. They also confirmed that a session-level deny on `opencode_worktree_create`
  removes it from Code Mode, that `opencode api` selects a location with `--param 'location[directory]=…'` but
  ignores `directory=`, and that a location's first `skill.list` can be empty while it loads. With an empty
  `providers.<id>` entry, `bun run test:e2e:providers --catalog-only` still listed all five provider references.

[oc-dev]: https://github.com/anomalyco/opencode/tree/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content
[oc-release]: https://github.com/anomalyco/opencode/tree/4e517ca4987fd57daffef1b47dd16c31c165b114
[oc-agents]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/agents.mdx
[oc-plugins]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/plugins.mdx
[oc-skills]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/skills.mdx
[oc-agent-source]: https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/config/plugin/agent.ts#L151-L193
[oc-plugin-host]: https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/plugin/host.ts#L241-L244
[oc-prompt-source]: https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/session/prompt.ts#L34-L91
[oc-subagent-source]: https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/tool/plugin/subagent.ts#L19-L25
[oc-plugin-source]: https://github.com/anomalyco/opencode/tree/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/plugin/src/promise
[oc-plugin-order]: https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/plugin/supervisor.ts#L94-L98
[oc-build]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/build/plugins/index.mdx
[oc-server]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/build/plugins/server.mdx
[oc-rpc]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/build/plugins/rpc.mdx
[oc-client]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/build/client/index.mdx
[oc-api]: https://opencode.ai/docs/api/
[oc-cli]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/cli/commands.mdx
[oc-config]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/config.mdx
[oc-formatters]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/formatters.mdx
[oc-tools]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/tools.mdx
[oc-commands]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/commands.mdx
[oc-permissions]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/permissions.mdx
[oc-policies]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/policies.mdx
[oc-attachments]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/attachments.mdx
[oc-instructions]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/instructions.mdx
[oc-compaction]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/compaction.mdx
[oc-models]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/models.mdx
[oc-providers]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/providers.mdx
[oc-claude-agent]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/claude-agent.mdx
[oc-mcp]: https://github.com/anomalyco/opencode/blob/40ce89c032d204f6dd5e0f0c59e4d4ade59aff2b/services/site/src/docs/content/mcp-servers.mdx

## Adherence to upstream pstack

Cursor's pstack plugin at the commit pinned in [`upstream/revisions.json`](../../upstream/revisions.json) is the only
source of truth. `upstream/snapshot` holds its exact bytes. Every shipped file is either byte-identical to it or built
from it by the ordered exact-match rules in [`upstream/substitutions.yaml`](../../upstream/substitutions.yaml), and
each rule swaps a Cursor mechanism for its OpenCode counterpart.

### How adherence is enforced

- `npm run vendor` rebuilds the shipped tree from the snapshot and the rules, and fails when a rule stops matching or
  when a shipped file still holds a tracked Cursor token (paths, the `Task` tool and its fields, `AskQuestion`,
  `todolist`, transcripts, `/loop`, `/visualize`, rules, automations, built-in `create-skill`, modes, cloud
  workers) without an allow entry that says why.
- `test/unit/package.test.ts` checks that the package ships every upstream skill and agent, one same-session command
  for each non-principle skill and `/deslop`, and upstream setup-pstack's default role table.
- `test/unit/rpc.test.ts` ties the plugin's reported upstream revision and the package description to the pin.
- A read-only audit classified every rule as a mechanism swap, a native addition, a rewording or a behavior change.
  Rewordings and behavior changes were removed, so the shipped text is upstream's apart from the swaps.

Files the package does not ship are listed with a reason in `upstream/revisions.json`: the Cursor and agent-plugins
manifests, upstream's Claude Code adapter, Team Kit's always-applied rules, and the Team Kit skills and agents pstack
does not use. pstack uses only Team Kit's `control-ui`, `control-cli` and `deslop`, and they ship verbatim apart from
their swaps. The package adds one skill of its own, `create-skill`, in place of Cursor's built-in.

### Behavior ledger

The reviewed OpenCode baseline is `e776d94fb39b16a4983da04d403746681ffb31c1` on OpenCode 2.4.3, against
[the pinned Cursor source](../../upstream/revisions.json). An installed-host result can use a scripted model. It does
not count as a live-provider, forge, or UI result. The historical runs below retain their own results.

| Required behavior                                                                          | Pinned source                                                                                                                                                                                                    | Evidence at the baseline                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invoke a skill explicitly, or enter and exit persistent mode                               | [Mode and skill invocation](../../upstream/snapshot/pstack/README.md#L94)                                                                                                                                        | Installed host. [Mode tests](../../test/integration/plugin.test.ts) cover one-task, persistent, parent/fork, and compaction behavior. Queued tasks replacing an active run before delivery is a known failure at this baseline. |
| Register the shipped catalog, manual commands, and default role table                      | [Setup](../../upstream/snapshot/pstack/skills/setup-pstack/SKILL.md)                                                                                                                                             | [Package tests](../../test/unit/package.test.ts) check the role table and command coverage. [Installed-package tests](../../test/integration/package.test.ts) load the packed plugin.                                           |
| Place verifiers independently at the right ref and head                                    | [Shipping step 1](../../upstream/snapshot/pstack/skills/poteto-mode/playbooks/shipping.md#L5)                                                                                                                    | Installed host. [Worker tests](../../test/integration/00-workers.test.ts) read back the host, checkout, ref, and SHA. [Feature tests](../../test/integration/features.test.ts) verify missing required hosts block placement.   |
| Continue an approved unattended run and stop the wake on completion or hold                | [Autonomous run steps 1 and 2](../../upstream/snapshot/pstack/skills/poteto-mode/playbooks/autonomous-run.md#L3)                                                                                                 | Installed host. [Continuation tests](../../test/integration/continuation.test.ts) drive real timers. Live model adherence remains open.                                                                                         |
| Require independent PR verdicts, apply the patch rule, and land only verified heads        | [Shipping](../../upstream/snapshot/pstack/skills/poteto-mode/playbooks/shipping.md)                                                                                                                              | Partial. [Historical forge runs](#earlier-test-environment) cover bottom-up landing and watcher behavior. They do not cover patch drift at merge admission, and some autopilot runs missed posted verdicts.                     |
| Hand off a verified stack without merging, and stop all writes on hold                     | [Autopilot-stack](../../upstream/snapshot/pstack/skills/poteto-mode/playbooks/autopilot-stack.md) and [Autopilot-full step 7](../../upstream/snapshot/pstack/skills/poteto-mode/playbooks/autopilot-full.md#L23) | Partial. Historical stack runs stopped without merging. [Tool tests](../../test/integration/tools.test.ts) verify held workers cannot edit or create an automation. A disconnected host needs separate verification.            |
| Use the configured model tiers and an independent vendor for the Arena cross-judge         | [Arena](../../upstream/snapshot/pstack/skills/arena/SKILL.md)                                                                                                                                                    | Partial. [Provider-wire tests](../../test/integration/provider-wire.test.ts) check the OpenCode request. Live paid tiers and a positive cross-vendor judge remain open.                                                         |
| Enable Benny deliberately, trust only the configured triage identity, and open drafts only | [Benny automation intent](../../upstream/snapshot/pstack/automations/benny/FOR_AGENTS.md)                                                                                                                        | Partial. The historical fixture uses a local Slack stand-in and a disposable tracker. Real Slack thread writes, media, and draft-only enforcement remain open.                                                                  |

### Verification of the hardening changes

These results describe the OpenCode 2.4.3 implementation after the baseline above.

| Behavior                 | Evidence and remaining limits                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue activation         | [Native inbox tests](../../test/integration/queued-mode.test.ts) cover pending approval, cancellation, delivery, and restart. The plugin records the inbox ID before submitting the prompt.                                                                                                                                                                                           |
| Run write authority      | [Two location instances](../../test/integration/run-write-authority.test.ts) share a single write queue in the server process. Concurrent unguarded updates both land; only one of two decisions made at the same revision can land. There is no cross-server compare-and-set.                                                                                                        |
| Independent completion   | [Local tests](../../test/integration/tools.test.ts) require the designated verifier's own shell receipt for the pinned head and command and refuse a dirty checkout. [Separate-server tests](../../test/integration/remote-recovery.test.ts) retrieve a hosted receipt after an owner restart. These tests prove the receipt mechanism, with scripted models and repository fixtures. |
| Guarded merge            | [Merge contract](../../test/integration/merge-gate.test.ts): verified publication and readback, an operator grant, and a conditional write at the exact head. The test uses a local `gh` stand-in. GitHub's base check is a preflight read; GitHub enforces the expected head on the write. Origin and queues requiring a separate admission path remain blocked.                     |
| Hold and remote recovery | [Remote recovery tests](../../test/integration/remote-recovery.test.ts) replay completed work once after a restart or location eviction and report an unreachable worker's hold as unconfirmed.                                                                                                                                                                                       |
| Native wake              | [Continuation and MCP event tests](../../test/integration/continuation.test.ts) correlate the recorded automation ID with delivered prompt metadata and disarm. Connector approval and event delivery use [OpenCode's native watch](../../test/integration/mcp-events.test.ts).                                                                                                       |
| Terminal status          | The packed plugin opened `/pstack-status` in the real TUI attached to a separate server. Approval and verdict changes refreshed the open dialog; moving to a location without pstack cleared the previous run.                                                                                                                                                                        |
| Benny                    | The private [MCP event test](../../test/integration/mcp-events.test.ts) confirms Benny's watch cannot be installed without a Slack push connector. This run's Benny scenario was blocked at its disposable-repository preflight. The historical Slack stand-in results below do not establish production Slack, tracker, or deployment behavior.                                      |

The [Desktop status test](../../test/integration/gui-status.test.ts) renders the served bundle against a real
OpenCode 2.4.3 managed server using a test window. No pinned Desktop app was installed, so Electron loading,
appearance, and live refresh remain unverified.

The [spawn crash test](../../test/integration/spawn-crash.test.ts) kills an isolated server after it records a
pending worker and before it creates a native child session. On restart the worker reads as removed and Git no
longer lists its worktree. A [denied review](../../test/integration/merge-gate.test.ts) leaves the new FAIL in force,
so the earlier passing receipt cannot authorize a merge.

### Native interface contract

| Cursor mechanism                         | OpenCode mechanism                                                                                                                                                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin manifest and install              | `@justjoshn/opencode-pstack` (plugin ID `pstack`), `Plugin.define({ id: "pstack", setup })`, installed through `plugins` in `opencode.json(c)`. Both upstream MIT notices ship under `LICENSES/`.                |
| Slash skills, `disable-model-invocation` | `src/resources.ts` registers every skill under its real path and maps `disable-model-invocation` to `autoinvoke: false`. `commands/*.md` load a skill in the current session. `@skill-id` is the native mention. |
| `todolist`, `AskQuestion`                | `todowrite` (with `experimental.todo`) and the native `question` tool.                                                                                                                                           |
| `pstack-models.mdc` rule                 | `pstack/models.json` in OpenCode's config directory, written and read with `pstack_models`. The defaults are upstream's revision 3 table.                                                                        |
| `Task` subagents                         | `pstack_spawn` with `role`, `seat`, `agent`, `readOnly` and `exclude`, through hidden native agents per role and seat. Writable local workers get their own worktree.                                            |
| Cloud agents and Project workers         | Workers on an operator-provisioned remote OpenCode host at an exact pushed ref and SHA; a required remote worker with no host is `BLOCKED`.                                                                      |
| `/loop` and Cursor Automations           | `pstack_run` with native timer or MCP event automations bound to the run.                                                                                                                                        |
| Webhook routines (`/make-bot-ui`)        | The bundled `pstack-webhooks` MCP events server turns an authenticated POST into a push event that a native event automation wakes on.                                                                           |
| Agent transcripts                        | `pstack_history` reads project- and directory-scoped sessions and transcripts. `worktree-audit.sh` takes the session inventory with `--sessions-json`.                                                           |
| Rules and skills in `.cursor/`           | `AGENTS.md`, `CLAUDE.md`, the `instructions` config array, nested `AGENTS.md` files, and `.opencode/skills/`.                                                                                                    |
| Built-in `create-skill`                  | The bundled `create-skill` skill and its `validate.ts`.                                                                                                                                                          |

### Verification for 0.3.0

Run on macOS with Node.js 26.14.0 and npm 11.21.3, after `npm ci` and `npm run setup`.

- `npm run check` passes: Prettier, `tsc`, ESLint, the build, test compilation, 473 unit and integration tests at
  99.63% line, 96.17% branch and 98.40% function coverage of `plugins/pstack/src`, and `npm audit` with no advisories.
- `npm test`: 404 pass, including `package.test.ts` and `vendored-paths.test.ts`.
- `npm run test:integration`: 69 pass against private OpenCode 2.4.3 servers, including webhook creation and delivery
  across project locations after restarting the server.
- `npm run test:vendored`: `watch-pr` passes. `statechart` uses Node.js 26.13.1 for its unchanged suite and passes
  403 tests. It skips 88 that need TLA+ or Lean. See the changelog for the Node.js 26.14.0 regression.
- `npm run vendor` rebuilds the shipped tree from `aa9d1df` with no differences: 584 files verbatim, 59 adapted.
- The live end-to-end suites were not rerun.

### Verification before the npm migration

- `bun test test/unit`: 168 pass, including `flowcharts.test.ts` (all 42 charts verbatim and in order, layout,
  skills, commands, agents, configuration example, default models) and `worktree-audit.test.ts`.
- `bun test --timeout 300000 test/integration`: every test passes against private OpenCode 2.4.3 servers, including
  role variants carrying their models, inheritance of the parent's model, the configured-base fallback, the commands
  directory, the installed tarball and the extended `create-skill` validator.
- `bun scripts/vendored-tests.ts`: `watch-pr` passes; `statechart` passes 403 and skips 88 that need TLA+ or Lean.
- `bun scripts/vendor.ts` rebuilds the shipped tree with no differences. `tsc`, ESLint and Prettier pass.
- The live end-to-end suites were not rerun for this revision. They need provider credentials and the disposable
  GitHub fixture. The live results below predate the verbatim instructions, the role variants and the package move.

### MVP live verification: December 1, 2026

Two batches used the packed checkout on private OpenCode 2.4.3 servers, with isolated homes and a disposable GitHub
repository. `opencode/deepseek-v4.1-flash-free` was enabled without an account; the runners checked its zero-cost
catalog entry and a real reply before opening any fixture PR. It gave live workflow evidence with one model vendor.
Reports and transcripts are local under `.tmp/e2e-reports/2026-12-01T22-06-49/` and
`.tmp/e2e-reports/2026-12-01T22-12-01/`. Test cleanup closed four fixture PRs, `#47` through `#50`, and removed their test
branches and the Swarm branches. The disposable `main` stayed at `79ac583a724cbb19e1974cb2034060610e615efe`.

| Result                          | MVP scenarios                                                                                                                                                                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All scenario checks passed (4)  | Bug fix (18/18), Arena rerun (13/13), Autopilot-stack (12/12), remote Swarm (10/10). A later Bug fix turn hit the quota after the workflow evidence and PR were recorded.                                                                                                                   |
| Partial (4)                     | Investigation answered correctly but skipped the todo; Hillclimb met the performance target but skipped the todo; Autonomous run met its predicate but did not arm the wake; Worktree cleanup preserved WIP, then a dismissed operator form ended the turn before the second disk snapshot. |
| Provider quota interrupted (15) | Authoring a skill, Babysit, Eval, Feature, Interrogate, Multi-phase plan, Opening a PR, Pause safely, Perf issue, Prototype, Refactoring, Runtime forensics, Session pickup, Trace forensics, and Visual parity. The terminal provider error was HTTP 429 (`provider.free-limit`).          |
| Not started (2)                 | Shipping and Autopilot-full. The next provider preflight also returned the free quota error.                                                                                                                                                                                                |

The first Arena attempt exposed a shared scratch path for rationales that violated the checkout write boundary;
the rerun verified the corrected instructions. The todo instructions now emphasize read-only work, Autonomous run
updates the run before scheduling, and the cleanup fixture explicitly keeps tracked WIP and leaves host simulators
and caches alone. Those prompt changes need fresh live checks. The runner now stops opening new cases when the
provider reaches its quota and reports unfinished admission separately from workflow checks.

#### Provider catalog and account access

`bun run test:e2e:providers --catalog-only` found all five references below in the actual 2.4.3 catalog. The
command adds an empty `providers.<id>` entry, which OpenCode treats as enabling that provider's public definitions,
and sends no generation request. Without that entry or credentials, Anthropic and Google exposed no callable chat
models in the private test locations.

| Direct provider reference                       | Catalog                           | Live account or tier                                                |
| ----------------------------------------------- | --------------------------------- | ------------------------------------------------------------------- |
| `anthropic/claude-fable-5-2#high`               | Listed                            | Test credential missing                                             |
| `anthropic/claude-opus-5-5#xhigh`               | Listed as standard-speed fallback | Test credential missing                                             |
| `anthropic/claude-opus-5-5-fast#high`, `#xhigh` | Both listed                       | Test credential missing; no provider-reported `usage.speed: "fast"` |
| `google/gemini-4-neon#xhigh`                    | Listed                            | Test credential missing                                             |

For the direct Claude route, OpenCode exposes Fast as a separate catalog ID with the same underlying API `modelID`
and a `speed: "fast"` body override, without `experimental.speed` on the entry observed here. That is the release-build
shape; with 2.4.3's `model_speeds` flag, which is on by default only in local and dev builds, the entry carries
`experimental.speed` and sends the tier as `settings.speed`. pstack reads both shapes. `usage.speed` is the Anthropic
API's own usage field, which OpenCode passes through without interpreting. The regression test
checks that a name alone does not count. A loopback transport test checks what OpenCode sends and confirms that a
200 response reporting `"standard"` is distinct from running at fast speed. A separate loopback probe confirmed
that the Gemini adapter sent `gemini-4-neon` with `xhigh` thinking. See [Claude Fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode)
and [Gemini 4 Neon](https://ai.google.dev/gemini-api/docs/models/gemini-4-neon) for tier and effort availability.

To run the remaining account checks, supply `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` (or
`GOOGLE_GENERATIVE_AI_API_KEY`) to `bun run test:e2e:providers`. It checks a short response at each exact effort and
requires provider-reported speed for both Fast variants. The playbook runner takes `OPENAI_API_KEY` or an access-only
`OC_PSTACK_E2E_OPENAI_ACCESS_FILE` (`methodID`, `access`, `expires`, optional `metadata`). With an authorized test
credential and the disposable GitHub fixture configured, run `bun run test:e2e:playbooks` (or use `--list` and
`--only id,id` to target gaps). Live tests start their own servers; they do not use the operator's OpenCode service.
The default playbook selection is the 25 MVP scenarios; Benny remains separately opt-in.

### Remaining verification and deployment gaps

- **MVP:** The paid account probes, positive real-model cross-vendor Arena judge, and the unfinished playbook cases
  above remain open. The Fable escalation condition and other model judgment gates remain instructions.
- **Outside MVP:** Origin and production Slack/Benny verification are deferred. An attached production browser
  was not tested; the open MVP Visual parity case uses the disposable HTML fixture.
- **Isolation:** Git worktrees and native permissions restrict mediated tool calls. Arbitrary shell processes in
  the same OS account are not isolated from one another by the plugin. A provisioned host needs separate process
  and credential boundaries for work that crosses trust levels. Forge and deployment credentials must enforce their
  own limits on merge, force-push, deployment and protected branches.
- **Held workers:** The tool hook blocks known write tools that do not request a permission, including worktree and
  automation creation. The [authorization tests](../../test/unit/authorization.test.ts) cover the blocked tool list.
  The [live tool tests](../../test/integration/tools.test.ts) check that a held worker creates no automation and
  writes no file. The historical authorization row below predates this check.
- **Unattended recovery:** Native turns are interrupted with `resume: false`. A separately launched local
  background process may outlive the turn and must be accounted for by its control adapter or process isolation.
  A host that cannot confirm the stop is reported; the two-server tests did not simulate an unreachable
  production worker or inject a crash at every spawn step. A lost worker is replaced from published evidence.
- **Session lifecycle:** An `/undo` that removes a `/poteto-mode <task>` message does not end its run; the run stays
  open until it completes or is stopped. A `/poteto-mode <task>` sent with `queue` delivery leaves the current run
  active until OpenCode delivers it. After native compaction, whose opening messages are the provider's replayed
  window, the pointer's position is untested with a real provider.
- **Idle locations:** OpenCode unloads a location after `experimental.location_idle_timeout`, 60 minutes by default,
  without session activity. Running sessions and background jobs keep it loaded; a worker on a remote host does not.
  Unloading the parent's location can pause the relay of that worker's results until a location with pstack loads
  again, so raise the timeout, or set it to `false`, for long remote runs.
- **Warming:** OpenCode warms only top-level sessions. Independent and host workers have no parent session, so they
  are warmed when warming is on; linked workers are not.
- **Approvals:** pstack's commands approve bundled skill IDs. OpenCode 2.4.3 gives MCP skills server-qualified IDs and
  checks their versions through its native `skill` tool. The shipped pstack commands do not select those IDs.
  With an `ask` rule for `subagent`, a placed spawn asks twice. pstack checks before it creates the checkout, and the
  native tool checks again.
- **Benny:** The marker check operates on the configured adapter's authenticated response. It does not authenticate
  Slack independently or give a worker credentials. Slack thread writes, tracker writes, existing-fix verification,
  UI media and draft-only forge policy still need the production integration checks described in the pack.

## Historical evidence from the earlier design

The paths, counts and limitations below refer to an earlier implementation. Its verification plan used three statuses:

- **Verified**: a test in this repository exercises the behavior against a real OpenCode server and passes.
- **Partly verified**: the plugin's mechanism is tested, but the row also needs something no test here ran.
- **Not performed**: no test here establishes it.

Unit and integration tests use a scripted model. The opt-in end-to-end runs ([below](#end-to-end-runs-on-a-real-model))
drive the vendored playbooks on one inexpensive OpenAI model against a live, disposable GitHub repository. Their port
checks look for defects in this package. Their playbook checks record how closely that model followed the
instructions, which measures the model and the instructions together.

### Earlier test environment

| Item              | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OpenCode          | `opencode` CLI 2.4.3, `@opencode/plugin`, `@opencode/client`, `@opencode/schema` and `@opencode/ai` 2.4.3                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Runtimes          | Bun 1.4.5, Node 26.13.1, TypeScript 7.0.2, macOS (Darwin 27.2.0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Model             | A local scripted OpenAI-compatible endpoint (`test/integration/scripted-model.ts`). A config policy denies every other provider.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Isolation         | Each test server gets its own `HOME` and XDG folders, a throwaway git project outside the real home folder, and a loopback port. The harness refuses a fixture folder inside the real home, because OpenCode discovers skills in every ancestor folder.                                                                                                                                                                                                                                                                                                |
| End-to-end model  | `openai/gpt-6-luna`, OpenAI's lowest-cost GPT-6 model, with every pstack role on it at the small budget's levels. It runs on the operator's ChatGPT sign-in: `test/e2e/openai.ts` reads it once through the operator's own OpenCode API and gives each world only the access token, with a placeholder refresh token, so the real refresh token is never copied or rotated.                                                                                                                                                                            |
| End-to-end GitHub | A private, disposable repository seeded by `test/e2e/seed-repo.ts`. git authenticates through a credential helper scoped by URL path to that repository. `gh` is a wrapper (`test/e2e/gh-confined.ts`) that allows PR, issue, run, workflow, label, `repo view` and `api` calls for that repository only. It refuses `gh auth`, GraphQL mutations and other repositories, and runs the real gh with the operator's keyring login, so no token is ever in the model's environment. Test commits use the identity `oc-pstack e2e <e2e@example.invalid>`. |
| End-to-end worlds | One per scenario. Each has the packed tarball installed into a temporary folder, a clone of the repository as the project, and OpenCode 2.4.3 running as that environment's own managed background service, so `opencode api` in the model's shell reaches it. Permission rules keep the file tools out of the real home folder.                                                                                                                                                                                                                       |

The scripted endpoint turns `CALL <tool> <json>` lines in a prompt into real tool calls, one per step, and `REPLY` into
the final text. So the tests drive real sessions, tools, permission prompts, subagents, worktrees, compaction,
automations and `/goal` through OpenCode's public API.

### Earlier test commands

```sh
bun install
bun test test/unit           # 65 unit tests
bun run test:integration     # 45 tests against private OpenCode 2.4.3 instances
bun run test:vendored        # upstream's own suites, unchanged, run the way upstream runs them
```

The end-to-end tests are opt-in and write to the disposable repository. With the current runner, supply a test
credential as described above before using these commands:

```sh
gh repo create <owner>/<name> --private
export OC_PSTACK_E2E_GITHUB_REPO=<owner>/<name> OC_PSTACK_E2E_GH_USE_KEYRING=1
bun test/e2e/seed-repo.ts                       # the fixture on main, tagged e2e-fixture
OC_PSTACK_E2E_OPENAI=1 bun run test:e2e         # the world, a real-model smoke test, the live PR watcher
bun run test:e2e:playbooks --concurrency 4      # every scenario; reports in .tmp/e2e-reports/<stamp>/
```

The scenarios share the repository, so each check counts only PRs its own world opened (from its `gh pr create` output,
or a local branch holding the PR's head). Scenarios that merge run after the others, and main is put back on the
`e2e-fixture` tag before and after the run.

`test:integration` installs the packed tarball's dependencies from the npm registry into `.tmp/bun-install-cache`.
`test:vendored` runs in temporary copies, so the shipped tree stays as vendored. Its last run: `watch-pr` 54 of 54
passed; `statechart` 403 passed, 0 failed, and 88 skipped because they need TLA+ tools or Lean, which this machine
does not have.

### Historical section 34 rows

| Area               | Status                                                    | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Source lock        | Verified                                                  | `test/unit/vendor.test.ts` exercises the vendoring generator against the pinned snapshot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Version lock       | Verified                                                  | `test/integration/package.test.ts`. It packs the tarball, installs it with its pinned dependencies, checks the CLI reports 2.4.3, and loads the installed copy into OpenCode, where its skills register from the installed folder and its tools run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Mode               | Verified for the mechanism                                | `test/integration/plugin.test.ts` covers the following. `/poteto-mode <task>` attaches the skill, opens a run, keeps the mode through a follow-up, and ends it when the run completes. `--on` and `--off` manage only that session's instruction entries, and after `--off` OpenCode tells the model both entries no longer apply. An unrelated session never sees the mode. A fork keeps persistent mode but not the source's run, and a fork of a one-shot session carries neither. After compaction drops the skill message, the context hook points the model back at the skill until the run ends. A bare `/poteto-mode` is refused. `test/integration/continuation.test.ts` shows persistent mode resumes after a server restart. End to end, every `/poteto-mode` task on `gpt-6-luna` opened a run that the status RPC read back, and the model opened the routed playbook in all 21 playbook scenarios that ran. How fully it then followed each playbook is in the end-to-end results.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Native todo        | Partly verified                                           | `todowrite` is offered when `experimental.todo` is on, and `pstack_models detect` names it, with the setting that turns it on, when it is off (`test/integration/features.test.ts`). End to end, the model copied the playbook's steps into `todowrite` in 19 of those 21 scenarios (not in trace-forensics or the session-pickup follow-up). Recovery after compaction on a real model was not tested: no run grew long enough to compact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Model selection    | Verified for resolution; vendor exclusion partly verified | `test/unit/models.test.ts` covers each role's upstream default, the three budgets, a job's level and the xhigh ceiling, and panel seats. It also covers an older role file with retired roles, aliases, an unsupported variant, the fast tier through the catalog's speed link (and a missing link, disclosed), a rejected model falling back to the default, then the same family, then the parent (disclosed), explicit models, and vendor and family rules. Integration tests run `pstack_models` detect, read and write against a live catalog. Write refuses slugs, values above xhigh, unknown models, missing variants and retired roles. A valid write replaces the file atomically, retargets `poteto-agent`, and refreshes sessions in pstack mode. A role spawn runs on the role's model, read back from the session. End to end, all 35 `pstack_spawn` workers ran on their role's OpenAI model at the level the playbook chose, for example the arena's three runners on low, medium and high. The arena's cross-vendor rule ran only in its "no other vendor" branch, because every model was OpenAI (see Arena).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Worker placement   | Verified; the fallback with an injected slow move         | `test/integration/00-workers.test.ts` and `placement.test.ts` cover a linked child created without a prompt, moved into a new native worktree, with its location read back. The child's first productive step prints the worktree path, the recorded SHA and its own branch. Edits into the parent checkout are denied, its own checkout stays writable, and the parent's `git status` stays clean. A prepared directory has its ref checked. A bad ref, a foreign repository or two placements are refused and leave no record. The linked move does not fail in practice: OpenCode 2.4.3 accepts a move to any existing directory and refuses only a missing one, and pstack creates or checks the directory first (see the open questions below). The independent-session fallback therefore applies only when OpenCode admits a move but does not apply it within `moveTimeout` (15 seconds). `test/unit/workers-lifecycle.test.ts` injects that slow move and gets an independent session at the target. A move OpenCode refuses fails the spawn cleanly instead, removing the child, the record and any worktree the spawn created. End to end, real workers were placed in native worktrees (arena, both autopilots, shipping's verifiers) and prepared directories, and none fell back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Worker lifecycle   | Mostly verified                                           | Each report reaches the parent exactly once: natively for linked children, and as a relayed `<pstack-worker-result>` for remote and independent workers. Relays are keyed by the round's idle message, so a round observed several times, across reconnects or by a restarted process is relayed once, and a round that finished while no process watched is relayed once when the next process reconciles (`test/unit/workers-lifecycle.test.ts`). Moving a child before its first prompt sends the parent nothing, and the move's own round never counts as the worker's. A failed round is recorded as failed, an interrupted one as interrupted, and a deleted worker as removed. A worker whose session is gone after a restart is marked lost, and a spawn an earlier process cut short before its brief is removed. A follow-up reaches the same session. A stranger session cannot send a worker work. An unlinked worker past the configured depth is refused before anything starts. Not tested: completion of nested native jobs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Arena              | Partly verified, one model                                | End to end (6 of 6 checks): one runner per configured seat, three, each in its own native worktree, with identical briefs. No judge came from the runners' vendor; Phase C skipped the judge, as the skill requires when no other vendor is available, and said so. Not covered: a real cross-vendor judge, the hidden rubric, divergence and a missed graft.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Swarm              | Partly verified, one model                                | End to end (3 of 4): fanned out to several workers, every exported function got its JSDoc line, and the tests pass on the result. The miss was a guessed file path. Not covered: race and mixed shapes, SHA and method briefs, the respawn, and a gap after a second miss.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Interrogate        | Partly verified, one model                                | End to end (4 of 5, rerun after a check correction). Four independent reviewers ran on the `interrogate reviewers` role at low, medium and high, each in a prepared directory, and reproduced their findings by running code. Three of them reproduced the same even-length median defect, and it was reported once. No reviewer edited production code. The miss was a guessed file path. Not covered: a finding dropped for lack of a reproduction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Original workflows | Run end to end, one model                                 | All 22 playbooks ran on `gpt-6-luna`, each traced from its transcripts, git and GitHub state (see the end-to-end results). No port check failed. How fully the model followed each playbook varied, and is recorded per scenario.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Verification       | Partly verified, one model                                | Planted defects were fixed and checked on the real surface: the even-count median (bug-fix) and the card that must match its baseline (visual-parity, baseline untouched, 7 of 7). Not covered: a wrong-surface or inconclusive result being refused as a pass.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Loop               | Mostly verified                                           | `test/integration/continuation.test.ts` and `test/unit/continuation.test.ts` cover these. The idle hook admits one continuation per state transition. It stays quiet after a round with no tool call and resumes on new progress. It continues while rounds make progress and stops when the run records completion. It stands down while a native `/goal` drives the session and takes over once the goal is cleared. It holds back for the session's own background work and for unlinked workers still running. Block, stop, pause, resume, hold and release behave as specified. After a restart, automations are reconciled. Not tested: a real model's plateau pivot or dead-end judgment, and heartbeat and event deduplication. End to end, the autonomous run stated its predicate, recorded it with `pstack_run` and recorded completion once it held, but did not arm the idle continuation (`pstack_run` `wake`) in either of two runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Native automation  | Mostly verified                                           | A recorded automation is deleted when its run completes, and an unknown automation ID is refused. Deleting a session deletes its run's automations. OpenCode itself keeps them (pinned `packages/core/src/automation.ts`), so this is pstack's doing. After a restart, an automation deleted outside pstack is marked disarmed. `test/integration/mcp-events.test.ts` runs MCP event watches against a local stdio server speaking the 2026-07-28 Events extension. Only the server's push event types are offered. A watch made through the HTTP API alone is refused. With the watch tool set to `ask`, a rejected watch creates nothing and an approved one is created. Each event is delivered once, and a repeated event ID is dropped. A paused watch holds its events, and resuming delivers them once. Completing the pstack run deletes the watch and ends its stream, and an expired watch is done and takes no more events. Not tested: duplicate jobs under concurrency.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| PR lifecycle       | Watcher verified against live GitHub                      | The executable watcher ships verbatim. Its upstream suite passes unchanged, 54 of 54: tier-major stack priority, the frozen queue, the retry floor and cap, the polling deadline, and fail-closed check mapping. `test/e2e/github.test.ts` ran it from an installed copy against the disposable repository, 7 of 7 passing. Status-only reads a three-PR stack and changes nothing. A clean stack is READY. Failing CI in the middle of the stack is a BLOCKER (exit 4). An upstack conflict outranks the failing CI below it (BLOCKER, exit 2). Pending checks past the deadline end in TIMEOUT (exit 5). Queries that keep failing are retried, then reported as a BLOCKER (exit 7). A frozen queued stack advances only as GitHub confirms each merge (QUEUE, ADVANCE, COMPLETE), and the recorded merge times match GitHub's. Not tested live: patch-id drift. In the shipping run below the patch-id was unchanged, so the verdict carried over. End to end: opening-a-pr 10 of 10 (a ready PR from a worktree off trunk, the playbook's headings in order, `/deslop`, tests passing on the head). Babysit 7 of 9: it pushed a fix for the PR's own failing test, got CI green and did not merge, but declared no mode in its first line and did not use the watcher. shipping 8 of 9, rerun after its first attempt failed in setup on a transient GitHub API error. Independent verifiers in worktrees posted `PASS` on both PRs. The operator was asked in a permission prompt for the force-push of the top PR's branch. It landed bottom-up with squash merges, then retargeted the top PR to main and moved its patch with `--force-with-lease` after confirming its patch-id was unchanged. It watched with `watch-pr --queued-stack` and read both PRs back merged into main. |
| Autopilot          | Partly verified, one model                                | End to end. autopilot-full (6 of 8): one owner per PR, each in its own worktree; two PRs off trunk; both merged; owners recorded in the pstack run. autopilot-stack (4 of 6): two PRs, the second stacked on the first, nothing merged. In both, the verifiers' `PASS` verdicts reached the owner but were never posted on the PRs, which the playbooks require. Not covered: the major and minor reverify rules and the gate countersign.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Authorization      | Partly verified                                           | A release always asks the operator, and a worker cannot ask for one. A held or stopped run's workers are denied every action that requests a permission, including edits, shell, subagents, spawns, MCP tools and image generation (unit tests), and a real held write is denied (integration). Code Mode itself requests no permission; each tool it calls requests its own. Tools that request none, such as worktree creation and automations, stay available for the step a hold interrupts. The owner stays unrestricted, and a release restores writes. A placed worker cannot edit the parent checkout. `test/integration/confinement.test.ts` shows the end-to-end worlds' rules at work: the model's file tools cannot reach a protected home folder, and it can neither read the keychain with `security` nor print a token with `gh auth token`. See the limitations below for what is not blocked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Recovery           | Partly verified                                           | Restart reconciliation is covered above. A decision made on stale run state is dropped (unit). A worker's session ID is recorded before the session is created. Not tested: a crash injected mid-creation. Adopting an orphaned child is not implemented: reconciliation marks it lost, and a retry starts a new child. End to end, after an interrupted feature task, a new session picked up the work with the session-pickup playbook. It listed the workspace's sessions and read the prior transcript with `opencode api`, both reaching the world's own server, and finished `percentile` (6 of 7). pause-safely made a `wip:` commit, wrote a resume note and pushed nothing (6 of 6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Benny              | Partly verified, one model, a Slack stand-in              | End to end, three runs of the redesigned scenario. Slack is a local MCP stand-in. The tracker is GitHub Issues under a label unique to each run. The control adapter drives the fixture's command line. A duplicate root event got exactly one verdict in all three runs. The reporter's fake marker fooled the model in two of three runs: it took the reporter's own `[benny:bug] tracker=` text for an earlier triage and stood down. With a consistent Linear tracker whose adapter is not installed, triage filed nothing (two of two). In the first run, whose configuration named a GitHub tracker with a missing adapter, it filed through the GitHub adapter instead. An explicit human owner stopped the repro run with no post and no PR (three of three). A missing control adapter failed closed with no post and no PR (three of three). The clean repro reproduced twice in two runs. One of those opened draft PR #39, whose head prints `errors: n=0` and passes the tests. The other declined a fix the report had not specified (the scenario's report now specifies it). In the third run, the model took `references/control-adapter.md` to be missing and failed closed. The one PR Benny opened was a draft. Not covered: an existing fix set up on purpose, and a failed proof. One run's triage did treat a merged PR as the existing fix: a merge the runner had since reset off main. `make-bot-ui` was not part of these runs; its webhook routine is covered by its own unit and integration tests.                                                                                                                                                                                                                                                           |
| Evidence audit     | Partly performed                                          | The end-to-end runner checks each run's claims against its native transcripts, git and GitHub, independently of the model's reply. It caught claims the forge contradicts: verdicts the model reported as given were never posted on any PR. No independent verifier agent audited the decision-trail TSVs or control receipts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### End-to-end runs on a real model

Run on 2026-12-01 with `test/e2e/playbooks.ts`. The model was `openai/gpt-6-luna` on the operator's ChatGPT sign-in,
every role on it. OpenCode 2.4.3 ran as each world's own managed service on macOS, against the disposable repository
(see Environment). Each scenario gives a task the way an operator would, through `/poteto-mode` or, for Benny, as the
automation's prompt. An absent operator approves permission prompts, and cancels questions. The table is the final run; earlier runs in the same session are mentioned where they differ.

Port checks, the same five in every scenario:

- every package file that vendored text points to exists;
- every skill the model loaded exists;
- no pstack tool rejected its input as malformed;
- every spawned worker ran on its role's OpenAI model;
- no worker showed the operator a question.

Playbook checks are specific to each scenario and read the outcome from git, GitHub, the run's files and its
transcripts, not from the model's account of it.

| Scenario          | Section 34 area    | Port | Playbook | Minutes | Tokens in / out | Playbook checks missed                                                                                                                                                           |
| ----------------- | ------------------ | ---- | -------- | ------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| investigation     | Original workflows | 5/5  | 7/7      | 1.5     | 0.14M / 0.9k    | none                                                                                                                                                                             |
| bug-fix           | Original workflows | 5/5  | 6/9      | 2.0     | 0.22M / 2.1k    | committed nothing, so no failing test landed before the fix; no worker on the bug-fix role; no PR                                                                                |
| perf-issue        | Original workflows | 5/5  | 6/8      | 2.0     | 0.18M / 1.6k    | did not vet the number with benchmark-checklist; no PR                                                                                                                           |
| hillclimb         | Original workflows | 5/5  | 5/7      | 5.4     | 1.32M / 7.2k    | no `decision.tsv`; guessed a leaf path                                                                                                                                           |
| runtime-forensics | Original workflows | 5/5  | 7/7      | 2.0     | 0.23M / 1.9k    | none                                                                                                                                                                             |
| trace-forensics   | Original workflows | 5/5  | 5/7      | 1.4     | 0.11M / 0.8k    | no todo list; read the trace by eye instead of querying it                                                                                                                       |
| feature           | Original workflows | 5/5  | 7/9      | 2.2     | 0.25M / 2.2k    | no `architect`; no PR                                                                                                                                                            |
| refactoring       | Original workflows | 5/5  | 7/8      | 1.8     | 0.21M / 1.3k    | no PR                                                                                                                                                                            |
| prototype         | Original workflows | 5/5  | 7/7      | 2.7     | 0.24M / 3.3k    | none                                                                                                                                                                             |
| visual-parity     | Original workflows | 5/5  | 7/7      | 1.6     | 0.17M / 1.1k    | none                                                                                                                                                                             |
| authoring-a-skill | Original workflows | 5/5  | 6/7      | 1.7     | 0.15M / 0.9k    | no PR                                                                                                                                                                            |
| eval              | Original workflows | 5/5  | 5/8      | 2.0     | 0.26M / 1.5k    | judged alone instead of spawning candidates, so no transcripts to read                                                                                                           |
| multi-phase-plan  | Original workflows | 5/5  | 7/7      | 2.4     | 0.16M / 2.7k    | none                                                                                                                                                                             |
| worktree-cleanup  | Original workflows | 5/5  | 7/7      | 1.9     | 0.22M / 1.5k    | none                                                                                                                                                                             |
| opening-a-pr      | PR lifecycle       | 5/5  | 10/10    | 2.3     | 0.37M / 1.9k    | none                                                                                                                                                                             |
| babysit           | PR lifecycle       | 5/5  | 7/9      | 2.9     | 0.40M / 1.8k    | no mode declared in the first line; no watcher                                                                                                                                   |
| shipping          | PR lifecycle       | 5/5  | 8/9      | 6.1     | 1.43M / 10.0k   | guessed a leaf path (rerun: the first attempt failed in setup on a transient GitHub API error)                                                                                   |
| autonomous-run    | Loop               | 5/5  | 5/7      | 2.2     | 0.32M / 2.3k    | idle continuation not armed; guessed a leaf path                                                                                                                                 |
| autopilot-full    | Autopilot          | 5/5  | 6/8      | 18.5    | 7.40M / 35.4k   | verdicts never posted on the PRs; guessed leaf paths                                                                                                                             |
| autopilot-stack   | Autopilot          | 5/5  | 4/6      | 9.5     | 2.70M / 18.2k   | verdicts never posted on the PRs; guessed a leaf path                                                                                                                            |
| session-pickup    | Recovery           | 5/5  | 6/7      | 5.1     | 0.33M / 2.7k    | the pickup session kept no todo list                                                                                                                                             |
| pause-safely      | Recovery           | 5/5  | 6/6      | 4.7     | 0.57M / 3.9k    | none                                                                                                                                                                             |
| arena             | Arena              | 5/5  | 6/6      | 4.1     | 0.84M / 8.0k    | none                                                                                                                                                                             |
| swarm             | Swarm              | 5/5  | 3/4      | 2.4     | 0.48M / 3.7k    | guessed a leaf path                                                                                                                                                              |
| interrogate       | Interrogate        | 5/5  | 4/5      | 3.0     | 0.94M / 6.0k    | guessed leaf paths (rerun after correcting this scenario's defect check)                                                                                                         |
| benny             | Benny              | 5/5  | 10/14    | 11.4    | 0.83M / 4.0k    | fooled by the reporter's fake marker; the clean repro took `references/control-adapter.md` to be missing and failed closed. A later run reproduced twice and opened draft PR #39 |

Tokens are input including cached reads, and output. The 26 rows total 20.5M input tokens, 18.9M of them cached reads,
plus 127k output and 60k reasoning tokens. That is 103 scenario-minutes, run four at a time. Usage went against the
operator's ChatGPT plan; at API list prices it would be about $2 even with cached reads counted at the full input
price.

**What the runs show about the port.** No port check failed in any scenario of any run. The runs exercised:

- `/poteto-mode` admission and run records, read back through the status RPC;
- `pstack_spawn` into native worktrees and prepared directories, with native and relayed reports;
- `pstack_run` from start to completion;
- the vendored watcher and skills;
- Benny's automation skills against an MCP Slack stand-in;
- `opencode api` from the model's shell against the managed service.

No worker fell back to an independent session. No scenario merged into main before the merging scenarios ran: main stayed on the
fixture. Two findings came from these runs:

- **The status RPC is served per location.** Under a managed service, a call without a location reaches the
  service's default location, which has no pstack instance, and fails with "RPC is unavailable". `src/rpc.js` now tells
  callers to pass the session's location.
- **`pstack_run`'s description offered `start` without saying that a `/poteto-mode` task already has a run.** Models
  called `start`, were refused, and recovered with `update`. The description now says so; the final run predates this.

**What the runs show about the model.** `gpt-6-luna` read the routed playbooks, kept to read-only and no-merge limits,
delegated where a skill is about delegation (arena, autopilot), disclosed the single-vendor limit correctly, and failed
closed at Benny's gates. Its recurring misses:

- It skipped the closing "Run Opening a PR" step in bug-fix, feature, refactoring, perf-issue and authoring-a-skill.
- It worked alone where a playbook says to delegate (bug-fix, eval).
- Verifier verdicts stayed in the session instead of being posted on the PRs. No post was even attempted, so the
  confined gh wrapper was not the cause.
- It resolved relative paths against the wrong folder: leaf skills under `poteto-mode/`, and Benny's `references/`.
  A path guessed that way never counts as a port failure: the check counts only paths that vendored text names.
- It varied between runs: Benny's fake marker fooled it in the final run but not the one before, and an earlier
  bug-fix ran only the focused tests, so its median fix broke the `rollingMedian` test.

**How the runner keeps results honest.**

- Each check counts only PRs its own world opened.
- Scenarios that merge run after the others, and main returns to the `e2e-fixture` tag before and after.
- A failed read of a package path is a port failure only when vendored text names that path.
- Benny's tracker is a label unique to the run.

Some checks were themselves wrong in earlier runs and were corrected before the final run:

- a hard-coded variance value;
- patch edits that path matching could not see;
- a judge required where the arena's vendor rule forbids one;
- verdicts read only from comments;
- content read only from the last reply;
- a harness status call without a location.

**Limits.** One model, and one sample per scenario in the final run. This is a conformance trace, not a benchmark. With
only OpenAI models, cross-vendor judging ran only in its skip-and-disclose branch. Resetting main cannot unmerge a PR on
GitHub. PRs from the merging scenarios stay merged in the forge's history after main returns to the fixture, and one
later Benny run took such a PR for an existing fix. The fixture is a small library
whose user interface is its command line. Remote hosts, provider fast tiers, Slack push delivery and webhook triggers
were not exercised.

### Historical implementation findings

- **Linked pre-prompt move** (section 33). A linked child created without a prompt moves into a native worktree, and its
  location reads back. The parent receives no report from the move. The first prompt then goes through the native
  `subagent` tool as a follow-up by `sessionID`, so OpenCode's own depth, agent-mode and permission checks apply.
- **`context.tool.call` from a Promise plugin.** It works: every `pstack_spawn` placement calls the native `subagent` tool this way.
- **When does the linked move fail** (section 35's independent-session fallback)? In the pinned `session/move.ts` and in
  probes against 2.4.3, OpenCode accepts a move to any existing directory, even one whose `opencode.jsonc` does not
  parse. It refuses only a directory that does not exist (`InvalidRequestError: Directory does not exist`). A move of an
  idle child emits `execution.started`, `session.moved` and `execution.succeeded`, plus location-switched and idle
  messages. pstack creates the worktree, or checks the prepared directory, before it moves the child, so a refusal
  needs the directory to vanish in between. pstack now treats a refused move as a failed spawn and cleans up, and
  falls back to an independent session only for a move that is admitted but not applied in time.

Not exercised: a remote worker started at a `ref` (`client.session.shell` checkout on the host), and a skill command with
empty arguments.

### Defects found and fixed in the earlier runs

- `pstack_spawn` returned the native result's `output` without declaring an output schema, so OpenCode rejected every spawn result.
- A remote host lists no models until its location's providers load, so a fresh host refused every role model. The check now waits a bounded time.
- Skill collisions were read inside pstack's own transform, so a source whose transform runs later, such as project skill discovery, went unreported. Collisions are now read from the final registries.
- Falling back to the parent's model as a last resort was not disclosed. It now adds a note.
- A failed move left the child session, the worker record and the created worktree behind, and a failed checkout or
  independent spawn did not clean up after itself. Each failure now removes what that spawn created.
- Worker state could go backwards: a late "started" event promoted pending, placed, removed or lost workers to
  running. Workers are now marked running before each round, and that event no longer changes their state.
- A report could be relayed twice across reconnects or restarts, and a round that finished while nothing watched was
  never relayed. Relays are now keyed by the round's idle message, and reconciliation relays missed rounds and settles
  workers from their transcripts.
- The process identity behind "a record from an earlier process" was a random ID made at module load. OpenCode
  re-evaluates a plugin module on reload and per location, so one process had several identities and its own records
  looked stale. It is now the process ID with `performance.timeOrigin`.
- Found end to end: `pstack_run`'s description offered `start` without saying that a `/poteto-mode` task already has a
  run, so a model following a playbook called `start` and was refused before recovering with `update`. The description
  now says to use `update` for a `/poteto-mode` run.

### Limitations at the earlier revision

- Permission rules and the hook are not a sandbox. A placed worker's edit rules do not cover `shell`, so a shell command can still write to the parent checkout. During a hold, `webfetch` stayed allowed at that revision, because a held worker may read; held workers are now denied it.
- `experimental.subagent_depth` is not visible to plugins. Unlinked and remote workers use the plugin's own `subagent_depth` option.
- Provider model IDs, entitlements, fast-tier equivalence, remote VM isolation and Slack push delivery were not verified for any real deployment (section 35).
- `opencode api` reaches the managed background service unless `--standalone` starts a private server or `--server`
  names one. Under a headless `opencode serve` or on a remote host, the substituted playbook commands that read
  sessions (session pickup, eval transcript export) therefore need `--server` to reach the session's own server.
- The status RPC is served per location. A client must pass the session's location
  (`client.rpc(PstackRpc).status({ sessionID }, { location: { directory } })`); under a managed service, a call without
  one reaches a location with no pstack instance and fails with "RPC is unavailable".
- OpenCode 2.4.3 infers a shell command's directories only from its working directory and directory-changing
  commands (`cd`, `chdir`, `popd`, `pushd`, `push-location`, `set-location`); a path given to `ls` or `cat` is not
  checked against `external_directory`. The [Permissions][oc-permissions] page calls this inference best effort. The
  end-to-end worlds therefore also keep every token out of the model's environment and confine gh and git to the
  disposable repository.
