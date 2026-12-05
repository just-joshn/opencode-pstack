/**
 * The `pstack-webhooks` MCP server: the OpenCode counterpart of Cursor's webhook routine trigger (`/make-bot-ui`).
 *
 * OpenCode automations wake on a push event from an MCP server, not on an inbound HTTP request. This module is that
 * server. Run as a script it speaks MCP over stdio (protocol 2026-07-28 with the `io.modelcontextprotocol/events`
 * extension) and, once a hook exists, listens on `127.0.0.1` for `POST /webhook/<id>`. An authenticated POST becomes
 * one `webhook.received` event on the streams subscribed to that hook, which is what an event automation listens to.
 * Imported as a module it only exports `registerWebhookServer`, which the plugin calls at startup.
 *
 * The sender key is generated here, written to the caller's `config` file (mode 0600) and kept only as a SHA-256 digest.
 * It never appears in a tool result, a log line or an event.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Ctx } from "./run-state.ts";

export const WEBHOOK_SERVER = "pstack-webhooks";
export const WEBHOOK_EVENT = "webhook.received";
export const WEBHOOK_DIR_ENV = "PSTACK_WEBHOOKS_DIR";
export const MAX_BODY_BYTES = 64 * 1024;
export const BUFFERED_EVENTS = 100;
const PROTOCOL = "2026-07-28";
const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";
const HEARTBEAT_MS = 5_000;
const GRANTED_HEARTBEAT_MS = 30_000;
const LOOPBACK = "127.0.0.1";
const SERVER_FILE = fileURLToPath(import.meta.url);

type Id = string | number;
type Message = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id =>
  typeof value === "string" || typeof value === "number";
const sha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest();
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function webhookDirectory(env: NodeJS.ProcessEnv = process.env) {
  const override = env[WEBHOOK_DIR_ENV];
  if (typeof override === "string" && override !== "")
    return path.resolve(override);
  const dataHome = env["XDG_DATA_HOME"];
  return path.join(
    typeof dataHome === "string" && dataHome !== ""
      ? path.resolve(dataHome)
      : path.join(os.homedir(), ".local", "share"),
    "opencode",
    "pstack",
    "webhooks",
  );
}

/**
 * Registers the server as a local MCP server. A server of the same name that another source defined keeps its
 * definition. The child is the same executable as this process: inside the OpenCode binary `BUN_BE_BUN=1` makes it run
 * the TypeScript file as Bun, so no `opencode`, `node` or `bun` on PATH is needed. The definition is the same in every
 * project and `pool` is on, so locations within one OpenCode server share the listener on the saved port.
 */
export async function registerWebhookServer(
  ctx: Ctx,
  env: NodeJS.ProcessEnv = process.env,
) {
  // Loaded here so the server process, which imports this file as its entry, never loads the plugin SDK.
  const { Mcp } = await import("@opencode/plugin");
  return ctx.mcp.transform((editor) => {
    if (editor.get(WEBHOOK_SERVER)) return;
    editor.set(
      WEBHOOK_SERVER,
      new Mcp.LocalConfig({
        type: "local",
        command: [process.execPath, SERVER_FILE],
        cwd: os.homedir(),
        pool: true,
        environment: {
          BUN_BE_BUN: "1",
          [WEBHOOK_DIR_ENV]: webhookDirectory(env),
        },
        protocol: PROTOCOL,
      }),
    );
  });
}

interface HookRecord {
  readonly id: string;
  readonly name: string;
  readonly keyDigest: string;
  readonly created: number;
}
interface State {
  readonly port?: number;
  readonly hooks: readonly HookRecord[];
}

const isHook = (value: unknown): value is HookRecord =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["name"] === "string" &&
  typeof value["keyDigest"] === "string" &&
  typeof value["created"] === "number";

/** Hooks and the HTTP port, kept in one JSON file (mode 0600) in a 0700 directory. Every operation rereads it. */
export class HookStore {
  private readonly directory: string;
  readonly file: string;

  constructor(directory: string) {
    this.directory = directory;
    this.file = path.join(directory, "hooks.json");
  }

