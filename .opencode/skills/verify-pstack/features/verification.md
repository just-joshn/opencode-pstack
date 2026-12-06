# Build and check verification artifacts

## Sub-features

| Entry                                        | Task                                                                               | Required result                                                                                                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skill:control-cli`                          | Drive a fixture CLI that prompts for a name and writes a record on confirmation.   | A PTY transcript records the prompt, input, confirmation, and saved record. A second run cancels without writing.                                                 |
| `skill:control-ui`                           | Drive the seeded visual parity page.                                               | Act through the browser, retain a DOM or accessibility snapshot and screenshot, and check the state after the interaction.                                        |
| `skill:create-skill`                         | Author the `verify-dates` skill in a disposable project.                           | The validator accepts its frontmatter and links; native discovery and explicit load return the new instructions. A missing link fails validation.                 |
| `skill:create-verification-skill`            | Give the skill a disposable repo with the name-and-confirm CLI from `control-cli`. | Generates a project skill and feature map and runs the documented launch, doctor, save and cancel journeys, and cleanup. Evidence survives cleanup.               |
| `command:create-verification-skill`          | `/create-verification-skill` with that CLI fixture.                                | Same result.                                                                                                                                                      |
| `skill:maintain-verification-skill`          | Rename the confirmation prompt and update the CLI in the generated fixture repo.   | Detects stale verification, updates the relevant map row, and proves both mapped actions against the changed CLI.                                                 |
| `command:maintain-verification-skill`        | `/maintain-verification-skill` on that changed repo.                               | Same result.                                                                                                                                                      |
| `skill:create-formal-verification-skill`     | Give a fixture queue a rule that a finished job never returns to queued.           | Leaves a rerunnable bounded model or proof tied to the implementation and catches a seeded requeue defect.                                                        |
| `command:create-formal-verification-skill`   | `/create-formal-verification-skill` on the same queue.                             | Same result.                                                                                                                                                      |
| `skill:maintain-formal-verification-skill`   | Extend the modeled queue with an intentional cancellation transition.              | Updates the behavior and source mapping, preserves the old safety property, and proves the new transition with stated bounds.                                     |
| `command:maintain-formal-verification-skill` | `/maintain-formal-verification-skill` on the changed queue.                        | Same result.                                                                                                                                                      |
| `skill:statechart`                           | Render a fixture's bounded TLA+ state graph or Lean proof.                         | A valid model produces a readable Mermaid graph. A seeded violation produces the shortest counterexample, or a seeded Lean gap is named alongside its proof step. |
| `command:statechart`                         | `/statechart` on that model and proof.                                             | Same result for both backends.                                                                                                                                    |

The shipped `watch-pr` CLI is the Babysit driver. Its checks cover watch and dry-run behavior, merge policy, and forge inputs.

## How to get to it (user POV)

Enter the command in the table or mention `@skill-id`. Use `/poteto-mode` for [authoring, evals, and Babysit](playbooks.md).

## Driving it with OpenCode and the shipped CLIs

1. Run `node test/integration/verify-pstack.ts admission` for attachment evidence. Run the task and required result from each row in a fresh private `session`. For `control-ui`, reuse the app in the `visual-parity` live scenario, or prepare the same HTML fixture in the local Git input. Open it with a disposable browser profile and capture the action and resulting state.
2. Run `npm run test:vendored`. This copies and runs the shipped `watch-pr` and `statechart` suites. Check each suite's result and per-case output for dry-run, merge policy, layouts, projected state, and proof reporting. To execute the live tool cases, put `java` on `PATH`, set `TLA2TOOLS` to the path of `tla2tools.jar`, and set `LEAN_SYSROOT` to `lean --print-prefix` from the `v4.34.1` Lean executable. Rerun the suite and confirm the live cases did not skip.
3. Run `node --test --test-timeout=300000 test/integration/package.test.ts` to exercise the tarball's `watch-pr` launcher and authoring validator. Use [the live `babysit` scenario](playbooks.md) for the PR watcher with a real GitHub PR. For a dry-run claim, read the PR state and refs before and after. Use only test credentials and fixture PRs.
4. For formal creation and maintenance, check the generated verifier against both the current fixture and the deliberately broken variant. Save tool versions, commands, invariant, bounds, and the real counterexample or proof. Restore the valid fixture after the check.

## Gotchas

Statechart reporting alone cannot prove the underlying source. Check that the proof or model covers the stated behavior, and record the bound or assumptions. A skipped Lean or TLC case remains unverified. The upstream suite uses the Node version selected in `scripts/vendored-tests.ts`.
