# Wake runs and receive webhooks

## Sub-features

| Entry                 | Journey                                                                |
| --------------------- | ---------------------------------------------------------------------- |
| `skill:make-bot-ui`   | Connect a UI action to one authenticated webhook and one session wake. |
| `command:make-bot-ui` | Start that setup in the current session.                               |

Includes idle continuation; `pstack_run wake`, `schedule`, and `automation`; one-time, repeating, cron, and event triggers; and MCP `webhook_create`, `webhook_list`, and `webhook_delete`.

## How to get to it (user POV)

Ask to wake a run on idle, on a timer, or when an MCP source pushes an event. Enter `/make-bot-ui` to set up a webhook-backed control. The webhook receiver advertises `webhook.received` to the native event watch.

## Driving it with OpenCode

1. Run `node --test --test-timeout=300000 test/integration/continuation.test.ts test/integration/mcp-events.test.ts test/integration/features.test.ts test/integration/webhooks.test.ts test/unit/continuation-reconcile.test.ts test/unit/webhooks.test.ts`.
2. Arm an idle continuation, change run state on one turn, and observe which session wakes. Verify that unchanged or finished runs and sessions with active native goals are not repeatedly woken. Check timer prompt delivery, pending ticks, hold, completion, deletion, and recovery after a restart.
3. For a cron delivery check, set up a disposable run in a private `session`. Schedule `{"type":"cron","cron":"* * * * *","tz":"UTC"}` with a fixed `wakePrompt`. Read the native next-due time and allow 30 seconds past that time for delivery. Capture one delivered prompt, then stop the run. Check the timer is gone and no prompt arrives at the following minute. The timed integration cases cover one-time and repeating timers.
4. Approve a watch on the harness's push-capable MCP server. Send the fixture event and inspect the real received payload. Check refusal without approval and that pause, expiration, and completion prevent later deliveries.
5. Create a loopback webhook into a synthetic config file. Verify its permissions, that list omits keys, and that an authenticated fixture POST wakes exactly the watched session. Check paused, restarted, and deleted states through the HTTP client and automation readback. The unit webhook suite drives the MCP protocol and HTTP listener for delete and refusal cases.
6. In a private live `session` with a seeded static page, ask `/make-bot-ui` to add a local button that wakes the current session with `verify-pstack-button`. Click it using `control-ui`; retain the request status, event body, session context, and evidence of a single wake. Inspect the served files to confirm the sender key is kept server side.

## Gotchas

Use loopback for the automated webhook proof. To prove Tailscale routing, repeat the button journey with the sender and receiver on separate approved test Tailnet nodes. Read back the Serve route and require a successful request and the same single wake from the second node. Keep the sender config and headers containing secrets out of evidence. Do not point the fixture at a production automation.
