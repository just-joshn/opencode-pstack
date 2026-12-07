import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OpenCode } from "@opencode/client";
import { PACKAGE_ROOT } from "../paths.ts";
import {
  type ScriptedModel,
  scriptedProvider,
  startScriptedModel,
} from "./scripted-model.ts";

export { PACKAGE_ROOT, REPO_ROOT } from "../paths.ts";

export type Client = ReturnType<typeof OpenCode.make>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function envValue(env: Record<string, string>, key: string): string {
  const value = env[key];
  if (value === undefined) throw new Error(`Missing environment value ${key}`);
  return value;
}

function describeUnknown(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  )
    return String(value);
  return JSON.stringify(value);
}

export interface Server {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  readonly configFile: string;
  readonly env: Record<string, string>;
  readonly client: Client;
  readonly baseUrl: string;
  readonly password: string;
  readonly model: ScriptedModel;
  readonly logs: () => string;
  readonly kill: () => Promise<void>;
  readonly restart: () => Promise<Server>;
  readonly stop: () => Promise<void>;
}

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address !== null)
          resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

export async function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0)
    throw new Error(
      `${command} ${args.join(" ")} exited ${String(code)}: ${output}`,
    );
  return output.trim();
}

export interface StartOptions {
  readonly plugin?: unknown;
  readonly experimental?: Record<string, unknown>;
  readonly config?: Record<string, unknown>;
  readonly homeFiles?: Record<string, string>;
  readonly projectFiles?: Record<string, string>;
  readonly env?: (root: string) => Record<string, string>;
  readonly model?: string;
  /**
   * Run the server as the environment's own background service (`opencode service start`) instead of `opencode serve`,
   * the way a desktop install runs it, so `opencode api` in a model's shell reaches the session's own server.
   */
  readonly service?: boolean;
  readonly gitconfig?: (root: string) => string;
  readonly clone?: string;
  readonly prepare?: (root: string) => Promise<void>;
}

interface Prepared {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  readonly configFile: string;
  readonly env: Record<string, string>;
  readonly model: ScriptedModel;
  readonly service: boolean;
}

async function disposePrepared(prepared: Prepared) {
  await prepared.model.close();
  if (process.env["OC_PSTACK_KEEP_TMP"] !== "1")
    await rm(prepared.root, { recursive: true, force: true });
}

async function writeFixtureFiles(
  directory: string,
  files: readonly [file: string, content: string][],
) {
  for (const [file, content] of files) {
    const target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

async function prepare(options: StartOptions): Promise<Prepared> {
  // OpenCode discovers skills and config in every ancestor of a project, so a fixture under the real home would read
  // the user's own `.claude`, `.agents` and `.opencode` folders. The fixture must live outside it.
  const base = await realpath(process.env["OC_PSTACK_TEST_TMP"] ?? tmpdir());
  const realHome = await realpath(homedir());
  if (base === realHome || base.startsWith(`${realHome}${path.sep}`))
    throw new Error(
      `OC_PSTACK_TEST_TMP (${base}) is inside the real home directory; use a directory outside ${realHome}.`,
    );
  // macOS tmpdir() sits behind a symlink, and OpenCode reports canonical paths.
  const root = await realpath(await mkdtemp(path.join(base, "oc-pstack-it-")));
  await options.prepare?.(root);
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const configHome = path.join(home, ".config");
  const dataHome = path.join(home, ".local", "share");
  const stateHome = path.join(home, ".local", "state");
  const cacheHome = path.join(home, ".cache");
  const tempDir = path.join(root, "tmp");
  const gitConfig = path.join(home, ".gitconfig");
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    XDG_STATE_HOME: stateHome,
    XDG_CACHE_HOME: cacheHome,
    TMPDIR: tempDir,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ...options.env?.(root),
  };
  for (const directory of [
    configHome,
    dataHome,
    stateHome,
    cacheHome,
    tempDir,
    project,
  ])
    await mkdir(directory, { recursive: true });
  await writeFile(
    gitConfig,
    `[init]\n\tdefaultBranch = main\n${options.gitconfig?.(root) ?? ""}`,
  );
  await writeFixtureFiles(home, Object.entries(options.homeFiles ?? {}));
  const clone = options.clone;
  const cloning = clone !== undefined && clone !== "";
  if (cloning) {
    await rm(project, { recursive: true, force: true });
    await run("git", ["clone", "-q", clone, project], root, env);
  } else {
    await run("git", ["init", "-q", "-b", "main"], project, env);
    await writeFile(path.join(project, "README.md"), "fixture\n");
  }
  const projectFiles = Object.entries(options.projectFiles ?? {});
  await writeFixtureFiles(project, projectFiles);
  if (!cloning || projectFiles.length > 0) {
    await run("git", ["add", "."], project, env);
    await run(
      "git",
      ["commit", "-q", "-m", cloning ? "fixture files" : "init"],
      project,
      env,
    );
  }
  const model = await startScriptedModel();
  const provider = options.model?.split("/", 1)[0] ?? "scripted";
  const configFile = path.join(configHome, "opencode", "opencode.jsonc");
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(
    configFile,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [options.plugin ?? PACKAGE_ROOT],
        model: options.model ?? "scripted/test",
        ...(options.model === undefined || options.model === ""
          ? { providers: scriptedProvider(model.baseURL) }
          : {}),
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: provider, effect: "allow" },
        ],
        experimental: {
          todo: true,
          subagent_depth: 2,
          ...options.experimental,
        },
        ...options.config,
      },
      null,
      2,
    ),
  );
  return {
    root,
    home,
    project,
    configFile,
    env,
    model,
    service: options.service ?? false,
  };
}

