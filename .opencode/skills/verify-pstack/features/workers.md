# Delegate work

## Sub-features

| Entry                 | Journey                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `agent:poteto-agent`  | Run a delegated task as the configured wrapper in a private checkout and return its result. |
| `agent:comment-sicko` | Review the scoped diff using read-only tools.                                               |

`pstack_spawn` supports same-directory, new worktree, prepared directory, and remote host placement. It also supports a role or panel seat, explicit model, exclusion, read-only mode, and follow-up by session ID.

## How to get to it (user POV)

Use `/swarm`, `/arena`, `/interrogate`, or `/no-comments`. For a focused check, ask the agent to call `pstack_spawn` with the scope and the relevant placement arguments.

## Driving it with OpenCode

1. Run `node --test --test-timeout=300000 test/integration/00-workers.test.ts test/integration/placement.test.ts test/integration/confinement.test.ts test/unit/workers-spawn.test.ts test/unit/workers-remote.test.ts test/unit/authorization-boundaries.test.ts`.
2. For local placement, compare parent and worker Git status, location, and refs before and after the first worker prompt. The worker writes only in its checkout. Resume it by session ID and check the same checkout and model. Verify that directory and ref mismatches start no worker.
3. For host placement, use the two private OpenCode servers and their disposable shared Git remote in `test/integration/00-workers.test.ts`. Assert the worker starts at the requested pushed SHA, reports once, and preserves lineage and model identity. Read back hold, resume, interruption, removal, model exclusion, depth refusal, and missing-host behavior.
4. For `/no-comments`, use the [bundled-skill fixture](skills.md) and check that the reviewer can read the diff but cannot edit or delegate. Apply accepted edits in the owner session and inspect the diff. For `poteto-agent`, use a delegated bug fix from [the playbook map](playbooks.md) and capture the worker's model, checkout, proof, and report.

## Gotchas

Two local servers prove the host protocol and Git placement. For a provisioned host, rerun with its actual server config, credentials, provider, and a disposable pushed ref. A read-only or held worker must not receive write-capable tools. A Git worktree alone does not isolate arbitrary processes running as the same user.
