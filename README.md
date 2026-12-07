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

| Path                      | Contents                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| `plugins/pstack/`         | The plugin package: `index.ts`, `src/`, `skills/`, `agents/`, `commands/`, `automations/` |
| `upstream/`               | The pinned snapshot, file layout and substitution rules for the vendored files            |
| `scripts/vendor.ts`       | Rebuilds the vendored files from `upstream/`                                              |
| `scripts/derive-rules.ts` | Turns direct edits of vendored files into substitution rules                              |
| `test/`                   | Unit, integration and live end-to-end tests                                               |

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
See the [project architecture](./docs/architecture/README.md) for component boundaries and runtime checks,
and the [public interfaces](./plugins/pstack/docs/api.md) for the package, tools, and RPC contracts.

## Releases

To release, merge a change to `main` that bumps the version in `package.json`, `plugins/pstack/package.json`, and
`package-lock.json`. Add a matching section to `plugins/pstack/CHANGELOG.md` to use as the release notes. Otherwise,
GitHub generates the notes.

The [release workflow](./.github/workflows/release.yml) runs the checks and publishes `@justjoshn/opencode-pstack`
through [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/). GitHub publishes the release with the
tarball and its checksum and creates the `v<version>` tag at the merged commit.

Any push to `main` finishes a version that has no published GitHub release, so a corrective commit recovers a failed
run. A draft left by an earlier attempt is retargeted to the new commit and its assets are replaced, but only while no
tag for the version exists on another commit. A published release and the bytes on npm are never changed. A run
fails if the version is on npm with different bytes.

A stable version below the highest one on npm is a backport. It publishes with the `release-<major>.<minor>` npm tag and
is not marked as the GitHub latest release. Prereleases keep their own tag and are never latest.

If a run fails after uploading to npm, rerun it to finish publishing the GitHub release.
If the release artifact has expired, rerun all jobs to rebuild and verify it.
