# Manage runs and read history

## Sub-features

- `pstack_run`: `start`, `update`, `status`, `pause`, `resume`, `block`, `complete`, `stop`, `hold`, `release`, and `verdict`. See [automations](automations.md) for `wake`, `schedule`, and `automation`.
- `pstack_history`: `list`, `context`, and `worktrees`.
- Public RPC `identity`, `status`, `workerTree`, and `controlWorker`.
- Worktree audit, pause, and session pickup.

## How to get to it (user POV)

Start `/poteto-mode <task>` or call `pstack_run`. Ask for the run's status or use `pstack_history` to pick up an earlier task. Use the package's RPC from an OpenCode client for machine-readable status and worker control.

## Driving it with OpenCode

1. Run `node --test --test-timeout=300000 test/integration/00-workers.test.ts test/integration/tools.test.ts test/unit/run-tool.test.ts test/unit/history-tool.test.ts test/unit/rpc.test.ts test/unit/worktree-audit.test.ts`.
2. Start with a known predicate. Update the phase, scope, checkpoint, and trail. Read back the run. Pause, block, resume, hold, release, and stop or complete across independent cases. Compare worker permissions and run status across each transition. Rejected transitions leave state unchanged.
3. Record a verdict from an independent worker and check the persisted patch, head, worker, and result. Verify that an unknown worker or non-owner is refused. Use `test/unit/run-tool.test.ts` for this focused tool contract, and the live `shipping` scenario for the full journey.
4. Compare history with native session IDs, messages, and Git worktrees. Confirm that unrelated locations are refused. Check `identity` against the installed package and `workerTree` and `controlWorker` against the actual host session's state.
5. For `worktree-audit.sh`, `pause-safely`, `session-pickup`, and `worktree-cleanup`, use [their live scenarios](playbooks.md). Compare worktree paths and dirty state before and after, and retain the run checkpoint or resumed result.

## Gotchas

Capture host-side evidence when a worker exists on another server. A run receipt is not proof that a ref changed; read it from the disposable remote. Keep destructive cleanup scoped to fixture worktrees.
