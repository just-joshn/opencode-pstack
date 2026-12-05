# opencode-pstack

`@justjoshn/opencode-pstack` ports pstack to OpenCode 2.4.3. The package lives in
[`plugins/pstack/`](./plugins/pstack/README.md) and registers as `pstack`. [`upstream/revisions.json`](./upstream/revisions.json)
pins the Cursor source. [`upstream/substitutions.yaml`](./upstream/substitutions.yaml) records every change to the shipped
upstream text. Each rule replaces a Cursor mechanism with its OpenCode counterpart.

## Install

### From npm

Add `@justjoshn/opencode-pstack` to your OpenCode config (`~/.config/opencode/opencode.json(c)` or project
`opencode.json(c)`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@justjoshn/opencode-pstack"],
  "experimental": { "todo": true }
}
```

### From a local checkout

Use the Node.js version in `.node-version`. At the repository root, run `npm ci` and then `npm run setup`.
Add the package directory to your OpenCode config. If the config is at the repository root, use this entry:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugins/pstack"],
  "experimental": { "todo": true }
}
```

If the config is elsewhere, adjust the path to `plugins/pstack`. See the [package installation guide](./plugins/pstack/README.md#install)
for options and remote host configuration.

## Layout

| Path                                                                | Contents                                                                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `plugins/pstack/`                                                   | The plugin package: `index.ts`, `src/`, `skills/`, `agents/`, `commands/`, `automations/` |
| [`plugins/pstack/src/model-roles/`](plugins/pstack/src/model-roles) | Model-role selection (`models.ts`) and agent registration (`role-agents.ts`)              |
| `upstream/`                                                         | The pinned snapshot, file layout and substitution rules for the vendored files            |
| `scripts/vendor.ts`                                                 | Rebuilds the vendored files from `upstream/`                                              |
| `scripts/derive-rules.ts`                                           | Turns direct edits of vendored files into substitution rules                              |
| `test/`                                                             | Unit, integration and live end-to-end tests                                               |

## Checks

```sh
npm run check              # formatting, types, lint, build, coverage, and audit
npm test                   # unit tests
npm run test:integration   # private OpenCode 2.4.3 servers and packed skills
npm run test:vendored      # upstream watch-pr and statechart suites
npm run hooks:install      # optional local Git hooks
```

The upstream `watch-pr` suite and some packaged skills use the Bun 1.4.5 dev dependency. `.npmrc` disables install scripts, so
`npm run setup` installs the OpenCode and Bun binaries. It also applies the `@opencode/ai` declaration fix in
`scripts/setup.ts`.

Prettier, ESLint and TypeScript skip `upstream/snapshot` and the files `npm run vendor` generates. The vendor drift check
verifies the snapshot bytes and generated files. `test/unit/vendored-paths.test.ts` checks those exclusions against
`upstream/revisions.json`.

[CONFORMANCE.md](./plugins/pstack/CONFORMANCE.md) records test results and gaps.

## Releases

Use an annotated SemVer tag such as `vX.Y.Z` or `vX.Y.Z-<preid>.N`. Match the version in `package.json`,
`plugins/pstack/package.json`, and `plugins/pstack/CHANGELOG.md`.

A push of a `v*` tag starts the [release workflow](./.github/workflows/release.yml). The workflow runs the checks,
creates a draft GitHub release with the tarball and `SHA256SUMS.txt`, and publishes `@justjoshn/opencode-pstack`
through npm Trusted Publishing with OIDC and provenance. It then publishes the GitHub release.
