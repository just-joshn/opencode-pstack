# Changelog

## Unreleased

- Shipping and Autopilot-full report the pinned head, base, and independent review for operator handoff. Direct merge requests are refused because GitHub cannot enforce the base SHA on the write.
- Only an operator-approved release can return a held run to a writable state. Stopping the run remains available.
- Status shows queued tasks, unavailable hosted verifier receipts, and manual verdicts. Terminal requests retain the workspace from the current location.
- Pstack records a worker before requesting its worktree. New worktree names include a session ID suffix so recovery can find a checkout even if the spawn never recorded its directory.
- A hosted verifier that failed or was interrupted can be replaced when its host confirms it recorded no receipt. Unreachable hosts, stale receipts, and recorded failures still block verification.
- Every hosted worker requires the same pstack version, upstream revision, and worker protocol as the run owner. Protocol 1 is unsupported.

## 0.5.0 - 2026-12-06

### Added

- Open `/pstack-status` in the terminal or **Show pstack status** in OpenCode Desktop. Both read-only views show the run, workers, verdicts, and automations. They show pending approvals from the selected session's server.
- Use `pstack_run` with `verify` to require a designated verifier's shell check at the pinned commit before completion. Hosted verifiers require worker protocol 2. The run owner reads their evidence through the new `verifierReceipt` RPC.
- Use `pstack_run` with `action: "merge"` to request a guarded GitHub merge. It checks the verifier's published review, asks the operator to approve the exact head, and reads back the merge commit.

### Changed

- Shipping and Autopilot-full use the guarded merge action. Shipping requires a hosted verifier. Origin and required merge queues stop at merge-ready because the action cannot make a guarded write there.
- The Autonomous run playbook tells operators and agents to confirm the native automation is armed before reporting that a run can continue unattended.

### Fixed

- Leave the current run in place when you queue or cancel a `/poteto-mode <task>`. Switch runs when OpenCode delivers the queued task.
- Serialize run writes across plugin instances in the same OpenCode server to prevent one update from overwriting another.
- Remove a recorded pending worker's worktree after a crash, even when OpenCode never created the worker session.
- Record a verifier's new verdict before posting its GitHub review. A failed review submission cannot leave an older passing verdict current.

### Development

