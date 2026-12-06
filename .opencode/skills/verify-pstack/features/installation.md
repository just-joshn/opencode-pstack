# Install and discover pstack

## Sub-features

- Checkout and npm tarball installation, package metadata, licenses, native registries, project overrides, hidden skills, and plugin disable.
- Public package RPC entry point and upstream source reconstruction.

## How to get to it (user POV)

Add `@justjoshn/opencode-pstack` or the local `plugins/pstack` directory under `plugins` in `opencode.json(c)`. Find bundled commands in the slash menu, or mention `@skill-id`. Add `"-pstack"` after the package to disable it.

## Driving it with OpenCode

1. Run `node test/integration/verify-pstack.ts doctor` for the checkout.
2. Run `node test/integration/verify-pstack.ts admission` to prove the registered instructions reach a turn for each skill and command. Read the individual JSON transcripts.
3. Run `npm run test:integration` and read the `package` and `plugin` results. The suite builds and installs the tarball into an empty project, checks version and package contents, then verifies that the installed path supplies the skills and that its tools execute. It also verifies that a project override wins, collisions are reported, and hidden skills stay hidden from automatic discovery.
4. Run `node test/integration/verify-pstack.ts doctor disabled`. It loads the same config with `"-pstack"` after the plugin and asserts that `/poteto-mode` is absent and the built-in `/goal` remains. Compare its `doctor.json` against the active checkout's readback.
5. Run `node --test test/unit/package.test.ts test/unit/rpc.test.ts test/unit/vendor.test.ts test/unit/vendored-paths.test.ts` for the package exports and vendored layout. Run `npm run vendor` in a disposable checkout and confirm `git diff --exit-code -- plugins/pstack upstream/` succeeds against the same revision.

## Gotchas

The first `skill.list` in a cold location can be empty. Wait for location activation, as `doctor` does. Read the disabled state from the same location where you configured `"-pstack"`.
