# Public interfaces

The package targets OpenCode 2.4.3. Install it as a plugin to register the commands, agents, and tools. The npm manifest exposes two entry points.

| Import                           | Contract                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `@justjoshn/opencode-pstack`     | Default OpenCode server plugin, with ID `pstack`. Load it through OpenCode's `plugins` configuration.              |
| `@justjoshn/opencode-pstack/rpc` | `PstackRpc`, `release`, and `UPSTREAM_REVISION`. Importing this entry point does not initialize the server plugin. |

Files under `src/` are implementation modules. `release.version` is the npm version, `release.workerProtocol` is the worker RPC protocol version, and `UPSTREAM_REVISION` identifies the upstream snapshot.

## OpenCode tools

OpenCode exposes the tool input schemas and returns refusals through its normal tool error handling.

| Tool             | Behavior                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pstack_models`  | Detects usable models, reads the local role config, or validates and writes a role config after edit approval.                                                                              |
| `pstack_run`     | Opens, updates, and inspects a run. The owner controls its lifecycle, wakes, and verdicts. A recorded worker can report its own progress. Release of a held run requires operator approval. |
| `pstack_spawn`   | Starts a child at the requested verified placement or continues a worker owned by the caller's run. It returns the placement and model that OpenCode used.                                  |
| `pstack_history` | Lists sessions or worktrees in the permitted project or returns the permitted session transcript. It refuses requests outside the caller's project and recorded workers.                    |

The [`/poteto-mode` playbook](../skills/poteto-mode/SKILL.md) defines the session command and the [setup skill](../skills/setup-pstack/SKILL.md) defines model roles and budgets.

For provisioned workers, `hosts[].url` accepts an HTTP or HTTPS endpoint. The plugin skips entries with credentials, queries, or fragments in the URL and reports their position in the OpenCode log. Put credentials in `hosts[].headers`; worker records contain the endpoint but never those headers.

## Location-scoped RPC

Pass the OpenCode location for the session. Use an OpenCode client authenticated to the server that owns that location.

```ts
import { PstackRpc } from "@justjoshn/opencode-pstack/rpc";

const status = await client
  .rpc(PstackRpc)
  .status({ sessionID }, { location: { directory } });
```

| Method                                                 | Response                                                                                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity({})`                                         | The package version, upstream revision, worker protocol version, and path to the installed worker rules.                                     |
| `status({ sessionID })`                                | The session's mode and run, or `null` if absent. The envelope also contains worker, automation, verdict, and resource collision diagnostics. |
| `workerTree({ sessionID, runID })`                     | The worker's descendants and the IDs of any unreachable remote workers. The session must be a hosted worker of the named run.                |
| `controlWorker({ sessionID, runID, action, notice? })` | Attempts a `hold` or `resume` on the hosted worker and its descendants. The response lists failures. An empty list indicates success.        |

The [RPC schema](../src/rpc-schema.json) defines the wire envelope. Nested diagnostic records can gain fields. Invalid inputs, a wrong location, or a hosted session outside the specified run are RPC errors. The OpenCode host owns authentication. Do not give RPC access to untrusted clients.

## Webhooks

The `pstack-webhooks` local MCP server registers the `webhook.received` push event. Its create, list, and delete tools manage named hooks. Create writes the URL and bearer key to the requested local config file without including the key in its tool result. Send a JSON object to the returned URL with `Authorization: Bearer <key>`. The listener is loopback-only. A delivered request returns `200`; a request with no waiting watch returns `503`.
