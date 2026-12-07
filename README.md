# pstack for OpenCode

Run [Cursor's pstack skills and playbooks](https://github.com/cursor/plugins/tree/main/pstack) in OpenCode V2. The plugin registers the skills and agents. The [OpenCode adapter](./docs/harness/opencode.md) maps the shared Cursor instructions.

## Install

Add the package to `plugins` in your `opencode.json` or `opencode.jsonc`. Pin the published version you want.

```jsonc
{
  "plugins": ["@justjoshn/opencode-pstack"]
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

The plugin registers [`pstack/poteto-agent`](./agents/poteto-agent.md) for delegated work and [`pstack/comment-sicko`](./agents/comment-sicko.md) for comment review. Neither agent pins a model. The reviewer reads the scoped diff and reports findings. The parent applies accepted changes.

Read the [setup guide](./docs/guide/01-setup.md) for the model rule and [the shared guide](./docs/guide/README.md) for workflow examples. Some workflows use optional tooling such as `control-cli`, `control-ui`, or `deslop`. The [adapter](./docs/harness/opencode.md#cursor-only-features) explains how to handle missing tooling.

## Source and tests

The bundled skills and shared guide are a snapshot of the verified hybrid's generated OpenCode tree, based on [`cursor/plugins` at `dc596cc`](https://github.com/cursor/plugins/tree/dc596cc050ee187d0a3d67360e764e4c8238f543). The npm entry point, agent IDs, model setup, and report-only comment workflow are specific to this repo.

Run `npm ci` and `npm test`. The tests install a packed tarball in a clean OpenCode server with a scripted local model.
