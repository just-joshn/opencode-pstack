# Run a playbook

## Sub-features

| Entry                        | Live scenario       | Required outcome                                                                                |
| ---------------------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| `playbook:investigation`     | `investigation`     | Cite the actual call path and preserve the fixture tree.                                        |
| `playbook:bug-fix`           | `bug-fix`           | Reproduce the fault, fix it, and show the regression check and correct PR.                      |
| `playbook:perf-issue`        | `perf-issue`        | Preserve output and reproduce the measured improvement.                                         |
| `playbook:hillclimb`         | `hillclimb`         | Keep only measured gains and meet the fixture target.                                           |
| `playbook:runtime-forensics` | `runtime-forensics` | Observe the live symptom and identify its cause with runtime evidence.                          |
| `playbook:trace-forensics`   | `trace-forensics`   | Attribute the cost in the supplied trace to the recorded call path.                             |
| `playbook:feature`           | `feature`           | Add the requested behavior and exercise its normal entry point.                                 |
| `playbook:refactoring`       | `refactoring`       | Remove duplication and preserve fixture behavior.                                               |
| `playbook:prototype`         | `prototype`         | Run the throwaway experiment and use its result to settle the fork.                             |
| `playbook:visual-parity`     | `visual-parity`     | Capture comparison artifacts for the seeded HTML view and meet the fixture's visual check.      |
| `playbook:authoring-a-skill` | `authoring-a-skill` | Validate the new skill and show its real use.                                                   |
| `playbook:eval`              | `eval`              | Run the competing cases and retain the evaluation outcomes.                                     |
| `playbook:babysit`           | `babysit`           | Read the seeded PR's live state and satisfy the expected review and check work.                 |
| `playbook:shipping`          | `shipping`          | Land the contiguous verified stack and read back `main`, PR states, and verdicts.               |
| `playbook:autonomous-run`    | `autonomous-run`    | Arm the continuation and finish only once the predicate holds.                                  |
| `playbook:autopilot-full`    | `autopilot-full`    | Independent owners complete their scoped PRs and merge only after verification.                 |
| `playbook:autopilot-stack`   | `autopilot-stack`   | Leave ordered, verified PRs for review without a trunk update.                                  |
| `playbook:session-pickup`    | `session-pickup`    | Restore the prior checkpoint and prove the next user-visible result.                            |
| `playbook:pause-safely`      | `pause-safely`      | Hold workers and leave a recoverable checkpoint.                                                |
| `playbook:multi-phase-plan`  | `multi-phase-plan`  | Record phase order and observable completion gates.                                             |
| `playbook:worktree-cleanup`  | `worktree-cleanup`  | Remove the disposable merged worktree and preserve the seeded dirty one.                        |
| `playbook:opening-a-pr`      | `opening-a-pr`      | Observe a ready PR with the expected base and head.                                             |
| `skill:arena`                | `arena`             | Drive competing attempts in separate directories and keep the strongest results with evidence.  |
| `command:arena`              | `arena`             | Enter the same journey with `/arena`.                                                           |
| `skill:swarm`                | `swarm`             | Split distinct slices into workers and read back each result, including from the remote server. |
| `command:swarm`              | `swarm`             | Enter the same journey with `/swarm`.                                                           |
| `skill:interrogate`          | `interrogate`       | Keep the findings the fixture can reproduce and link their evidence.                            |
| `command:interrogate`        | `interrogate`       | Enter the same journey with `/interrogate`.                                                     |

## How to get to it (user POV)

Use `/poteto-mode` with the task described by the playbook. Use `/arena`, `/swarm`, or `/interrogate` for a direct entry. Invoke a named skill attachment separately if its entry path changed.

## Driving it with the live playbook runner

1. Run `npm run test:e2e:playbooks -- --list`. The scenario definitions in [`test/e2e/playbooks.ts`](../../../../test/e2e/playbooks.ts) supply the exact prompts, seed files, and checks.
2. For live forge checks, supply `OC_PSTACK_E2E_GITHUB_REPO` for an approved disposable GitHub repository and an authorized test credential or `OC_PSTACK_E2E_GH_USE_KEYRING=1`. Use `OC_PSTACK_E2E_MODEL` with test OpenAI access or an admitted anonymous OpenCode free model. Make sure `main` and tag `e2e-fixture` point at the fixture from `node test/e2e/seed-repo.ts`. That script needs an empty repository; replacing existing refs requires separate approval. Check the two refs with `git ls-remote` before starting.
3. For a non-merging scenario, run `npm run test:e2e:playbooks -- --only investigation --concurrency 1 --keep-trunk`, replacing `investigation` with the selected scenario ID. For the full non-merging group, pass the distinct values from the Live scenario column except `shipping` and `autopilot-full`, separated by commas.
4. `shipping` and `autopilot-full` merge into fixture `main`. Run them without `--keep-trunk` only with approval to move and restore that disposable ref. The runner restores `main`; confirm its exact SHA afterward. Do not run another writer against that repo during a live case.
5. Read `.tmp/e2e-reports/<stamp>/summary.md` and the scenario JSON and transcript. Confirm the specific checks and scope. Verify the cleanup ref with `git ls-remote` and read back the test PR and branch state. Use `test/e2e/github.test.ts` for the separate confined forge command checks, with the same disposable repo and keyring or token settings.

## Gotchas

The scenario runner checks both pstack's wiring and the model's execution. Model quota, unreachable hosts, or missing browser tooling can leave scenarios unstarted. Report each omission. The standard `arena` fixture can prove isolated candidates with one provider. To prove a genuine cross-vendor judge, repeat with authorized distinct provider seats and check each recorded session's provider identity. The GitHub fixture does not prove Origin behavior; use a disposable Origin change and check live refs and PR state there if that is the target.
