import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import manifest from "../../plugins/pstack/package.json" with { type: "json" };
import { PACKAGE_ROOT } from "../paths.ts";

const dependencies: ReadonlyMap<string, readonly string[]> = new Map([
  ["package.json", []],
  ["src/node-webcrypto.d.ts", []],
  ["src/rpc-schema.json", []],
  ["src/rpc.d.ts", ["src/rpc-schema.json"]],
  ["src/rpc.js", ["package.json", "src/rpc-schema.json"]],
  ["src/values.ts", []],
  ["src/paths.ts", ["src/values.ts"]],
  ["src/forge.ts", ["src/values.ts"]],
  ["src/tui-status.ts", ["src/values.ts"]],
  ["src/host-session.ts", []],
  ["src/webhooks.ts", ["src/host-session.ts"]],
  ["src/models.ts", ["src/host-session.ts", "src/paths.ts", "src/values.ts"]],
  [
    "src/run-state.ts",
    ["src/forge.ts", "src/host-session.ts", "src/rpc.js", "src/values.ts"],
  ],
  [
    "src/authorization.ts",
    [
      "src/host-session.ts",
      "src/paths.ts",
      "src/run-state.ts",
      "src/values.ts",
    ],
  ],
  [
    "src/continuation.ts",
    ["src/host-session.ts", "src/run-state.ts", "src/values.ts"],
  ],
  [
    "src/resources.ts",
    ["src/host-session.ts", "src/models.ts", "src/paths.ts", "src/values.ts"],
  ],
  [
    "src/mode.ts",
    [
      "src/host-session.ts",
      "src/models.ts",
      "src/resources.ts",
      "src/run-state.ts",
      "src/values.ts",
    ],
  ],
  ["src/role-agents.ts", ["src/host-session.ts", "src/models.ts"]],
  [
    "src/workers.ts",
    [
      "src/authorization.ts",
      "src/host-session.ts",
      "src/models.ts",
      "src/paths.ts",
      "src/role-agents.ts",
      "src/rpc.js",
      "src/run-state.ts",
      "src/values.ts",
    ],
  ],
  [
    "src/history.ts",
    [
      "src/host-session.ts",
      "src/paths.ts",
      "src/run-state.ts",
      "src/values.ts",
      "src/workers.ts",
    ],
  ],
  ["tui.ts", ["src/rpc.js", "src/tui-status.ts", "src/values.ts"]],
  ["gui.ts", ["src/rpc.js", "src/tui-status.ts", "src/values.ts"]],
  [
    "index.ts",
    [
      "src/authorization.ts",
      "src/continuation.ts",
      "src/history.ts",
      "src/host-session.ts",
      "src/mode.ts",
      "src/models.ts",
      "src/resources.ts",
      "src/role-agents.ts",
      "src/rpc.js",
      "src/run-state.ts",
      "src/values.ts",
      "src/webhooks.ts",
      "src/workers.ts",
    ],
  ],
]);

function imports(name: string, source: string): Set<string> {
  const specifiers = new Set<string>();
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  function add(node: ts.Node | undefined) {
    assert(
      node && ts.isStringLiteralLike(node),
      `${name}: use a literal module specifier`,
    );
    specifiers.add(node.text);
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      add(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      add(node.arguments[0]);
    } else {
      assert(!ts.isImportEqualsDeclaration(node), `${name}: use ESM imports`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return specifiers;
}

await test("plugin modules use only declared interfaces in dependency order", async () => {
  const sources = await readdir(path.join(PACKAGE_ROOT, "src"), {
    recursive: true,
    withFileTypes: true,
  });
  assert.deepEqual(
    [
      "index.ts",
      "gui.ts",
      "package.json",
      "tui.ts",
      ...sources
        .filter((entry) => entry.isFile())
        .map((entry) =>
          path
            .relative(PACKAGE_ROOT, path.join(entry.parentPath, entry.name))
            .split(path.sep)
            .join("/"),
        ),
    ].sort(),
    [...dependencies.keys()].sort(),
  );
  const declaredPackages = Object.keys(manifest.dependencies).sort();
  const usedPackages = new Set<string>();
  const earlierModules = new Set<string>();
  for (const [name, allowed] of dependencies) {
    for (const target of allowed) {
      assert(
        earlierModules.has(target),
        `${name}: ${target} must be an earlier module`,
      );
    }
    if (!name.endsWith(".json")) {
      const source = await readFile(path.join(PACKAGE_ROOT, name), "utf8");
      for (const specifier of imports(name, source)) {
        if (name === "gui.ts" && specifier === "solid-js") continue;
        assert(
          specifier !== "node:module",
          `${name}: use ESM imports without a custom loader`,
        );
        if (specifier.startsWith(".")) {
          const target = path.posix.join(path.posix.dirname(name), specifier);
          assert(
            allowed.includes(target),
            `${name} cannot import ${specifier}`,
          );
        } else if (!specifier.startsWith("node:") || !isBuiltin(specifier)) {
          const parts = specifier.split("/");
          const packageName = parts
            .slice(0, specifier.startsWith("@") ? 2 : 1)
            .join("/");
          assert(
            declaredPackages.includes(packageName),
            `${name}: undeclared package ${specifier}`,
          );
          usedPackages.add(packageName);
        }
      }
    }
    earlierModules.add(name);
  }
  assert.deepEqual([...usedPackages].sort(), declaredPackages);
});
