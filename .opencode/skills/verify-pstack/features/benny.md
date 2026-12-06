# Set up and run Benny

## Sub-features

| Entry                            | Journey                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `benny:setup-benny`              | Install the dormant pack, configure adapters, and wire its Slack push event.                |
| `benny:triage-issue-reports`     | Classify reports, thread a verdict, and file at most one issue for a confirmed bug.         |
| `benny:reproduce-and-fix-issues` | Verify an existing fix or drive a reproduction and create a scoped draft fix with evidence. |

## How to get to it (user POV)

Give OpenCode `plugins/pstack/automations/benny/FOR_AGENTS.md` in the target repo. Complete the setup with test adapters and send a synthetic report to a disposable Slack channel.

## Driving it with the Benny fixture

1. For setup, open a private `session` in a disposable repository that contains a copy of the pack. Supply its `FOR_AGENTS.md` to OpenCode. With no push-capable Slack MCP server, confirm setup reports the missing event and creates no active automation. Repeat with a Slack MCP server that advertises its new-message push event in `opencode.list_mcp_events`. Use a test workspace and channel. Commit the pack and secret-free config, then approve creation of each test automation. Confirm the installed paths, config outside the pack, event filter, and automation list. Post one synthetic root message and verify each subscribed automation fires once with the original thread coordinates.
2. For triage and reproduce, use the disposable forge and OpenAI prerequisites in [the playbook map](playbooks.md). Run `npm run test:e2e:playbooks -- --only benny --concurrency 1 --keep-trunk`. Benny is opt-in and needs an authorized OpenAI test model. The runner seeds the Slack-shaped fixture, tracker adapter, and CLI adapter.
3. Inspect the Benny scenario JSON and thread and tracker evidence. Confirm there is one tracker item for a new bug and none for a repeated event, a forged marker, a feature request, or an unavailable tracker adapter. Check that an owned report and a missing control adapter do not generate a new PR. For the valid reproduction, check the failing user action before the fix and passing behavior after it. Read the forge to confirm the PR is a draft and `main` stayed put.
4. Verify an already-landed fix in the actual deployment target. Seed a confirmed test thread and a prior fix for the same issue. Rerun the reproduce automation and require it to exercise the user journey, record evidence, and avoid a duplicate PR. Use the pack's `verify-existing-fix.md` for the exact required output. Capture screenshot or video if the target is a UI.

## Gotchas

The fixture calls the workflows with a local Slack-shaped MCP server. It does not prove production Slack subscriptions, production issue adapters, or deployment permissions. Repeat setup and event delivery with a real isolated connector for those claims. The live fixture creates test tracker records and a label. Record their IDs and close or archive the test records in the fixture after saving evidence.
