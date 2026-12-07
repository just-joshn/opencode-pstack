# Public interfaces

The package targets OpenCode 2.4.3. Install it as a plugin to register the commands, agents, tools, and status views.

| Import                                        | Contract                                                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `@justjoshn/opencode-pstack`                  | Default OpenCode server plugin, with ID `pstack`. Load it through OpenCode's `plugins` configuration.              |
| `@justjoshn/opencode-pstack/rpc`              | `PstackRpc`, `release`, and `UPSTREAM_REVISION`. Importing this entry point does not initialize the server plugin. |
| `@justjoshn/opencode-pstack/tui`              | OpenCode terminal plugin for the read-only pstack status dialog.                                                   |
| `@justjoshn/opencode-pstack/gui-experimental` | Prebuilt CommonJS bundle for the read-only OpenCode Desktop side panel.                                            |

Files under `src/` are implementation modules. `release.version` is the npm version, `release.workerProtocol` is the worker RPC protocol version, and `UPSTREAM_REVISION` identifies the upstream snapshot.

## OpenCode tools

OpenCode exposes the tool input schemas and returns refusals through its normal tool error handling.

| Tool             | Behavior                                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pstack_models`  | Detects usable models, reads the local role config, or validates and writes a role config after edit approval.                                                                   |
| `pstack_run`     | Opens, updates, and inspects a run. The owner controls its lifecycle and wakes. A recorded worker can report its own progress. Release of a held run requires operator approval. |
| `pstack_spawn`   | Starts a child at the requested verified placement or continues a worker owned by the caller's run. It returns the placement and model that OpenCode used.                       |
| `pstack_history` | Lists sessions or worktrees in the permitted project or returns the permitted session transcript. It refuses requests outside the caller's project and recorded workers.         |

The [`/poteto-mode` playbook](../skills/poteto-mode/SKILL.md) defines the session command and the [setup skill](../skills/setup-pstack/SKILL.md) defines model roles and budgets.

To require independent verification, pass `verify: { head, check, patch?, remote? }` when starting or updating a run.
Use the full commit SHA for `head` and the exact shell command for `check`. The run owner spawns a fresh verifier
with `verifier: true` and `sha` set to that head. With `remote: true`, the spawn needs a provisioned `host` and `ref`,
and it will not fall back to a local worktree. Every hosted worker requires the same pstack version,
upstream revision, and worker protocol as the run owner. The current worker protocol is 2.

The verifier records a verdict with the finished native shell call ID in `evidence`. OpenCode must record the pinned
command at the assigned Git head, with clean tracked files before and after; a pass requires exit code zero.
Use `pstack_history` with `action: "context"` and the verifier session ID to find the shell record's `id`.
The owner reads hosted receipts from the verifier's server, which rechecks its checkout and transcript. Manual
verdicts stay visible but do not satisfy the gate. If the head, check, or merge target changes, update `verify`
and obtain a verdict for the new requirement. The command should exercise the actual
scenario; an exit code alone cannot establish that a test covered the user's predicate.

A hosted verifier that failed or was interrupted can be replaced when its host confirms it recorded no receipt.
An unreachable host, a stale receipt, or a recorded FAIL still blocks verification.

For GitHub merge readiness, pin `verify.target` with `forge`, `repository`, `pullRequest`, `baseRef`, and `baseHead`.
The designated verifier supplies `review` with public evidence in its verdict. The `pstack_review` permission covers
the verifier's `gh` submission, and pstack binds the posted review to that receipt and head. Use a reviewer account
distinct from the PR author. On a hosted verifier, configure that account on the verifier's server.
Pstack records the verdict before publication. A denied or failed review leaves the verdict in force for completion,
but that receipt cannot establish merge readiness.

Shipping (remote verification required) and Autopilot-full use `pstack_run` with `action: "merge-ready"` on GitHub.
It reads the pinned head, base, and published independent review, then reports those refs for operator handoff.
Readiness describes what GitHub returned during that check. Recheck both refs before landing. `action: "merge"` refuses
direct merges because GitHub cannot enforce the verified base SHA on the write. The plugin does not approve or enqueue
a merge. Origin has no equivalent readiness action; report the available verification evidence to the operator.

For provisioned workers, `hosts[].url` accepts an HTTP or HTTPS endpoint. The plugin skips entries with credentials, queries, or fragments in the URL and reports their position in the OpenCode log. Put credentials in `hosts[].headers`; worker records contain the endpoint but never those headers.

## Location-scoped RPC

Pass the OpenCode location for the session. Use an OpenCode client authenticated to the server that owns that location.

```ts
import { PstackRpc } from "@justjoshn/opencode-pstack/rpc";

const status = await client.rpc(PstackRpc).status({ sessionID }, { location });
```

| Method                                                 | Response                                                                                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity({})`                                         | The package version, upstream revision, worker protocol version, and path to the installed worker rules.                                          |
| `status({ sessionID })`                                | The session's mode and run, or `null` if absent. The envelope also contains worker, automation, verdict, and resource collision diagnostics.      |
| `workerTree({ sessionID, runID })`                     | The worker's descendants and the IDs of any unreachable remote workers. The session must be a hosted worker of the named run.                     |
| `controlWorker({ sessionID, runID, action, notice? })` | Attempts a `hold` or `resume` on the hosted worker and its descendants. The response lists failures. An empty list indicates success.             |
| `verifierReceipt({ sessionID, runID })`                | Reads a verifier's receipt from its host after checking the checkout and transcript. `null` means none was recorded. A stale receipt is an error. |

When the session belongs to a workspace, `location` includes its `workspaceID`. `status` also returns `queued` tasks
that OpenCode has not delivered and `verifierFailures` for hosted verifier receipts that it could not confirm.

The [RPC schema](../src/rpc-schema.json) defines the wire envelope. Nested diagnostic records can gain fields. Invalid inputs, a wrong location, or a hosted session outside the specified run are RPC errors. The OpenCode host owns authentication. Do not give RPC access to untrusted clients.

## Terminal status

Open `/pstack-status`, `/pstack`, or **Show pstack status** in the command palette. The read-only dialog uses the selected
session's location. It lists the run, queued tasks, workers, verdicts, automations, and local permission and form
requests. A `manual` verdict does not satisfy a pinned verification. Approval reads do not cover hosted workers.
Press Enter on a row for the full text or `ctrl+r` to refresh.

## Desktop status

List the package in global `opencode.json(c)`. From a session, open **Show pstack status** in the command palette
or the side panel's **+** menu. The panel reads the session's own server and location. It shows the same run, queue,
verifier diagnostics, and local requests as the terminal dialog.

`npm run build:gui` rebuilds the single-file bundle from `plugins/pstack/gui.ts`. The package includes the bundle
because the release packs with scripts disabled.

## Webhooks

The `pstack-webhooks` local MCP server registers the `webhook.received` push event. Its create, list, and delete tools manage named hooks. Create writes the URL and bearer key to the requested local config file without including the key in its tool result. Send a JSON object to the returned URL with `Authorization: Bearer <key>`. The listener is loopback-only. A delivered request returns `200`; a request with no waiting watch returns `503`.