- Add the [conformance ledger](./CONFORMANCE.md) for the pinned Cursor source and OpenCode 2.4.3. It records the packaged status-view checks, native wake delivery and cleanup, and the outstanding live checks.
- Test that missed hosted reports arrive once after an owner restart or location reload, and that holds on unreachable hosts report an unconfirmed stop.
- Clarify the [bundled skill approval boundary](./CONFORMANCE.md#opencode-243-details). Shipped commands select bundled skill IDs. OpenCode manages approval for server-qualified MCP skill IDs.

## 0.4.0 - 2026-12-05

### Changed

- Remote worker hosts must use an HTTP or HTTPS URL without credentials, a query, or a fragment. Put credentials in `hosts[].headers`. The plugin reports skipped entries in the OpenCode log.
- Webhooks reject invalid UTF-8. Internal failures return a generic error to callers and retain diagnostic details in the server log.

### Fixed

- Validate persisted run, worker, automation, verdict, and webhook records before using them. A malformed worker hold blocks authorization.
- Preserve the original error when worker or automation cleanup also fails. Failed reconciliation lookups leave recorded state available for retry.

### Development

- Document the project architecture and [public API](./docs/api.md). Check the plugin's module boundaries and import the emitted JavaScript during the build.
- Type-check and audit both vendored tools with their locked dependencies.
- Verify one npm tarball on Linux and macOS before publication. Recheck its checksum in the publishing job.

## 0.3.7 - 2026-12-05

### Fixed

- Import `@justjoshn/opencode-pstack/rpc` from an npm install in Node.js and strict TypeScript without changing the RPC methods or schemas.
- Stop cancellable requests when OpenCode cancels history, model setup, run status, or worker RPC calls. Cancelling model setup before saving preserves the existing role file.

### Development

- Audit the OpenCode Build plugin guides against the shipped server and RPC parts. Verify the RPC import and calls from the installed tarball.

## 0.3.6 - 2026-12-05

### Development

- Add the project-local `@verify-pstack` skill with an inventory-checked feature map and private OpenCode sessions for collecting verification evidence.

## 0.3.5 - 2026-12-05

### Development

- Start the longest integration test suite first so it overlaps more of the shorter suites on runners with limited test slots.
- Check watch activation in the creation response and expiry in the live state so a delayed read does not fail the expiry test.

## 0.3.4 - 2026-12-05

### Development

- Share pending worker records across placements and reuse remote job cancellation for hold and interrupt.
- Reuse validation and file writes in vendoring, and share setup across unit and integration tests.

## 0.3.3 - 2026-12-05

### Development

- Simplify event dispatch, worker reconciliation, and run closing rules without changing tool behavior.
- Flatten control flow in session history, model lookup, wake handling, webhook input, and development tooling.

## 0.3.2 - 2026-12-05

### Development

- Simplify worker placement and cleanup, run actions, session history, model selection, and wake handling without changing tool behavior.
- Separate vendoring checks from file writes and share validation between manifest readers. Regenerating the vendored files produces the same output.

## 0.3.1 - 2026-12-04

### Fixed

- Workers move to `failed` when a provider returns a truncated error response. Independently placed workers report the failure to their parent.
- Benny resolves the root timestamp for new Slack reports when the automation sends `message_ts` and an empty `thread_ts`.
- The release workflow uses the npm `next` tag for prerelease identifiers such as `v1` and `latest`. It ignores build metadata when deciding whether a version is a prerelease.

### Development

- If OpenCode fails to start, the integration tests report the failure and remove the fixture.

## 0.3.0 - 2026-12-04

Ports pstack 0.15.51 (cursor/plugins `aa9d1df`) and makes upstream's text the only source of truth. The workspace moves from Bun to npm and Node.js.

### Changed

- Every shipped skill, playbook, agent and guide page is upstream's text, changed only where a Cursor mechanism is swapped for its OpenCode one. 584 files ship byte-identical to upstream. The flowchart design document and the rules derived from it are gone, so behavior that drifted from upstream is upstream's again:
  - `comment-sicko` kills workaround and surprise comments in our own code and flags them `MUST KILL`.
  - Bugbot triage asks by default and when in doubt, as upstream does.
  - Benny's fix flow writes the failing test first when it is cheap, and Benny's triage and reproduce skills use upstream's marker and dedupe rules.
  - `deslop` runs before each commit, `worktree-audit.sh` resolves its base and buckets worktrees as upstream does, and Shipping lands the verified run without a grant step.
  - Arena runs a cross-judge when the parent's vendor is unknown, with a note.
- Each playbook's per-role model becomes `pstack_spawn` with that role, `/verify-<app>` becomes the `@verify-<app>` mention, and ketchup's `/visualize` charts become Mermaid charts.
- The README installs `@justjoshn/opencode-pstack` from npm. A checkout runs `npm ci` and points `plugins` at its `plugins/pstack` directory.
- The plugin checks each run, mode, worker, verdict, automation and hold record it reads from storage. It skips a malformed record instead of loading it with the wrong shape. Records that 0.1.0 through 0.2.1 wrote still load.
- A remote host's reply to a worker hold, resume or tree request is checked. A malformed reply is reported as a failure for that host instead of being treated as success.
- The plugin's RPC methods check their input before acting on it.
- The `create-skill` validator no longer uses Bun-only APIs. The documented `bun` command still works, and Node.js runs it too.

### Added

- `/no-prose` audits agent-facing prose and prunes it by blinded ablation. It scans `AGENTS.md`, `CLAUDE.md`, the files the `instructions` array names, `.opencode/skills`, and nested `AGENTS.md` files.
- The Eval playbook adds preregistration, control and negative-control arms, ablation for multi-part edits, `k >= 2` trials, deterministic grading before the judge, and intention-to-treat reporting.
- `/make-bot-ui` builds a working webhook routine on OpenCode instead of stopping. The plugin registers a local MCP server, `pstack-webhooks`. Its `webhook_create` tool makes a hook, writes the URL and a random sender key to a 0600 `config.json` you name, and never returns the key. An authenticated `POST http://127.0.0.1:<port>/webhook/<id>` becomes a `webhook.received` push event, and an event automation made with Code Mode `tools.automation.create` wakes on it. The POST returns 200 only when a routine took the event, and 503 when none is listening. The server opens its port only once a hook exists.

### Removed

- The `pstack_grant` tool, its grant records and the grant lines in `pstack_run` `status`. A grant record that 0.2.x wrote is ignored.
- Benny's `check-verdict.ts`, which only the port's extra verdict gate used.
- Upstream's Claude Code adapter (`docs/harness/claude-code.md`), which maps Cursor names to Claude Code tools that do not exist on OpenCode.
- `poteto-mode/references/watch-pr.md`, a port-only page no skill read.

### Fixed

- A stored worker record with an unknown placement or state is skipped instead of loaded.
- A stored run with malformed wake state is skipped instead of loaded.
- An unrecognized `session.execution.*` event is no longer reported to the parent as a finished round.
- Projects on the same OpenCode server share one webhook listener. Concurrent changes preserve saved hook records, and a failed create leaves the UI's existing config intact.
- The worktree audit matches OpenCode session directories by physical path and sends checkout candidates used by active sessions or workers to review.

### Development

- Use npm 11.21.3 and Node.js 26.14.0. Run `npm ci`, then `npm run setup`, which places the OpenCode and Bun binaries and applies the reviewed `@opencode/ai` declaration fix in `scripts/setup.ts`.
- Bun 1.4.5 is an npm dev dependency, so CI no longer installs it separately. The upstream `watch-pr` suite and the packed skills the integration tests run still use it.
- The vendored statechart suite uses Node.js 26.13.1 in its temporary checkout so the release can run the original tests and assertions. Workspace checks still use Node.js 26.14.0.
- Run unit and integration tests with Node's test runner. `npm run check` runs formatting, TypeScript, ESLint, the build, the tests with 90% coverage gates, and `npm audit`. The Quality workflow runs it on every pull request.
- npm `overrides` pin patched `cross-spawn`, `glob`, `minimatch` and `tar` releases in the workspace.
- The checks skip `upstream/snapshot` and the files `npm run vendor` generates from it. `test/unit/vendored-paths.test.ts` keeps those exclusions in step with `upstream/revisions.json`.

### Known limitations

- Upstream's `worktree-audit.sh` reads worktree paths with `awk '{print $2}'`, so it cuts a path that contains a space.
- Node.js 26.14.0 prints an internal source line when a statechart view module throws `null`, even when the caller catches it. Node 26.13.1 does not.

## 0.2.1 - 2026-12-02

### Changed

- Publish `plugins/pstack` to npm as `@justjoshn/opencode-pstack` with `repository`, `homepage`, `bugs`, and `publishConfig` (`access: "public"`, `provenance: true`).
- Add `.github/release.yml` for GitHub automatically generated release notes and upgrade `.github/workflows/release.yml` to verify tags/checks, create draft-first Immutable GitHub Releases with `SHA256SUMS.txt`, and publish to npm via OIDC Trusted Publishing with prerelease dist-tag support.

### Fixed

- Block state-changing tools for held, stopped, or completed workers, including in Code Mode. Read-only judges cannot read other sessions. Worker checkout checks resolve symlinks, reject remote machine paths, and deny protected calls if the session lookup fails.
- Recognize regional model IDs and Claude Fast through Anthropic-compatible providers. Use structured error codes to record model rejections, and block rejected models even when a worker would inherit them. Use `pstack_spawn` with `exclude` to report a rejection. Keep Fable restrictions during fallback and accept toggle-only thinking models without a variant.
- Resolve worktree refs in the caller's checkout before placement. Reconnect remote worker watches without leaving callers waiting indefinitely, and report remote placement cleanup failures. Enforce depth limits on independent workers and allow Interrogate reviewers to use sanitized temp directories.
- Interrupt running workers on pause or completion without waking idle ones. Completion keeps remote workers and their descendants held. A failed descendant resume blocks the follow-up prompt. Workers can report execution failures even when their transcripts are unavailable.
- Track admitted timer ticks until delivery and settlement or cancellation. Timer deduplication does not survive a server restart. Cancel stale wakes without disabling tools for an operator request in the same turn. Continuations ask the agent to reread the playbook.
- Find prior-run workers across locations, including workers with archived owners. History recognizes canonical worktree paths and reports lookup failures rather than returning a partial worktree inventory.
- Require the todo tool for direct `@poteto-mode` mentions. Load role-agent variants at startup, and keep sessions enrolled in model-instruction refresh after a transient failure.
- Ignore Slack utility bot replies when checking Benny verdicts, and fail fast with a diagnostic on unreadable files or malformed JSON. `create-skill` checks `playbooks/` paths and matching skill ID delimiters. Extra roots supplement sibling and bundled skill roots instead of replacing them.
- Fail closed in permission evaluation and worker boundary checks on transient session lookup failures. Keep active runs and workers intact during startup reconciliation unless a session is confirmed missing (`SessionNotFoundError`), and fail fast on malformed `models.json`, non-`ENOENT` path errors, and unexpected goal RPC or instruction-entry failures.
- Restore explicit operator approval in Shipping before merging, retargeting, or force-pushing. Align playbooks, skills, and guides with the V2 flowcharts and OpenCode 2.4.3.
- Startup reconciliation no longer depends on the role file: a malformed `models.json` or a failed model listing no longer leaves runs, wakes and workers unreconciled. A remote spawn a restart cut short before its brief is removed, and a local one is kept for the next start when its cleanup fails, so its worktree is not orphaned.
- Remote placement fetches a short name the caller's checkout knows only as a tag as `refs/tags/<name>`. Failed session or worktree removal after a remote placement fails is part of its error, as is a wake whose automation could not be deleted. A spawn whose model or transcript could not be read back says so instead of guessing.
- A quiet run continues after new user input or a worker report, not only after a tool call. Sessions given the role-model entry by a skill are refreshed after a restart too.
- The Shipping grant rules live in `upstream/substitutions.yaml`, so `scripts/derive-rules.ts` can record edits next to them.

## 0.2.0 - 2026-12-02

### Adherence to `opencode-v2-native-pstack-flowcharts.md`

- **Breaking:** Bug fix, Perf issue, Feature, Refactoring, Autopilot-full, Opening a PR, the Non-negotiables, `no-comments` and Benny's fix step carry the design's labels again. Bug fix and Perf issue delegate implementation to their configured role and run `architect` across a function boundary. Bug fix writes the failing test first when a cheap local test path exists. Feature requires `arena` when the implementation has multiple valid shapes. Refactoring pins behavior with a characterization test, snapshot or equivalence harness before any move. Opening a PR uses the `type(scope): subject` title and the six-heading body. The `/deslop` trigger fires before commit and `no-comments` before review.
- The plugin now follows the design verbatim. `test/unit/flowcharts.test.ts` requires every node label, edge condition and obligation paragraph of the 42 charts in the shipped files, in chart order, along with the design's package layout, skill set, commands, agents, configuration example and default model table.
- **Breaking:** the package moved to `plugins/pstack/`, named `opencode-pstack`, with `index.ts` exporting `Plugin.define({ id: "pstack", setup })`. Configure it as `"plugins": ["./plugins/pstack"]`. The RPC ID and session metadata keys are now `pstack`.
- **Breaking:** removed the Team Kit skills and agents the design does not list (`check-compiler-errors`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`, `loop-on-ci`, `make-pr-easy-to-review`, `new-branch-and-pr`, `pr-review-canvas`, `review-and-ship`, `run-smoke-tests`, `thermo-nuclear-code-quality-review`, `verify-this`, `weekly-review`, `what-did-i-get-done`, `workflow-from-chats`, and the `ci-watcher` and `thermo-nuclear-code-quality-review` agents). `control-ui`, `control-cli`, `deslop` and `create-skill` stay bundled.
- Add `commands/`, one explicit same-session command per indexed skill and `/deslop`. Principle leaves are no longer slash commands.
- Register a hidden native agent for each role, panel seat and job level, carrying its model; `inherit-parent` and `auto` carry none and inherit the parent's. The final model fallback omits the model instead of pinning the parent's.
- Read the role file from the directory `opencode debug paths config` reports, including `OPENCODE_CONFIG_DIR`.
- Playbooks and skills now state each chart's steps and branches, for example: the native todo list is copied first; test-first comes before the fix; Perf issue and Hillclimb end by opening a PR; Babysit checks conflicts and CI only in `drive`; Shipping retargets only the next PR; Autopilot-full holds at a third rebase; Autopilot-stack restacks above a changed lower PR.
- `tdd` restores the cheap-test guard, `deslop` diffs against main, `control-ui` documents the optional native desktop browser, and `references/watch-pr.md` documents the watcher's contract.
- `worktree-audit.sh` no longer fetches or writes refs. It holds untracked scratch and checkouts used by active sessions or live workers, compares paths canonically, and treats a closed, unmerged PR as unmerged.
- Restore `watch-pr`'s `package.json`, `bun.lock` and `tsconfig.json` to the pinned revision.
- Arena and Eval candidates may use a sanitized temporary directory outside any checkout, even from a repository session.
- The `create-skill` validator also checks supporting files named in code spans and skills named for loading.

### Added

- Add `scripts/derive-rules.ts`, which turns direct edits of vendored files into exact-match substitution rules and checks that `bun scripts/vendor.ts` reproduces them byte for byte.
- Bundle `/create-skill` with a validator for skill metadata, local references, and links to other skills.
- Add `pstack_history` for project-scoped session history, worker transcripts, and worktree inventory.
- Add `pstack_run schedule` for run-bound native timers and authorized MCP event watches.
- Add `bun run test:e2e:providers` to check the OpenCode catalog and verify provider access, including Claude's reported Fast speed.

### Changed

- `/setup-pstack` writes `pstack/models.json` and still reads the legacy Markdown config when JSON is absent. Setup and todo-dependent commands check that OpenCode's todo tool is enabled.
- Writable workers get separate checkouts by default. Shipping, Autopilot, and Swarm's remote path verify the repository, pushed ref, exact commit, and worker host before starting. Missing required remote placement blocks the run.
- Holds interrupt nested workers and disarm scheduled wakes. Releasing a hold requires operator approval. Arena admits only read-only judges from a confirmed different model vendor.
- Benny checks Slack verdicts against the original thread and configured triage author before acting on them.
- Pin the vendored source to `43fc4fd` and document verification against all 42 flowcharts and the remaining deployment gaps in [CONFORMANCE.md](./CONFORMANCE.md).
- The live playbook runner covers the 25 MVP scenarios by default, verifies the model before starting, and stops admitting new cases on provider quota errors. Benny remains opt-in.

### Fixed

- Stopping a run, deleting its owner session or starting a new run over a stopped one finishes grant revocation, worker halt and automation disarm even after a crash. The run records the pending cleanup and the next start, deletion or reconcile completes it. A disarmed automation is deleted before its record clears.
- Reconcile disarms recorded automations that OpenCode deleted, not only those that finished. A wake from a run's own automation is admitted without the `pstack wake` prefix.
- `ensureRun` and `pstack_spawn` open a fresh run when the caller's last run is closed, instead of attaching new workers to it.
- `bun scripts/vendor.ts` refuses to overwrite or remove a file with local changes, an untracked path it never wrote, or a path behind a symlinked parent. `scripts/derive-rules.ts` writes `upstream/substitutions.yaml` only after the candidate rebuild reproduces every edit, and fails if the file changed meanwhile.
- Recognize OpenCode 2.4.3's advertised Claude Fast mode from its underlying model ID and request settings. `/setup-pstack` distinguishes catalog availability from account entitlement.
- Keep Arena artifacts and rationales in each candidate's checkout, and assign Interrogate reviewers their configured seats.
- Make the native todo step explicit for read-only playbooks and schedule Autonomous run wakes on the run `/poteto-mode` already opened.
- Use native OpenCode subagent frontmatter and preserve the configured agent's permissions when pstack selects a role model. Follow-ups to older workers retain their session and model.
- Resolve placed workers after the destination loads its agents and models. A cancelled placement cleans up the unstarted worker.
- Honor `metadata.opencode/autoinvoke` precedence and native skill permissions. `/poteto-mode --on` follows the current location's skill definition, including project overrides.
- Document the supported local-directory install and use `@skill-id` for skills authored outside the plugin.
- Importing `opencode-pstack/rpc` loads only the RPC contract, not the run-state implementation.
- Document the per-host `headers` option that remote OpenCode servers need for Basic auth.
- A continuation round that records its run as complete, blocked or held keeps its own steps and tools. OpenCode runs the context hook for every tool-driven step, so only a wake whose round has not started is cancelled.
- A plain rejection of a native `subagent` call reaches OpenCode unchanged, so it ends the step as OpenCode documents.
- Placement passes the tool's cancellation signal to the session requests its cleanup can undo.
- `pstack_models write` checks the role file's directory against `external_directory` before its `edit` rule, as OpenCode's file tools do.
- Persistent mode admits a prompt without `poteto-mode` only when the location, a policy or the user refuses the skill. Other failures propagate.
- A read-only worker's session denies the OpenCode tools that change state without requesting a permission, such as worktree creation, automations and session changes.
- Read a model's `canonical` field as the built-in provider it inherits from, and restrict Fable outside panels on the Claude Agent route too.
- A `/poteto-mode <task>` sent with queue delivery adds no compaction pointer to the work that runs before it.
- Correct OpenCode wording in the bundled text: hidden skills also load by ID or `@skill-id`, the role file is in OpenCode's global config directory, `opencode api` selects a location with `location[directory]`, automation tools are Code Mode tools, and an alias role passes the parent's model.

## 0.1.0 - 2026-12-01

Initial version of `oc-pstack`, a native OpenCode 2.4.3 server plugin based on Cursor pstack 0.15.50 and Cursor Team Kit 1.2.0.

### Added

- Run any of the 22 pstack playbooks with `/poteto-mode`, either for one task or as a persistent session mode. Playbooks use OpenCode's native to-do lists and subagents.
- Choose models and reasoning budgets by role with `/setup-pstack`. Arena, Swarm, and Interrogate use those roles for parallel attempts, delegation, and independent review.
- Place workers in the current checkout, native Git worktrees, prepared directories, or configured OpenCode hosts.
- Track runs and workers across restarts, request operator approval for gated actions, and continue runs through idle hooks, timers, or authorized MCP event watches.
- Bundle `watch-pr` for GitHub PRs and stacks, and the opt-in Benny automation pack for Slack issue triage and reproduction.
- Ship all 18 Team Kit skills and both of its agents, with upstream licenses and a reproducible record of the port's substitutions.

### Known limitations

- Benny requires an MCP server that pushes Slack message events. OpenCode 2.4.3 has no webhook trigger for `make-bot-ui`.
- Worker file edit rules do not sandbox shell commands.
- The initial end-to-end playbook runs used a single OpenAI model. See [CONFORMANCE.md](./CONFORMANCE.md) for the latest results and coverage limits.