  async load(): Promise<State> {
    const text = await readFile(this.file, "utf8").catch((error: unknown) => {
      if (isRecord(error) && error["code"] === "ENOENT") return undefined;
      throw error;
    });
    if (text === undefined) return { hooks: [] };
    const value: unknown = JSON.parse(text);
    if (
      !isRecord(value) ||
      !Array.isArray(value["hooks"]) ||
      !value["hooks"].every(isHook) ||
      (value["port"] !== undefined && typeof value["port"] !== "number")
    )
      throw new Error(`${this.file} is not a webhook state file.`);
    return {
      hooks: value["hooks"],
      ...(typeof value["port"] === "number" ? { port: value["port"] } : {}),
    };
  }

  async save(state: State) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const temporary = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporary, this.file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

export interface WebhookPayload {
  readonly hook: string;
  readonly headers: {
    readonly "content-type": string;
    readonly "user-agent": string;
  };
  readonly body_digest: string;
  readonly body: string;
  readonly timestamp_ms: number;
}

const string = { type: "string" };
export const PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    hook: string,
    headers: {
      type: "object",
      properties: { "content-type": string, "user-agent": string },
      required: ["content-type", "user-agent"],
      additionalProperties: false,
    },
    body_digest: string,
    body: string,
    timestamp_ms: { type: "number" },
  },
  required: ["hook", "headers", "body_digest", "body", "timestamp_ms"],
  additionalProperties: false,
};
export const EVENT_TYPE = {
  name: WEBHOOK_EVENT,
  description:
    "An authenticated JSON POST arrived on one webhook. data holds the request's content-type and user-agent, the sha256 of the body, the body as a JSON object string, and a millisecond timestamp.",
  delivery: ["push"],
  inputSchema: {
    type: "object",
    properties: { hook: string },
    required: ["hook"],
    additionalProperties: false,
  },
  payloadSchema: PAYLOAD_SCHEMA,
};

