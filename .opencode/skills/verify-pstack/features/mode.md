# Enter and persist poteto mode

## Sub-features

| Entry                 | Journey                                                                 |
| --------------------- | ----------------------------------------------------------------------- |
| `skill:poteto-mode`   | Attach mode instructions and route a request to its playbook.           |
| `command:poteto-mode` | Start a one-task run or toggle persistent mode with `--on` and `--off`. |

## How to get to it (user POV)

Enter `/poteto-mode <task>`, `/poteto-mode --on`, or `/poteto-mode --off` in a session. Mention `@poteto-mode` to attach the instructions without invoking the mode command.

## Driving it with OpenCode

1. Run `node test/integration/verify-pstack.ts admission poteto-mode`. The slash command preserves its task, attaches mode instructions, and opens a run in the same session. The mention also delivers the instructions.
2. Run `node --test --test-timeout=300000 test/integration/plugin.test.ts test/integration/continuation.test.ts test/integration/features.test.ts test/unit/mode-lifecycle.test.ts test/unit/mode-refresh.test.ts`. Check these outcomes:
   - Bare `/poteto-mode` reports usage. With native todos disabled, it refuses admission without starting a run.
   - `--on` adds only pstack's instruction entries. The next prompt carries the registered skill. `--off` removes pstack's entries and leaves other entries in place.
   - One-shot mode ends with the run. Native queue delivery, compaction, fork, and restart preserve the documented mode state. A fork does not inherit its source's run.
   - Rewriting `--on` retains file and skill attachments. A project override supplies its own mode text. A denied skill is not attached.
3. To check actual routing and execution, use [the matching live playbook](playbooks.md). Capture the first plan, tool calls, and terminal outcome.

## Gotchas

A one-shot run and a persistent mode instruction are separate. Check both through public session and run readback. A model can receive the correct instructions and still skip the playbook.