async function launchService(prepared: Prepared): Promise<Server> {
  const port = await freePort();
  await run(
    "opencode",
    ["service", "set", "port", String(port)],
    prepared.project,
    prepared.env,
  );
  await run("opencode", ["service", "start"], prepared.project, prepared.env);
  const stateFile = path.join(
    envValue(prepared.env, "XDG_STATE_HOME"),
    "opencode",
    "service.json",
  );
  const parsedState: unknown = JSON.parse(await readFile(stateFile, "utf8"));
  const url = isRecord(parsedState) ? parsedState["url"] : undefined;
  const password = isRecord(parsedState) ? parsedState["password"] : undefined;
  const pid = isRecord(parsedState) ? parsedState["pid"] : undefined;
  if (
    typeof url !== "string" ||
    typeof password !== "string" ||
    typeof pid !== "number"
  )
    throw new Error("The managed service wrote an unexpected state file");
  const client = OpenCode.make({
    baseUrl: url,
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
  });
  const stopService = async () => {
    await run(
      "opencode",
      ["service", "stop"],
      prepared.project,
      prepared.env,
    ).catch(() => undefined);
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGTERM");
    } catch {
      // The service already exited.
    }
  };
  const logs = () => {
    try {
      const directory = path.join(
        envValue(prepared.env, "XDG_DATA_HOME"),
        "opencode",
        "log",
      );
      return readdirSync(directory)
        .map((file) => readFileSync(path.join(directory, file), "utf8"))
        .join("\n");
    } catch {
      return "";
    }
  };
  return {
    ...prepared,
    client,
    baseUrl: url,
    password,
    logs,
    kill: stopService,
    restart: async () => {
      await stopService();
      return launchService(prepared);
    },
    stop: async () => {
      await stopService();
      await disposePrepared(prepared);
    },
  };
}

async function launch(prepared: Prepared): Promise<Server> {
  if (prepared.service) return launchService(prepared);
  const port = await freePort();
  let output = "";
  const child = spawn(
    "opencode",
    [
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
      "--print-logs",
    ],
    {
      cwd: prepared.project,
      env: prepared.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  const kill = async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await Promise.race([closed, delay(5_000, undefined, { ref: false })]);
  };
  const password = await new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(deadline);
      child.stdout.off("data", ready);
      child.stderr.off("data", ready);
      child.off("error", failed);
      child.off("close", exited);
    };
    const ready = () => {
      const password = /server password (\S+)(?=\s)/.exec(output)?.[1];
      if (password === undefined) return;
      cleanup();
      resolve(password);
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      failed(new Error(`server exited ${String(code ?? signal)}:\n${output}`));
    };
    const deadline = setTimeout(() => {
      failed(new Error(`server did not start:\n${output}`));
    }, 60_000);
    child.stdout.on("data", ready);
    child.stderr.on("data", ready);
    child.once("error", failed);
    child.once("close", exited);
  }).catch(async (error: unknown) => {
    await kill();
    throw error;
  });
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const client = OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
  });
  return {
    ...prepared,
    client,
    baseUrl,
    password,
    logs: () => output,
    kill,
    restart: async () => {
      await kill();
      return launch(prepared);
    },
    stop: async () => {
      await kill();
      await disposePrepared(prepared);
    },
  };
}