const NAME_PATTERN = "^[a-z0-9]+(-[a-z0-9]+)*$";
export const TOOLS = [
  {
    name: "webhook_create",
    description:
      "Create a webhook. Writes {url, key} to the JSON file at `config` (mode 0600) and returns only the id, url and the event to watch. The key is never returned.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", pattern: NAME_PATTERN },
        config: { type: "string" },
      },
      required: ["name", "config"],
      additionalProperties: false,
    },
  },
  {
    name: "webhook_list",
    description:
      "List the webhooks with their url and whether an automation is listening, without keys.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "webhook_delete",
    description: "Delete one webhook by id and end its streams.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

interface Emitted {
  readonly seq: number;
  readonly eventId: string;
  readonly timestamp: string;
  readonly data: WebhookPayload;
}
type Answer = readonly [status: number, message: string];

const cursorOf = (seq: number) => `c${String(seq)}`;
const seqOf = (cursor: unknown) => {
  if (typeof cursor !== "string" || !/^c\d+$/.test(cursor)) return undefined;
  return Number(cursor.slice(1));
};

export class WebhookServer {
  private readonly store: HookStore;
  private readonly streams = new Map<Id, string>();
  private readonly buffers = new Map<string, Emitted[]>();
  private readonly dropped = new Map<string, number>();
  private sequence = Date.now();
  private http: Server | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private pending: Promise<void> = Promise.resolve();

  private readonly write: (message: Message) => void;

  constructor(directory: string, write: (message: Message) => void) {
    this.write = write;
    this.store = new HookStore(directory);
  }

  async start() {
    try {
      if ((await this.store.load()).hooks.length > 0) await this.listen();
    } catch (error) {
      process.stderr.write(
        `pstack-webhooks: could not listen: ${errorMessage(error)}\n`,
      );
    }
    this.heartbeat = setInterval(() => {
      for (const [id, hook] of this.streams)
        this.notify("notifications/events/heartbeat", id, {
          cursor: cursorOf(this.latest(hook)),
        });
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  async stop() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    await this.close();
  }

  private latest(hook: string) {
    return this.buffers.get(hook)?.at(-1)?.seq ?? this.sequence;
  }

  private async listen() {
    if (this.http?.listening === true) return;
    const state = await this.store.load();
    const server = createServer((request, response) => {
      this.handleHttp(request, response).catch((error: unknown) => {
        process.stderr.write(
          `pstack-webhooks: request failed: ${errorMessage(error)}\n`,
        );
        if (!response.headersSent) respond(response, 500, "internal error");
        else response.destroy();
      });
    });
    server.requestTimeout = 30_000;
    const bound = (port: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, LOOPBACK, () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await bound(state.port ?? 0);
    } catch (error) {
      // A port saved by an earlier run that no hook depends on yet may move; a hook's URL may not.
      if (state.hooks.length > 0 || state.port === undefined) throw error;
      await bound(0);
    }
    this.http = server;
    try {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("The webhook listener has no TCP address.");
      const port = address.port;
      if (port !== state.port) await this.store.save({ ...state, port });
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async close() {
    const server = this.http;
    this.http = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }

  private urlFor(port: number, id: string) {
    return `http://${LOOPBACK}:${String(port)}/webhook/${id}`;
  }

  private hasStream(hook: string) {
    return [...this.streams.values()].includes(hook);
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse) {
    const [status, message] = await this.answer(request);
    request.resume();
    respond(response, status, message);
  }

  private async answer(request: IncomingMessage): Promise<Answer> {
    const match = /^\/webhook\/([^/?#]+)$/.exec(
      (request.url ?? "").split("?")[0] ?? "",
    );
    const id = match?.[1];
    const hook = (await this.store.load()).hooks.find(
      (entry) => entry.id === id,
    );
    if (!hook) return [404, "not found"];
    if (request.method !== "POST") return [405, "method not allowed"];
    if (!keyMatches(request.headers.authorization, hook.keyDigest))
      return [401, "unauthorized"];
    const contentType = request.headers["content-type"] ?? "";
    if (contentType.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return [415, "content-type must be application/json"];
    const bytes = await readBody(request);
    if (bytes === undefined) return [413, "body over 64 KiB"];
    const body = new TextDecoder().decode(bytes);
    if (!isJsonObject(body)) return [400, "body must be a JSON object"];
    const delivered = this.deliver(hook.id, {
      hook: hook.id,
      headers: {
        "content-type": contentType,
        "user-agent": request.headers["user-agent"] ?? "",
      },
      body_digest: sha256(bytes).toString("hex"),
      body,
      timestamp_ms: Date.now(),
    });
    return delivered === 0 ? [503, "no routine is listening"] : [200, "ok"];
  }

  private deliver(hook: string, data: WebhookPayload) {
    const targets = [...this.streams].filter(
      ([, subscribed]) => subscribed === hook,
    );
    if (targets.length === 0) return 0;
    const event: Emitted = {
      seq: ++this.sequence,
      eventId: randomBytes(12).toString("hex"),
      timestamp: new Date(data.timestamp_ms).toISOString(),
      data,
    };
    const buffer = this.buffers.get(hook) ?? [];
    buffer.push(event);
    while (buffer.length > BUFFERED_EVENTS) {
      const [old] = buffer.splice(0, 1);
      if (old) this.dropped.set(hook, old.seq);
    }
    this.buffers.set(hook, buffer);
    for (const [id] of targets) this.sendEvent(id, event);
    return targets.length;
  }

  private sendEvent(id: Id, event: Emitted) {
    this.notify("notifications/events/event", id, {
      name: WEBHOOK_EVENT,
      eventId: event.eventId,
      timestamp: event.timestamp,
      data: { ...event.data, headers: { ...event.data.headers } },
      cursor: cursorOf(event.seq),
    });
  }

  private notify(method: string, subscription: Id, params: Message) {
    this.write({
      method,
      params: { ...params, _meta: { [SUBSCRIPTION]: subscription } },
    });
  }

  private reply(id: Id, result: Message) {
    this.write({ id, result: { resultType: "complete", ...result } });
  }

  private fail(id: Id, code: number, message: string) {
    this.write({ id, error: { code, message } });
  }

  async handle(message: Record<string, unknown>) {
    const { id, method } = message;
    const params = isRecord(message["params"]) ? message["params"] : {};
    if (method === "notifications/cancelled") {
      if (isId(params["requestId"])) this.streams.delete(params["requestId"]);
      return;
    }
    if (!isId(id) || typeof method !== "string") return;
    try {
      await this.dispatch(id, method, params);
    } catch (error) {
      this.fail(id, -32603, errorMessage(error));
    }
  }

  private async dispatch(
    id: Id,
    method: string,
    params: Record<string, unknown>,
  ) {
    switch (method) {
      case "server/discover":
        this.reply(id, {
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: WEBHOOK_SERVER,
              version: "1.0.0",
            },
          },
          supportedVersions: [PROTOCOL],
          capabilities: {
            tools: { listChanged: false },
            extensions: {
              "io.modelcontextprotocol/events": { listChanged: false },
            },
          },
        });
        break;
      case "ping":
        this.reply(id, {});
        break;
      case "tools/list":
        this.reply(id, { tools: TOOLS, ttlMs: 60_000, cacheScope: "private" });
        break;
      case "tools/call":
        this.reply(id, await this.callTool(params));
        break;
      case "events/list":
        this.reply(id, { events: [EVENT_TYPE] });
        break;
      case "subscriptions/listen":
        // Held open: the event list never changes, so nothing more is sent on it.
        this.notify("notifications/subscriptions/acknowledged", id, {
          notifications: params["notifications"] ?? null,
        });
        break;
      case "events/stream":
        await this.openStream(id, params);
        break;
      default:
        this.fail(id, -32601, `Method not found: ${method}`);
    }
  }

  private async openStream(id: Id, params: Record<string, unknown>) {
    const args = params["arguments"];
    if (params["name"] !== WEBHOOK_EVENT) {
      this.fail(id, -32602, `No push event ${String(params["name"])}`);
      return;
    }
    const hook = isRecord(args) ? args["hook"] : undefined;
    if (
      typeof hook !== "string" ||
      !(await this.store.load()).hooks.some((entry) => entry.id === hook)
    ) {
      this.fail(id, -32602, "No such webhook");
      return;
    }
    this.streams.set(id, hook);
    const buffer = this.buffers.get(hook) ?? [];
    const from = seqOf(params["cursor"]);
    const maxAge = params["maxAgeMs"];
    const missed =
      from === undefined
        ? []
        : buffer.filter(
            (event) =>
              event.seq > from &&
              (typeof maxAge !== "number" ||
                Date.now() - Date.parse(event.timestamp) <= maxAge),
          );
    this.notify("notifications/events/active", id, {
      cursor: cursorOf(from ?? this.latest(hook)),
      truncated: from !== undefined && from < (this.dropped.get(hook) ?? 0),
      heartbeatMs: GRANTED_HEARTBEAT_MS,
    });
    for (const event of missed) this.sendEvent(id, event);
  }

  private serialized<T>(change: () => Promise<T>) {
    const run = this.pending.then(change);
    this.pending = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async callTool(params: Record<string, unknown>) {
    const args = isRecord(params["arguments"]) ? params["arguments"] : {};
    try {
      switch (params["name"]) {
        case "webhook_create":
          return textResult(await this.serialized(() => this.create(args)));
        case "webhook_list":
          return textResult(await this.list());
        case "webhook_delete":
          return textResult(await this.serialized(() => this.remove(args)));
        default:
          throw new Error(`Unknown tool ${String(params["name"])}`);
      }
    } catch (error) {
      if (error instanceof Error)
        return textResult({ error: error.message }, true);
      throw error;
    }
  }

  private async create(args: Record<string, unknown>) {
    const { name, config } = args;
    if (typeof name !== "string" || !new RegExp(NAME_PATTERN).test(name))
      throw new Error("name must be kebab-case, such as review-queue.");
    if (
      typeof config !== "string" ||
      !path.isAbsolute(config) ||
      path.extname(config) !== ".json"
    )
      throw new Error(
        "config must be the absolute path of a .json file in the UI's own directory.",
      );
    const before = await this.store.load();
    if (before.hooks.some((hook) => hook.name === name))
      throw new Error(
        `A webhook named ${name} exists. Delete it first, or choose another name.`,
      );
    await this.listen();
    try {
      return await this.createHook(name, config);
    } catch (error) {
      if (before.hooks.length === 0) await this.close();
      throw error;
    }
  }

  private async createHook(name: string, config: string) {
    const state = await this.store.load();
    if (state.port === undefined)
      throw new Error("The webhook port is not set.");
    const id = randomBytes(16).toString("hex");
    const key = randomBytes(32).toString("base64url");
    const url = this.urlFor(state.port, id);
    const staged = await stageConfig(
      config,
      { url, key },
      await realpath(this.store.file),
    );
    try {
      await this.store.save({
        ...state,
        hooks: [
          ...state.hooks,
          {
            id,
            name,
            keyDigest: sha256(key).toString("hex"),
            created: Date.now(),
          },
        ],
      });
      try {
        await rename(staged, config);
      } catch (error) {
        await this.store.save(state).catch((rollbackError: unknown) => {
          throw new AggregateError(
            [error, rollbackError],
            `Could not write ${config} or roll back the webhook.`,
          );
        });
        throw error;
      }
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    return {
      id,
      name,
      url,
      server: WEBHOOK_SERVER,
      event: WEBHOOK_EVENT,
      args: { hook: id },
    };
  }

  private async list() {
    const state = await this.store.load();
    return {
      hooks: state.hooks.map((hook) => ({
        id: hook.id,
        name: hook.name,
        url:
          state.port === undefined
            ? undefined
            : this.urlFor(state.port, hook.id),
        listening: this.hasStream(hook.id),
      })),
    };
  }

  private async remove(args: Record<string, unknown>) {
    const id = args["id"];
    if (typeof id !== "string") throw new Error("id must be a string.");
    const state = await this.store.load();
    if (!state.hooks.some((hook) => hook.id === id))
      throw new Error(`No webhook ${id}.`);
    const hooks = state.hooks.filter((hook) => hook.id !== id);
    await this.store.save({ ...state, hooks });
    this.buffers.delete(id);
    this.dropped.delete(id);
    for (const [stream, hook] of this.streams)
      if (hook === id) {
        this.streams.delete(stream);
        this.fail(stream, -32602, "The webhook was deleted");
      }
    if (hooks.length === 0) await this.close();
    return { id, deleted: true };
  }
}

function textResult(value: unknown, isError = false): Message {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

function respond(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    connection: "close",
  });
  response.end(`${message}\n`);
}

function keyMatches(header: string | undefined, digest: string) {
  const match = /^Bearer (\S+)$/i.exec(header ?? "");
  const presented = sha256(match?.[1] ?? "");
  return (
    timingSafeEqual(presented, Buffer.from(digest, "hex")) && match !== null
  );
}

function isJsonObject(text: string) {
  try {
    return isRecord(JSON.parse(text));
  } catch {
    return false;
  }
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += piece.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      return undefined;
    }
    chunks.push(piece);
  }
  return Buffer.concat(chunks);
}

/**
 * Writes `{url, key}` with mode 0600 to a temporary file beside `file` and returns its path. The caller renames it into
 * place once the hook is saved, so a failed save leaves an existing config untouched, and a symlink planted at the
 * target is replaced rather than followed. An existing symlink or non-file is refused.
 */
async function stageConfig(
  file: string,
  value: { url: string; key: string },
  stateFile: string,
) {
  const existing = await lstat(file).catch((error: unknown) => {
    if (isRecord(error) && error["code"] === "ENOENT") return undefined;
    throw error;
  });
  if (existing && !existing.isFile())
    throw new Error(
      `${file} is a symlink or not a regular file. Refusing to write the key there.`,
    );
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const target = path.join(await realpath(directory), path.basename(file));
  if (target === stateFile)
    throw new Error("config must not be the webhook state file.");
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await chmod(temporary, 0o600);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return temporary;
}

const report = (error: unknown) => {
  process.stderr.write(`pstack-webhooks: ${errorMessage(error)}\n`);
};

async function main() {
  const send = (message: Message) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const server = new WebhookServer(webhookDirectory(), send);
  await server.start();
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (
      let newline = buffer.indexOf("\n");
      newline !== -1;
      newline = buffer.indexOf("\n")
    ) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === "") continue;
      try {
        const value: unknown = JSON.parse(line);
        if (isRecord(value) && value["jsonrpc"] === "2.0")
          server.handle(value).catch(report);
      } catch {
        process.stderr.write("pstack-webhooks: ignored an unparsable line\n");
      }
    }
  });
  process.stdin.on("end", () => {
    server
      .stop()
      .then(() => process.exit(0))
      .catch(report);
  });
}

if (import.meta.main) await main();
