import assert from "node:assert/strict";
import {
  after as afterAll,
  before as beforeAll,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import manifest from "../../plugins/pstack/package.json" with { type: "json" };
import {
  at,
  call,
  enablePersistentMode,
  eventually,
  PACKAGE_ROOT,
  promptAndReadToolCalls,
  promptAndWait,
  REPO_ROOT,
  run,
  type Server,
  startServer,
  toolCalls,
} from "./harness.ts";

const PINNED = {
  "@opencode/ai": "2.4.3",
  "@opencode/client": "2.4.3",
  "@opencode/plugin": "2.4.3",
  "@opencode/schema": "2.4.3",
  effect: "4.1.0",
};

let work: string;
let tarball: string;
let installed: string;
let server: Server | undefined;

const toolPath = [
  path.join(REPO_ROOT, "node_modules", ".bin"),
  process.env["PATH"] ?? "",
]
  .filter(Boolean)
  .join(path.delimiter);
const env = () => ({
  PATH: toolPath,
  HOME: process.env["HOME"] ?? "",
});

await describe("package", async () => {
  beforeAll(
    async () => {
      work = await mkdtemp(
        path.join(await realpath(tmpdir()), "oc-pstack-pkg-"),
      );
      const releaseTarball = process.env["PSTACK_TEST_TARBALL"];
      if (releaseTarball !== undefined) {
        tarball = await realpath(releaseTarball);
      } else {
        await run(
          "npm",
          ["pack", "--pack-destination", work, "--quiet", "--ignore-scripts"],
          PACKAGE_ROOT,
          env(),
        );
        const artifact = (await readdir(work)).find((name) =>
          name.endsWith(".tgz"),
        );
        if (artifact === undefined)
          throw new Error("npm pack produced no tarball");
        tarball = path.join(work, artifact);
      }
      const app = path.join(work, "app");
      await mkdir(app);
      await writeFile(
        path.join(app, "package.json"),
        JSON.stringify({ name: "consumer", private: true, type: "module" }),
      );
      await run(
        "npm",
        ["install", "--ignore-scripts", "--strict-peer-deps", tarball],
        app,
        env(),
      );
      installed = await realpath(
        path.join(app, "node_modules", "@justjoshn", "opencode-pstack"),
      );
    },
    { timeout: 300_000 },
  );

  afterAll(async () => {
    await server?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  await test(
    "the tarball ships the plugin, the vendored resources, the commands, the licenses, and the release docs",
    { timeout: 60_000 },
    async () => {
      const listing = (await run("tar", ["-tzf", tarball], work, env()))
        .split("\n")
        .map((line) => line.replace(/^package\//, ""));
      const top = new Set(listing.map((file) => file.split("/")[0]));
      expect([...top].toSorted()).toEqual(
        [
          "CHANGELOG.md",
          "CONFORMANCE.md",
          "LICENSE",
          "LICENSES",
          "README.md",
          "agents",
          "assets",
          "automations",
          "bundle",
          "commands",
          "docs",
          "index.ts",
          "package.json",
          "skills",
          "src",
          "tui.ts",
        ].toSorted(),
      );
      expect(listing.some((file) => file.includes("node_modules/"))).toBe(
        false,
      );
      expect(listing).toContain("skills/poteto-mode/SKILL.md");
      expect(listing).toContain("commands/poteto-mode.md");
      expect(listing).toContain("skills/create-skill/SKILL.md");
      expect(listing).toContain("skills/create-skill/validate.ts");
      expect(listing).toContain("skills/poteto-mode/scripts/bun.lock");
      expect(listing).toContain("skills/poteto-mode/scripts/package.json");
      expect(listing).toContain("skills/poteto-mode/scripts/bootstrap.ts");
      expect(listing).toContain("LICENSES/pstack/LICENSE");
      expect(listing).toContain("LICENSES/cursor-team-kit/LICENSE");
      for (const file of ["README.md", "CONFORMANCE.md"]) {
        const text = await readFile(path.join(installed, file), "utf8");
        for (const [, href] of text.matchAll(
          /\]\((\.\.?\/[^)#]+)(?:#[^)]*)?\)/g,
        )) {
          if (href === undefined) continue;
          const target = path.posix.normalize(href).replace(/\/$/, "");
          assert.ok(
            listing.some(
              (entry) => entry === target || entry.startsWith(`${target}/`),
            ),
            `${file} links to an absent package path: ${href}`,
          );
        }
      }
    },
  );

  await test(
    "the packed watch-pr entry point bootstraps from its lock and exposes the pinned flags",
    { timeout: 60_000 },
    async () => {
      const watcher = path.join(
        installed,
        "skills",
        "poteto-mode",
        "scripts",
        "watch-pr",
        "watch-pr",
      );
      const help = await run("bun", [watcher, "--help"], work, env());
      for (const option of [
        "--status-only",
        "--queued-stack",
        "--stack-prs",
        "--max-query-errors",
      ])
        expect(help).toContain(option);
    },
  );

  await test(
    "the installed package resolves the pinned OpenCode 2.4.3 packages, and the CLI is 2.4.3",
    { timeout: 60_000 },
    async () => {
      const app = path.join(work, "app");
      for (const [name, version] of Object.entries(PINNED)) {
        const manifest: unknown = JSON.parse(
          await readFile(
            path.join(app, "node_modules", name, "package.json"),
            "utf8",
          ),
        );
        expect(manifest).toHaveProperty("version", version);
      }
      expect(await run("opencode", ["--version"], work, env())).toContain(
        "2.4.3",
      );
    },
  );

  await test(
    "TypeScript recognizes the installed RPC methods without allowJs",
    { timeout: 60_000 },
    async () => {
      const app = path.join(work, "app");
      await writeFile(
        path.join(app, "consumer.mts"),
        `
          import { OpenCode } from "@opencode/client";
          import { PstackRpc } from "@justjoshn/opencode-pstack/rpc";
          const rpc = OpenCode.make({ baseUrl: "http://127.0.0.1:4096" }).rpc(PstackRpc);
          const identity: unknown = await rpc.identity({});
          // @ts-expect-error The installed contract exposes only declared methods.
          await rpc.undefinedMethod({});
        `,
      );
      await run(
        process.execPath,
        [
          path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"),
          "--ignoreConfig",
          "--strict",
          "--noEmit",
          "--target",
          "es2025",
          "--module",
          "nodenext",
          "consumer.mts",
        ],
        app,
        env(),
      );
    },
  );

  await test("the installed npm package publishes the server, RPC and TUI interfaces only", async () => {
    await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict";
          import { PstackRpc, release } from "@justjoshn/opencode-pstack/rpc";
          assert.equal(PstackRpc.id, "pstack");
          assert.equal(release.version, process.argv[1]);
          assert.match(import.meta.resolve("@justjoshn/opencode-pstack"), /\\/index\\.ts$/);
          assert.match(import.meta.resolve("@justjoshn/opencode-pstack/tui"), /\\/tui\\.ts$/);
          await assert.rejects(
            import("@justjoshn/opencode-pstack/src/run-state.ts"),
            { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
          );
        `,
        manifest.version,
      ],
      path.join(work, "app"),
      env(),
    );
  });

  await test(
    "OpenCode loads the installed copy, registers its skills from there, and runs its tools",
    { timeout: 120_000 },
    async () => {
      const running = await startServer({
        plugin: installed,
        env: () => ({ PATH: toolPath }),
      });
      server = running;
      const plugin = await eventually(async () =>
        (await running.client.plugin.list(at(running))).data.find(
          (entry) => entry.id === "pstack",
        ),
      );
      expect(plugin.state).toEqual({ status: "active" });
      expect(plugin.features.gui).toBe(true);
      const served = await running.client.plugin.gui({
        ...at(running),
        id: "pstack",
      });
      expect(served.data.code).toBe(
        await readFile(
          path.join(installed, "bundle", "gui-experimental.cjs"),
          "utf8",
        ),
      );
      const skill = (await running.client.skill.list(at(running))).data.find(
        (entry) => entry.id === "poteto-mode",
      );
      expect(skill?.path).toBe(
        path.join(installed, "skills", "poteto-mode", "SKILL.md"),
      );
      expect(skill?.autoinvoke).toBe(false);

      const session = await running.client.session.create({
        ...at(running),
        title: "installed",
      });
      const [detect] = await promptAndReadToolCalls(
        running,
        session.id,
        "pstack_models",
        { action: "detect" },
      );
      expect(detect?.state.status).toBe("completed");
      await promptAndWait(
        running,
        session.id,
        call("skill", { id: "poteto-mode" }),
      );
      const [loaded] = await toolCalls(running, session.id, "skill");
      expect(loaded?.state.status).toBe("completed");
      expect(loaded?.state.metadata?.["directory"]).toBe(
        path.join(installed, "skills", "poteto-mode"),
      );

      await enablePersistentMode(running, session.id);
      const entry = await eventually(async () =>
        (
          await running.client.experimental.session.instructions.entry.list({
            sessionID: session.id,
          })
        ).find((item) => item.key === "pstack-mode"),
      );
      const value = entry.value;
      if (typeof value !== "string")
        throw new Error("the mode entry is not text");
      expect(value).toContain("load the `poteto-mode` skill by ID");

      const rpcResult = await run(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
            import assert from "node:assert/strict";
            import { OpenCode } from "@opencode/client";
            import { PstackRpc, release } from "@justjoshn/opencode-pstack/rpc";

            const client = OpenCode.make({
              baseUrl: process.env.TEST_SERVER_URL,
              headers: { authorization: process.env.TEST_SERVER_AUTH },
            });
            const rpc = client.rpc(PstackRpc);
            const at = { location: { directory: process.env.TEST_DIRECTORY } };
            const identity = await rpc.identity({}, at);
            assert.equal(identity.version, release.version);
            assert.equal(identity.upstream, release.upstream);
            assert.equal(identity.workerProtocol, release.workerProtocol);
            const status = await rpc.status({ sessionID: process.env.TEST_SESSION_ID }, at);
            assert.equal(status.mode.mode, "persistent");
            await assert.rejects(rpc.status({}, at), { type: "rpc.invalid_input" });
            console.log("Installed RPC verified");
          `,
        ],
        path.join(work, "app"),
        {
          ...env(),
          TEST_SERVER_URL: running.baseUrl,
          TEST_SERVER_AUTH: `Basic ${btoa(`opencode:${running.password}`)}`,
          TEST_DIRECTORY: running.project,
          TEST_SESSION_ID: session.id,
        },
      );
      expect(rpcResult).toBe("Installed RPC verified");
    },
  );

  await test(
    "the shipped authoring adapter checks metadata, supporting files, and cross-skill links",
    { timeout: 60_000 },
    async () => {
      const skills = path.join(work, ".opencode", "skills");
      const author = path.join(skills, "new-skill");
      const other = path.join(skills, "existing");
      await mkdir(author, { recursive: true });
      await mkdir(other, { recursive: true });
      await writeFile(path.join(other, "SKILL.md"), "# Existing\n");
      await writeFile(path.join(author, "notes.md"), "Reference\n");
      const file = path.join(author, "SKILL.md");
      const script = path.join(
        installed,
        "skills",
        "create-skill",
        "validate.ts",
      );
      await writeFile(
        file,
        "---\nname: New skill\ndescription: Use for an audit\n---\n[notes](notes.md) and [existing](../existing/SKILL.md)\n",
      );
      expect(await run("bun", [script, file], work, env())).toContain(
        "Validated",
      );
      await writeFile(
        file,
        "---\nname: New skill\n---\n[notes](missing.md) and [existing](../wrong/SKILL.md)\n",
      );
      await expect(run("bun", [script, file], work, env())).rejects.toThrow(
        /description[\s\S]*missing\.md[\s\S]*\.\.\/wrong\/SKILL\.md/,
      );
      await mkdir(path.join(author, "references"));
      await writeFile(
        path.join(author, "references", "notes.md"),
        "Reference\n",
      );
      await writeFile(
        file,
        "---\nname: New skill\ndescription: Use for an audit\n---\nRead `references/notes.md`, then load the **existing** skill and the **poteto-mode** skill.\n",
      );
      expect(await run("bun", [script, file], work, env())).toContain(
        "Validated",
      );
      const extra = path.join(work, "extra-skills");
      await mkdir(path.join(extra, "shared"), { recursive: true });
      await writeFile(path.join(extra, "shared", "SKILL.md"), "# Shared\n");
      await writeFile(
        file,
        "---\nname: New skill\ndescription: Use for an audit\n---\nRead `references/notes.md`, then load the **existing** skill, the **poteto-mode** skill, and the **shared** skill.\n",
      );
      await expect(run("bun", [script, file], work, env())).rejects.toThrow(
        /Named skill is not registered beside this one: shared/,
      );
      expect(await run("bun", [script, file, extra], work, env())).toContain(
        "Validated",
      );
      expect(
        await run("bun", [script, file, "extra-skills"], work, env()),
      ).toContain("Validated");
      await writeFile(
        file,
        "---\nname: New skill\ndescription: Use for an audit\n---\nRead `references/gone.md`, then load the `absent` skill.\n",
      );
      await expect(
        run("bun", [script, file, extra], work, env()),
      ).rejects.toThrow(
        /Supporting path does not exist: references\/gone\.md[\s\S]*Named skill is not registered beside this one: absent/,
      );
    },
  );
});
