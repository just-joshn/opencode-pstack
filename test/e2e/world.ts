/**
 * One private world per end-to-end scenario: the packed package installed from its tarball, a clone of the disposable
 * GitHub repository, OpenCode running as that world's own background service, and a role file that puts each pstack
 * role on the selected live test model.
 *
 * GitHub access is confined to the disposable repository: git gets a credential helper scoped to its URL, and `gh` is
 * a wrapper (`gh-confined.ts`) that runs the real gh with the operator's keyring login. No token is ever in the
 * model's environment. Permission rules keep the model's tools out of the operator's real home folder.
 */
import { rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import {
  EFFORTS,
  type Effort,
  renderRoleFile,
  roleFilePath,
  ROLES,
  writeRoleFile,
} from "../../plugins/pstack/src/models.ts";
import {
  PACKAGE_ROOT,
  REPO_ROOT,
  run,
  type Server,
  startServer,
} from "../integration/harness.ts";
import { admitPlaybookModel, E2E_MODEL, playbookModel } from "./model.ts";

export const E2E_REPO = process.env["OC_PSTACK_E2E_GITHUB_REPO"] ?? "";
export { E2E_MODEL };

let installed: Promise<string> | undefined;
let installFolder: string | undefined;

export function installedPackage() {
  installed ??= (async () => {
    const work = await realpath(
      await mkdtemp(path.join(tmpdir(), "oc-pstack-e2e-pkg-")),
    );
    installFolder = work;
    process.on("exit", () => {
      rmSync(work, { recursive: true, force: true });
    });
    const home = path.join(work, "home");
    await mkdir(home);
    const env = {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      npm_config_cache: path.join(work, "cache"),
    };
    await run(
      "npm",
      ["pack", "--pack-destination", work, "--quiet", "--ignore-scripts"],
      PACKAGE_ROOT,
      env,
    );
    const tarballName = (await readdir(work)).find((name) =>
      name.endsWith(".tgz"),
    );
    if (tarballName === undefined)
      throw new Error("npm pack did not produce a tarball.");
    const tarball = path.join(work, tarballName);
    const app = path.join(work, "app");
    await mkdir(app);
    await writeFile(
      path.join(app, "package.json"),
      JSON.stringify({ name: "e2e-consumer", private: true, type: "module" }),
    );
    await run(
      "npm",
      ["install", "--ignore-scripts", "--strict-peer-deps", tarball],
      app,
      env,
    );
    return realpath(
      path.join(app, "node_modules", "@justjoshn", "opencode-pstack"),
    );
  })();
  return installed;
}

export async function disposeInstalledPackage() {
  if (installFolder !== undefined)
    await rm(installFolder, { recursive: true, force: true });
  installFolder = undefined;
  installed = undefined;
}

function e2eRoles(variants: readonly string[]): Record<string, string[]> {
  const model = playbookModel();
  const base = `${model.providerID}/${model.id}`;
  const ref = (level: Effort) => {
    if (variants.length === 0) return base;
    const offered = EFFORTS.slice(0, EFFORTS.indexOf(level) + 1).findLast(
      (effort) => variants.includes(effort),
    );
    if (!offered)
      throw new Error(
        `${base} has no variant at or below ${level} for the playbook fixture.`,
      );
    return `${base}#${offered}`;
  };
  return Object.fromEntries(
    ROLES.map((role) => [
      role,
      role === "arena runners" || role === "interrogate reviewers"
        ? [ref("low"), ref("medium"), ref("high")]
        : role === "arena cross-judge pool"
          ? [ref("high"), ref("medium")]
          : role === "swarm workers"
            ? [ref("low")]
            : [ref("medium")],
    ]),
  );
}

async function confinedGitHub(root: string) {
  const bin = path.join(root, "bin");
  await mkdir(bin, { recursive: true });
  const realGh = await realpath(
    await run("/bin/sh", ["-c", "command -v gh"], root, {
      PATH: process.env["PATH"] ?? "",
    }),
  );
  const realHome = await realpath(userInfo().homedir);
  const ghConfig =
    process.env["GH_CONFIG_DIR"] ?? path.join(realHome, ".config", "gh");
  const wrapper = path.join(bin, "gh");
  await writeFile(
    wrapper,
    [
      "#!/bin/sh",
      `OC_PSTACK_E2E_REPO=${JSON.stringify(E2E_REPO)} OC_PSTACK_E2E_REAL_GH=${JSON.stringify(realGh)} OC_PSTACK_E2E_GH_CONFIG=${JSON.stringify(ghConfig)} OC_PSTACK_E2E_REAL_HOME=${JSON.stringify(realHome)} \\`,
      `  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(REPO_ROOT, "test", "e2e", "gh-confined.ts"))} "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(wrapper, 0o755);
  await writeFile(path.join(bin, "origin"), "#!/bin/sh\nexit 127\n", {
    mode: 0o755,
  });
  const helper = path.join(bin, "git-credential-e2e");
  // The keyring item is found only under the operator's real HOME, so the real gh alone runs with it.
  await writeFile(
    helper,
    `#!/bin/sh\nunset GITHUB_TOKEN GH_TOKEN\nHOME=${JSON.stringify(realHome)} GH_CONFIG_DIR=${JSON.stringify(ghConfig)} exec ${JSON.stringify(realGh)} auth git-credential "$@"\n`,
  );
  await chmod(helper, 0o755);
  return { bin, realGh, ghConfig, helper };
}

/**
 * Rules that keep a model's tools out of the operator's own files: credentials, configs and other projects. They bind
 * the read, edit and write tools, and shell commands whose directories OpenCode's scanner infers. Inference from shell
 * text is best effort (a plain `cat <file>` slips past it), so the world also keeps every token out of the model's
 * environment and confines gh and git to the disposable repository.
 */
export function confinementPermissions(realHome: string) {
  return [
    { action: "external_directory", resource: `${realHome}/*`, effect: "deny" },
    {
      action: "external_directory",
      resource: `${realHome}/**`,
      effect: "deny",
    },
    { action: "read", resource: `${realHome}/**`, effect: "deny" },
    { action: "edit", resource: `${realHome}/**`, effect: "deny" },
    { action: "shell", resource: "security *", effect: "deny" },
    { action: "shell", resource: "gh auth", effect: "deny" },
    { action: "shell", resource: "gh auth *", effect: "deny" },
  ];
}

export interface WorldOptions {
  readonly projectFiles?: Record<string, string>;
  readonly permissions?: readonly Record<string, unknown>[];
  readonly config?: Record<string, unknown>;
  readonly env?: (root: string) => Record<string, string>;
  readonly roles?: Record<string, string[]>;
  readonly remote?: boolean;
}

export interface World extends Server {
  readonly installed: string;
  readonly host?: Server;
}

export async function startWorld(options: WorldOptions = {}): Promise<World> {
  if (!E2E_REPO)
    throw new Error(
      "Set OC_PSTACK_E2E_GITHUB_REPO to the disposable repository (owner/name).",
    );
  const plugin = await installedPackage();
  const realHome = await realpath(userInfo().homedir);
  const url = `https://github.com/${E2E_REPO}`;
  const start = (
    pluginConfig: unknown,
    projectFiles?: Record<string, string>,
  ) =>
    startServer({
      model: E2E_MODEL,
      service: true,
      plugin: pluginConfig,
      clone: `${url}.git`,
      ...(projectFiles ? { projectFiles } : {}),
      gitconfig: (root) => {
        const helper = path.join(root, "bin", "git-credential-e2e");
        return [
          "[user]",
          "\tname = oc-pstack e2e",
          "\temail = e2e@example.invalid",
          "[credential]",
          "\tuseHttpPath = true",
          ...[url, `${url}.git`].flatMap((entry) => [
            `[credential "${entry}"]`,
            "\thelper =",
            `\thelper = !${helper}`,
          ]),
          "",
        ].join("\n");
      },
      env: (root) => ({
        PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
        ...options.env?.(root),
      }),
      config: {
        permissions: [
          ...confinementPermissions(realHome),
          ...(options.permissions ?? []),
        ],
        ...options.config,
      },
      // The confinement files must exist before the clone, which already uses the scoped credential helper.
      prepare: async (root) => {
        await confinedGitHub(root);
      },
    });
  const configureRoles = async (server: Server) => {
    const info = await admitPlaybookModel(server);
    const roles =
      options.roles ?? e2eRoles(info.variants.map((variant) => variant.id));
    await writeRoleFile(
      roleFilePath(server.env),
      renderRoleFile("small", roles),
      new AbortController().signal,
    );
  };
  let host: Server | undefined;
  let server: Server | undefined;
  try {
    if (options.remote === true) {
      host = await start({ package: plugin, options: { subagent_depth: 2 } });
      await configureRoles(host);
    }
    const config = host
      ? {
          package: plugin,
          options: {
            subagent_depth: 2,
            hosts: [
              {
                name: "e2e-host",
                url: host.baseUrl,
                directory: host.project,
                headers: {
                  authorization: `Basic ${btoa(`opencode:${host.password}`)}`,
                },
              },
            ],
          },
        }
      : plugin;
    server = await start(config, options.projectFiles);
    await configureRoles(server);
    const owner = server;
    return {
      ...owner,
      installed: plugin,
      ...(host ? { host } : {}),
      stop: async () => {
        await Promise.all([owner.stop(), host?.stop()]);
      },
    };
  } catch (error) {
    await Promise.allSettled([server?.stop(), host?.stop()]);
    throw error;
  }
}