export async function startServer(options: StartOptions = {}): Promise<Server> {
  const prepared = await prepare(options);
  try {
    return await launch(prepared);
  } catch (error) {
    await disposePrepared(prepared);
    throw error;
  }
}

export async function eventually<T>(
  check: () => Promise<T | undefined>,
  timeout = 30_000,
  interval = 200,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const hasDiagnostic = Boolean(last);
  throw new Error(
    `condition not met within ${String(timeout)}ms${hasDiagnostic ? `: ${describeUnknown(last)}` : ""}`,
  );
}

export const at = (server: Server, directory = server.project) => ({
  location: { directory },
});

export function enablePersistentMode(server: Server, sessionID: string) {
  return server.client.session.command({
    sessionID,
    name: "poteto-mode",
    text: "--on",
  });
}

export function waitForPersistentModeEntries(
  server: Server,
  sessionID: string,
) {
  return eventually(async () => {
    const entries =
      await server.client.experimental.session.instructions.entry.list({
        sessionID,
      });
    return entries.length === 2 ? entries : undefined;
  });
}

export async function promptAndWait(
  server: Server,
  sessionID: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  await server.client.session.prompt({ sessionID, text, ...extra });
  await server.client.experimental.session.wait({ sessionID });
}

export const call = (tool: string, input: unknown) =>
  `CALL ${tool} ${JSON.stringify(input)}`;

export interface ToolPart {
  readonly type: "tool";
  readonly id: string;
  readonly name: string;
  readonly state: {
    readonly status: string;
    readonly input?: Record<string, unknown>;
    readonly content?: readonly {
      readonly type: string;
      readonly text?: string;
    }[];
    readonly error?: unknown;
    readonly metadata?: Record<string, unknown>;
  };
}

function isToolPart(value: unknown): value is ToolPart {
  if (!isRecord(value)) return false;
  const state = value["state"];
  return (
    value["type"] === "tool" &&
    typeof value["id"] === "string" &&
    typeof value["name"] === "string" &&
    isRecord(state) &&
    typeof state["status"] === "string"
  );
}

function toolParts(content: readonly unknown[]): ToolPart[] {
  return content.filter(isToolPart);
}

export async function toolCalls(
  server: Server,
  sessionID: string,
  name?: string,
): Promise<ToolPart[]> {
  const messages = await server.client.session.context({ sessionID });
  return messages.flatMap((message) =>
    message.type === "assistant"
      ? toolParts(message.content).filter(
          (part) => name === undefined || part.name === name,
        )
      : [],
  );
}

export async function promptAndReadToolCalls(
  server: Server,
  sessionID: string,
  tool: string,
  input: unknown,
) {
  await promptAndWait(server, sessionID, call(tool, input));
  return toolCalls(server, sessionID, tool);
}

export const resultText = (part: ToolPart) =>
  [
    ...(part.state.content ?? []).map((content) => content.text ?? ""),
    part.state.error === undefined ? "" : JSON.stringify(part.state.error),
  ]
    .filter(Boolean)
    .join("\n");

export async function texts(server: Server, sessionID: string) {
  const messages = await server.client.session.context({ sessionID });
  return messages.map((message) => ({
    type: message.type,
    text:
      "text" in message && typeof message.text === "string"
        ? message.text
        : JSON.stringify(message),
  }));
}

export type Decision = "once" | "always" | "reject";

export async function promptAnswering(
  server: Server,
  sessionID: string,
  text: string,
  decide: (request: {
    readonly action: string;
    readonly resources: readonly string[];
  }) => Decision,
  watch: readonly string[] = [],
) {
  await server.client.session.prompt({ sessionID, text });
  return answerUntilIdle(server, sessionID, decide, watch);
}

