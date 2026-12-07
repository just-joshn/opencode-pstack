# pstack for OpenCode

Run [Cursor's pstack skills and playbooks](https://github.com/cursor/plugins/tree/main/pstack) in OpenCode V2. The plugin registers the skills and agents. The [OpenCode adapter](./docs/harness/opencode.md) maps the shared Cursor instructions.

## Install

Add the package to `plugins` in your `opencode.json` or `opencode.jsonc`. Pin the version so updates happen when you choose.

```jsonc
{
  "plugins": ["@justjoshn/opencode-pstack@0.7.0"]
}
```

To try a local checkout, run `npm ci` there and use its absolute path in `plugins` instead. The installed-package tests target OpenCode 2.4.5.

## Use

1. Attach [`@setup-pstack`](./skills/setup-pstack/SKILL.md) to set your budget and confirm model choices. This writes a model rule under your OpenCode configuration directory.
2. Attach [`@poteto-mode`](./skills/poteto-mode/SKILL.md) and describe your task and how to verify it.

You can attach any bundled skill by ID. With the plugin loaded, you can also start a headless prompt with a skill mention:

```sh
opencode run "@poteto-mode trace how retry state is stored"
```

The plugin registers [`pstack/poteto-agent`](./agents/poteto-agent.md) for delegated work and [`pstack/comment-sicko`](./agents/comment-sicko.md) for comment review. Neither agent pins a model. The parent supplies the scoped diff and any relevant history. The reviewer can read and search files. The parent applies accepted changes.

Read the [setup guide](./docs/guide/01-setup.md) for the model rule and [the shared guide](./docs/guide/README.md) for workflow examples. The package also bundles [`@deslop`](./skills/deslop/SKILL.md), [`@control-cli`](./skills/control-cli/SKILL.md), and [`@control-ui`](./skills/control-ui/SKILL.md) from Cursor's `cursor-team-kit`, which `poteto-mode` uses before commits and when verifying a CLI or UI. Their license is in [`LICENSES/cursor-team-kit`](./LICENSES/cursor-team-kit/LICENSE). The [adapter](./docs/harness/opencode.md#cursor-only-features) explains how to handle other Cursor services.

## Source and tests

The bundle is based on [`cursor/plugins` at `dc596cc`](https://github.com/cursor/plugins/tree/dc596cc050ee187d0a3d67360e764e4c8238f543). [`scripts/vendor-pstack.mjs`](./scripts/vendor-pstack.mjs) reads the pinned source files and applies [`scripts/pstack-vendor.patch`](./scripts/pstack-vendor.patch) to reproduce this repo's OpenCode version of the skills, agents, guide, adapter, and licenses.

Use a local `cursor/plugins` checkout that contains the pinned commit. The command uses that commit regardless of which branch the checkout is on.

```sh
node scripts/vendor-pstack.mjs /path/to/cursor-plugins --check
node scripts/vendor-pstack.mjs /path/to/cursor-plugins --export /path/to/new-directory
```

After editing a vendored file, run `--refresh` with the same checkout path to update the patch. Review the patch and rerun `--check`. CI fetches the pinned commit and runs `--check` on every pull request.

Run `npm ci` and `npm test`. The tests install a packed tarball in a clean OpenCode server with a scripted local model.
