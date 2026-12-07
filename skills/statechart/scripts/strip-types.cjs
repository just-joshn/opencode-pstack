const { readFileSync } = require("node:fs");
const { registerHooks, stripTypeScriptTypes } = require("node:module");
const { pathToFileURL } = require("node:url");

const scripts = new URL(".", pathToFileURL(__filename)).href;
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(scripts) || !url.endsWith(".ts")) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")),
    };
  },
});
