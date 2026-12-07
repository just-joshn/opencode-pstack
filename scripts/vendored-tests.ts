/**
 * Each suite gets its own TMPDIR, removed with its copy, because some upstream tests leave temporary folders behind.
 * It is a canonical path: on macOS `os.tmpdir()` sits behind the `/var` symlink, and the statechart launcher test
 * builds a relative symlink that only resolves from the canonical folder.
 */
import { spawn } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSC = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
type Command = readonly [string, ...string[]];
/** A command that runs with the suite's pinned Node first on PATH. */
interface PinnedNode {
  readonly pinnedNode: Command;
}

interface Suite {
  readonly name: string;
  readonly source: string;
  readonly cwd: string;
  readonly lockfile?: string;
  /** A checked-in `package.json` and `package-lock.json` whose bin is the Node the pinned commands use. */
  readonly nodeToolchain?: {
    readonly directory: string;
    readonly version: string;
  };
  readonly commands: readonly (Command | PinnedNode)[];
}

const LOCKS = path.join(ROOT, "scripts", "locks");

const SUITES: readonly Suite[] = [
  {
    name: "watch-pr",
    source: "plugins/pstack/skills/poteto-mode/scripts",
    cwd: ".",
    commands: [
      ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
      ["bun", "audit", "--audit-level=low"],
      ["bun", "run", "typecheck"],
      ["bun", "test", "watch-pr"],
    ],
  },
  // Its tests read the skill's references, so the whole skill is copied.
  {
    name: "statechart",
    source: "plugins/pstack/skills/statechart",
    cwd: "scripts",
    lockfile: "scripts/locks/statechart/package-lock.json",
    commands: [
      ["npm", "ci", "--ignore-scripts"],
      ["npm", "audit", "--audit-level=low"],
      [
        process.execPath,
        TSC,
        "--project",
        "tsconfig.json",
        "--typeRoots",
        path.join(ROOT, "node_modules", "@types"),
      ],
      // Node 26.14.0 prints an extra ESM source line when a view throws null.
      // Run upstream's unchanged test command with the last unaffected Node release.
      {
        pinnedNode: [
          "sh",
          "-c",
          'test "$(node --version)" = "v$STATECHART_NODE_VERSION" && node --version && npm test --ignore-scripts',
        ],
      },
    ],
    nodeToolchain: { directory: "statechart-node", version: "26.13.1" },
  },
];

const isPinned = (step: Command | PinnedNode): step is PinnedNode =>
  "pinnedNode" in step;

/** Installs the checked-in toolchain lock, which carries each tarball's integrity, and returns its bin folder. */
async function installToolchain(
  directory: string,
  work: string,
  env: NodeJS.ProcessEnv,
) {
  const toolchain = path.join(work, "toolchain");
  await mkdir(toolchain);
  for (const file of ["package.json", "package-lock.json"])
    await copyFile(
      path.join(LOCKS, directory, file),
      path.join(toolchain, file),
    );
  const code = await exec(["npm", "ci", "--ignore-scripts"], toolchain, env);
  if (code !== 0) throw new Error(`npm ci failed for ${directory}`);
  return path.join(toolchain, "node_modules", ".bin");
}

function exec(
  [command, ...args]: Command,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve(code ?? 1);
    });
  });
}

async function main() {
  const temp = await realpath(tmpdir());
  const results: { name: string; code: number }[] = [];
  for (const suite of SUITES) {
    const work = await mkdtemp(path.join(temp, `oc-pstack-${suite.name}-`));
    const copy = path.join(work, "suite");
    const tmp = path.join(work, "tmp");
    const env = { ...process.env, TMPDIR: tmp };
    try {
      await mkdir(tmp);
      await cp(path.join(ROOT, suite.source), copy, {
        recursive: true,
        filter: (source) => !source.split(path.sep).includes("node_modules"),
      });
      const cwd = path.join(copy, suite.cwd);
      if (suite.lockfile !== undefined) {
        await copyFile(
          path.join(ROOT, suite.lockfile),
          path.join(cwd, "package-lock.json"),
        );
      }
      const pinned =
        suite.nodeToolchain === undefined
          ? undefined
          : {
              ...env,
              PATH: `${await installToolchain(suite.nodeToolchain.directory, work, env)}${path.delimiter}${process.env["PATH"] ?? ""}`,
              STATECHART_NODE_VERSION: suite.nodeToolchain.version,
            };
      let code = 0;
      for (const step of suite.commands) {
        const command = isPinned(step) ? step.pinnedNode : step;
        const stepEnv = isPinned(step) ? pinned : env;
        if (stepEnv === undefined)
          throw new Error(`${suite.name} has no Node toolchain`);
        console.log(`\n== ${suite.name}: ${command.join(" ")}`);
        code = await exec(command, cwd, stepEnv);
        if (code !== 0) break;
      }
      results.push({ name: suite.name, code });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  console.log("");
  for (const result of results)
    console.log(
      `${result.code === 0 ? "pass" : "FAIL"} ${result.name} (exit ${String(result.code)})`,
    );
  process.exit(results.every((result) => result.code === 0) ? 0 : 1);
}

if (import.meta.main) await main();