export async function answerUntilIdle(
  server: Server,
  sessionID: string,
  decide: (request: {
    readonly action: string;
    readonly resources: readonly string[];
  }) => Decision,
  watch: readonly string[] = [],
) {
  const activity = { done: false };
  const waiting = server.client.experimental.session
    .wait({ sessionID })
    .finally(() => {
      activity.done = true;
    });
  const answered: {
    readonly sessionID: string;
    readonly action: string;
    readonly resources: readonly string[];
    readonly decision: Decision;
  }[] = [];
  const seen = new Set<string>();
  while (!activity.done) {
    for (const target of [sessionID, ...watch]) {
      for (const request of await server.client.permission.list({
        sessionID: target,
      })) {
        if (seen.has(request.id)) continue;
        seen.add(request.id);
        const decision = decide(request);
        answered.push({
          sessionID: target,
          action: request.action,
          resources: request.resources,
          decision,
        });
        await server.client.permission.reply({
          sessionID: target,
          requestID: request.id,
          decision,
        });
      }
    }
    await Promise.race([
      waiting.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 150)),
    ]);
  }
  await waiting;
  return answered;
}

interface PstackStatus {
  mode: { mode: string | null; runID?: string } | null;
  run: {
    id: string;
    status: string;
    reason?: string;
    wake: { idle: boolean; round: number; quiet?: string };
    [key: string]: unknown;
  } | null;
  workers: {
    id: string;
    state: string;
    placement: string;
    model?: string;
    directory?: string;
    sha?: string;
    linked: boolean;
    [key: string]: unknown;
  }[];
  automations: {
    id: string;
    state: string;
    reason?: string;
    purpose: string;
  }[];
  verdicts: { result: string; patch: string; verifier: string }[];
  collisions: { skills: string[]; agents: string[]; commands: string[] };
  queued: {
    runID: string;
    inboxID?: string;
    status?: string;
    goal?: string;
  }[];
  verifierFailures: string[];
}

function isPstackStatus(value: unknown): value is PstackStatus {
  return (
    isRecord(value) &&
    (value["mode"] === null || isRecord(value["mode"])) &&
    (value["run"] === null || isRecord(value["run"])) &&
    Array.isArray(value["workers"]) &&
    Array.isArray(value["automations"]) &&
    Array.isArray(value["verdicts"]) &&
    Array.isArray(value["queued"]) &&
    Array.isArray(value["verifierFailures"]) &&
    isRecord(value["collisions"])
  );
}

export async function pstackStatus(
  server: Server,
  sessionID: string,
  directory = server.project,
) {
  const { PstackRpc } = await import("../../plugins/pstack/src/rpc.js");
  // Plugin RPC is served per location. `opencode serve` defaults to the folder it started in, but a managed background
  // service's default location has no pstack instance, so the call names the session's location.
  const status: unknown = await server.client
    .rpc(PstackRpc)
    .status({ sessionID }, { location: { directory } });
  if (!isPstackStatus(status))
    throw new Error("pstack returned an unexpected status shape");
  return status;
}

/**
 * Waits until every listed session is idle and stays unchanged for a short quiet period, so a background report that
 * wakes a parent after `wait` returned is included.
 */
export async function settle(
  server: Server,
  sessionIDs: readonly string[],
  quiet = 800,
  timeout = 60_000,
) {
  const deadline = Date.now() + timeout;
  let last = "";
  while (Date.now() < deadline) {
    for (const sessionID of sessionIDs)
      await server.client.experimental.session.wait({ sessionID });
    const counts = await Promise.all(
      sessionIDs.map(
        async (sessionID) =>
          (await server.client.session.context({ sessionID })).length,
      ),
    );
    const snapshot = counts.join(",");
    if (snapshot === last) return;
    last = snapshot;
    await new Promise((resolve) => setTimeout(resolve, quiet));
  }
  throw new Error(`sessions did not settle within ${String(timeout)}ms`);
}

export async function ranOn(server: Server, sessionID: string) {
  const messages = await server.client.session.context({ sessionID });
  const last = messages
    .filter((message) => message.type === "assistant")
    .at(-1);
  if (!last || !("model" in last)) return undefined;
  const model = last.model as {
    readonly providerID: string;
    readonly id: string;
    readonly variant?: string;
  };
  return `${model.providerID}/${model.id}${
    model.variant === undefined || model.variant === ""
      ? ""
      : `#${model.variant}`
  }`;
}
