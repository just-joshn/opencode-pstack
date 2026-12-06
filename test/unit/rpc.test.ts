/**
 * The public RPC contract. OpenCode's plugin guide asks a package to export `./rpc` so that other plugins and clients
 * can import the contract without loading the implementation.
 */
import { test } from "node:test";
import { expect } from "expect";
import assert from "node:assert/strict";
import path from "node:path";
import manifest from "../../plugins/pstack/package.json" with { type: "json" };
import revisions from "../../upstream/revisions.json" with { type: "json" };
import {
  PstackRpc,
  release,
  UPSTREAM_REVISION,
} from "../../plugins/pstack/src/rpc.js";
import { PACKAGE_ROOT as ROOT } from "../paths.ts";
import { capture } from "../process.ts";

async function packageModules(specifier: string) {
  const script = `
    import { registerHooks } from "node:module";
    import { fileURLToPath, pathToFileURL } from "node:url";
    const loaded = new Set();
    registerHooks({
      load(url, context, nextLoad) {
        if (url.startsWith("file:")) loaded.add(fileURLToPath(url));
        return nextLoad(url, context);
      }
    });
    await import(pathToFileURL(process.argv[1]).href);
    console.log(JSON.stringify([...loaded]));
  `;
  const { code, stderr, stdout } = await capture(
    [process.execPath, "--input-type=module", "-e", script, specifier],
    { cwd: ROOT },
  );
  assert.equal(code, 0, stderr);
  const loaded: unknown = JSON.parse(stdout);
  if (!Array.isArray(loaded))
    throw new Error(`Expected a module list, got ${stdout}`);
  return loaded
    .filter(
      (file): file is string =>
        typeof file === "string" && file.startsWith(`${ROOT}${path.sep}`),
    )
    .map((file) => path.relative(ROOT, file))
    .filter((file) => !file.startsWith(`node_modules${path.sep}`))
    .toSorted();
}

await test("importing the ./rpc export evaluates only the contract, its schema, and the package manifest", async () => {
  const entry = manifest.exports["./rpc"];
  expect(entry).toBe("./src/rpc.js");
  expect(await packageModules(path.join(ROOT, entry))).toEqual([
    "package.json",
    path.join("src", "rpc-schema.json"),
    path.join("src", "rpc.js"),
  ]);
});

await test("the contract reports the package version, the pinned upstream revision and the worker protocol", () => {
  expect(manifest.name).toBe("@justjoshn/opencode-pstack");
  expect(PstackRpc.id).toBe("pstack");
  expect(UPSTREAM_REVISION).toBe(revisions.upstream.commit);
  expect(manifest.description).toContain(
    `pstack ${revisions.upstream.components.pstack.version}`,
  );
  expect(release).toEqual({
    version: manifest.version,
    upstream: UPSTREAM_REVISION,
    workerProtocol: 2,
  });
});
