---
name: verify-pstack
description: Verify opencode-pstack in private OpenCode sessions. Use to prove slash commands, bundled skills, playbooks, models, workers, run lifecycle, automation, session history, webhooks, and Benny.
---

# Verify pstack

Use the [feature map](features/README.md) to choose the user entry point and the expected result. For an all-features review, check every row and report each as passed, failed, or blocked. Keep results for registration, runtime behavior, and model behavior separate.

## Launch

Run from the repository root with the Node and npm versions in `package.json`.

```sh
npm ci
npm run setup
export PATH="$PWD/node_modules/.bin:$PATH"
export OC_PSTACK_TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/verify-pstack-work.XXXXXXXX")"
```

Use a temp directory outside your real home. OpenCode discovers project configuration in ancestor directories. Give each run its own `OC_PSTACK_TEST_TMP`. Leave `OC_PSTACK_KEEP_TMP` unset.

The `doctor` and `admission` commands start the pinned OpenCode binary on loopback with an empty home, the checkout's plugin, a seeded Git project, and the repository's scripted model. Each command owns one server and stops it before returning. Integration and live suites start their own instances.

## Doctor

```sh
node test/integration/verify-pstack.ts doctor
```

The command opens a private server and waits for its location to initialize. It checks the running version against the workspace pin, verifies the plugin is active, and reads back the project's `verify-pstack` skill path. It prints the folder holding `doctor.json`. Fix inventory drift first if any of the helper commands report it.

## Drive

```sh
node test/integration/verify-pstack.ts inventory
node test/integration/verify-pstack.ts admission
node test/integration/verify-pstack.ts admission poteto-mode
```

`inventory` fails when a shipped skill, command, agent, playbook, or Benny skill has no map row, or when a row has no shipped entry. `admission` opens a fresh native session per entry, submits a skill attachment or slash command, and captures what OpenCode delivered. It also loads `verify-pstack` through the native `skill` tool. For `poteto-mode`, it checks that the command opened a run. The scripted provider proves admission and runtime wiring. It cannot prove that a model follows instructions.

For runtime behavior, run the checks named on the feature page against the private server. Prefer the repository's check that exercises the underlying public entry point. For model behavior, use the live scenario when the map names one.

For the other model checks, set `FIXTURE` to the absolute path of a disposable local Git repository with the inputs in the feature row. Supply an authorized `OPENAI_API_KEY` or `OC_PSTACK_E2E_OPENAI_ACCESS_FILE`, or set `OC_PSTACK_E2E_MODEL` to an anonymous OpenCode free model.

```sh
node test/integration/verify-pstack.ts session "$FIXTURE"
```

Use a real terminal or a PTY with `control-cli`. `session` clones committed fixture inputs into a fresh private home and starts OpenCode after a real provider reply. Use the displayed OpenCode session to enter the command or `@skill-id`. For before/after comparisons, quit and launch a fresh `session` for each arm. Keep the prompt, model, fixture commit, and tool permissions the same. Some journeys need a configured external service or toolchain. Treat missing prerequisites as blocked and record them with the journey. Use the live suite's disposable forge setup for GitHub writes.

## Evidence

- `doctor`, `admission`, and `session` print a unique `.tmp/verify-pstack/` evidence directory. `session` saves project transcripts and Git status, diff, and log when you exit.
- For Node or npm suites, redirect stdout and stderr to a new file under `.tmp/verify-pstack/`. Record the command, exit status, and named assertions. Check the test output for skipped or unmatched cases.
- For live playbooks, use `.tmp/e2e-reports/<stamp>/`. Read the selected scenario's JSON and transcript as well as the summary. An absent scenario, a provider error, or a failed check is not a pass.
- Record the action and the result visible to the user. Capture independent file, Git ref, event, provider, or forge readback where the journey has side effects. Save new untracked files, nested session exports, and any screenshots separately before leaving the private TUI.
- Use synthetic inputs. Redact secrets from transcripts and logs before sharing them.

## Cleanup

Wait for the turn to finish, then exit the private TUI with `Ctrl+D`. `session` exports evidence before stopping its server. The private server helper removes its generated fixture; the suites own their own processes and temporary copies. After they stop, run `rmdir "$OC_PSTACK_TEST_TMP"` to confirm the fixture parent is empty. Do not remove `.tmp/verify-pstack/` or `.tmp/e2e-reports/` during cleanup. For live forge runs, confirm the feature page's fixture ref checks after the runner exits.

## Helpers

- `node test/integration/verify-pstack.ts inventory | doctor [disabled] | admission [skill-id] | session <local-git-fixture>`
- `node_modules/.bin/bun plugins/pstack/skills/create-skill/validate.ts .opencode/skills/verify-pstack/SKILL.md`
- `opencode api skill.list --param "location[directory]=$PWD"` checks discovery in this checkout. Look for `verify-pstack` in `data`. Mention `@verify-pstack` to load it.

Use `/maintain-verification-skill` when a public entry point, expected result, or fixture changes.
