import { test } from "node:test";
import { expect } from "expect";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import manifest from "../../plugins/pstack/package.json" with { type: "json" };
import revisions from "../../upstream/revisions.json" with { type: "json" };
import { DEFAULTS, DEFAULTS_VERSION } from "../../plugins/pstack/src/models.ts";
import { PACKAGE_ROOT as PLUGIN, REPO_ROOT } from "../paths.ts";

const UPSTREAM = path.join(REPO_ROOT, "upstream", "snapshot", "pstack");
const BUNDLED = ["control-ui", "control-cli", "deslop"];
const PORT_OWNED = ["create-skill"];

const directories = async (root: string) =>
  (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
const names = async (root: string) =>
  (await readdir(root)).map((file) => path.basename(file, ".md")).toSorted();

await test("the package layout, ID and manifest", async () => {
  expect(manifest.name).toBe("@justjoshn/opencode-pstack");
  expect(manifest.license).toBe("MIT");
  expect(manifest.exports["."]).toBe("./index.ts");
  expect(manifest.exports["./tui"]).toBe("./tui.ts");
  expect(manifest.description).toContain(
    `pstack ${revisions.upstream.components.pstack.version}`,
  );
  const entries = new Set(await readdir(PLUGIN));
  for (const entry of [
    "package.json",
    "index.ts",
    "skills",
    "agents",
    "commands",
    "automations",
    "src",
    "LICENSE",
    "LICENSES",
  ])
    expect(entries.has(entry)).toBe(true);
  expect(await readFile(path.join(PLUGIN, "index.ts"), "utf8")).toContain(
    'Plugin.define({ id: "pstack", setup })',
  );
});

await test("the package ships every upstream pstack skill, the bundled Team Kit skills and the create-skill replacement", async () => {
  expect(await directories(path.join(PLUGIN, "skills"))).toEqual(
    [
      ...(await directories(path.join(UPSTREAM, "skills"))),
      ...BUNDLED,
      ...PORT_OWNED,
    ].toSorted(),
  );
});

await test("every upstream skill that is not a principle leaf, and deslop, has a same-session command", async () => {
  const upstream = (await directories(path.join(UPSTREAM, "skills"))).filter(
    (name) => !name.startsWith("principle-"),
  );
  expect(await names(path.join(PLUGIN, "commands"))).toEqual(
    [...upstream, "deslop"].toSorted(),
  );
});

await test("the package ships upstream's agents", async () => {
  expect(await names(path.join(PLUGIN, "agents"))).toEqual(
    await names(path.join(UPSTREAM, "agents")),
  );
});

await test("the default roles are upstream setup-pstack's step 5 table", async () => {
  const skill = await readFile(
    path.join(UPSTREAM, "skills", "setup-pstack", "SKILL.md"),
    "utf8",
  );
  const start = skill.indexOf("# budget: large (xhigh)\n");
  const table = skill.slice(start, skill.indexOf("```", start));
  const rows: Record<string, string[]> = {};
  for (const [, role, values] of table.matchAll(/^([a-z][a-z ,-]+): (.+)$/gm))
    if (role !== undefined && values !== undefined)
      rows[role] = values.split(", ");
  expect(rows).toEqual(DEFAULTS);
  expect(skill).toContain(`# defaults: ${String(DEFAULTS_VERSION)}`);
});
