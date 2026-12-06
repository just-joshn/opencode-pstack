import { mock, test } from "node:test";
import { expect } from "expect";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  BUFFERED_EVENTS,
  HookStore,
  MAX_BODY_BYTES,
  registerWebhookServer,
  WEBHOOK_DIR_ENV,
  WEBHOOK_EVENT,
  WEBHOOK_SERVER,
  WebhookError,
  WebhookServer,
  webhookDirectory,
} from "../../plugins/pstack/src/webhooks.ts";
import { PACKAGE_ROOT } from "../paths.ts";
import type { Ctx } from "../../plugins/pstack/src/host-session.ts";

const SERVER_FILE = path.join(PACKAGE_ROOT, "src", "webhooks.ts");
const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value))
    throw new Error(`expected an object, got ${String(value)}`);
  return value;
};
const systemError = (code: string, message: string) =>
  Object.assign(new Error(message), { code });
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value;
};

type Message = Record<string, unknown>;

class Client {
  readonly messages: Message[] = [];
  readonly stderr: string[] = [];
  private readonly waiters = new Set<() => void>();
  private next = 1;
  private buffer = "";

  readonly child: ChildProcess;

  private constructor(child: ChildProcess) {
    this.child = child;
    const notifyWaiters = () => {
      for (const waiter of [...this.waiters]) waiter();
    };
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline = this.buffer.indexOf("\n");
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line.trim() !== "") this.messages.push(record(JSON.parse(line)));
        newline = this.buffer.indexOf("\n");
      }
      notifyWaiters();
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr.push(chunk);
      notifyWaiters();
    });
  }

  static start(directory: string, extra: Record<string, string> = {}) {
    return new Client(
      spawn(process.execPath, [SERVER_FILE], {
        env: { ...process.env, [WEBHOOK_DIR_ENV]: directory, ...extra },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
  }

  send(message: Message) {
    this.child.stdin?.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
    );
  }

  async until<T>(find: () => T | undefined, what: string): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const check = () => {
        const found = find();
        if (found === undefined) return;
        this.waiters.delete(check);
        clearTimeout(timer);
        resolve(found);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`timed out waiting for ${what}`));
      }, 15_000);
      this.waiters.add(check);
      check();
    });
  }

  async request(method: string, params: Message = {}) {
    const id = this.next++;
    this.send({ id, method, params });
    return await this.until(
      () => this.messages.find((message) => message["id"] === id),
      `the response to ${method}`,
    );
  }

  async result(method: string, params: Message = {}) {
    const response = await this.request(method, params);
    return record(response["result"]);
  }

  async tool(name: string, args: Message) {
    const result = await this.result("tools/call", { name, arguments: args });
    const content = record(list(result["content"])[0]);
    const text = content["text"];
    if (typeof text !== "string") throw new Error("a tool result has no text");
    return {
      value: record(JSON.parse(text)),
      isError: result["isError"] === true,
      raw: text,
    };
  }

  async stream(hook: string, extra: Message = {}) {
    const id = this.next++;
    this.send({
      id,
      method: "events/stream",
      params: { name: WEBHOOK_EVENT, arguments: { hook }, ...extra },
    });
    await this.until(
      () =>
        this.messages.find(
          (message) =>
            message["method"] === "notifications/events/active" &&
            this.subscription(message) === id,
        ) ??
        this.messages.find(
          (message) => message["id"] === id && message["error"] !== undefined,
        ),
      "the stream to open",
    );
    return id;
  }

  private subscription(message: Message) {
    return record(record(message["params"])["_meta"])[SUBSCRIPTION];
  }

  streamMessages(id: number, method: string) {
    return this.messages
      .filter(
        (message) =>
          message["method"] === method && this.subscription(message) === id,
      )
      .map((message) => record(message["params"]));
  }

  events(id: number) {
    return this.streamMessages(id, "notifications/events/event");
  }

  async waitForEvents(id: number, count: number) {
    return await this.until(
      () => {
        const events = this.events(id);
        return events.length >= count ? events : undefined;
      },
      `${String(count)} events on stream ${String(id)}`,
    );
  }

  cancel(id: number) {
    this.send({ method: "notifications/cancelled", params: { requestId: id } });
  }

  async stop() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      this.child.once("close", () => {
        resolve();
      });
    });
    this.child.stdin?.end();
    await exited;
  }
}

async function inTemp<T>(body: (root: string) => Promise<T>) {
  const root = await mkdtemp(path.join(tmpdir(), "pstack-webhooks-"));
  try {
    return await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withServer<T>(
  body: (context: {
    client: Client;
    state: string;
    ui: string;
    restart: () => Promise<Client>;
  }) => Promise<T>,
) {
  return await inTemp(async (root) => {
    const state = path.join(root, "state");
    const ui = path.join(root, "ui");
    await mkdir(ui);
    let client = Client.start(state);
    const clients = [client];
    try {
      return await body({
        get client() {
          return client;
        },
        state,
        ui,
        restart: async () => {
          await client.stop();
          client = Client.start(state);
          clients.push(client);
          return client;
        },
      });
    } finally {
      await Promise.all(clients.map((entry) => entry.stop()));
    }
  });
}

interface Created {
  readonly id: string;
  readonly url: string;
  readonly key: string;
  readonly config: string;
}

async function create(
  client: Client,
  ui: string,
  name = "review-queue",
): Promise<Created> {
  const config = path.join(ui, `${name}.json`);
  const created = await client.tool("webhook_create", { name, config });
  expect(created.isError).toBe(false);
  const parsed = record(JSON.parse(await readFile(config, "utf8")));
  const { id, url } = created.value;
  const key = parsed["key"];
  if (
    typeof id !== "string" ||
    typeof url !== "string" ||
    typeof key !== "string"
  )
    throw new Error("a created webhook has no id, url or key");
  return { id, url, key, config };
}

const post = async (
  url: string,
  options: {
    key?: string | undefined;
    contentType?: string | undefined;
    body?: string | Uint8Array;
    method?: string;
    headers?: Record<string, string>;
  } = {},
) => {
  const headers: Record<string, string> = { ...options.headers };
  if (options.key !== undefined)
    headers["authorization"] = `Bearer ${options.key}`;
  const type =
    "contentType" in options ? options.contentType : "application/json";
  if (type !== undefined) headers["content-type"] = type;
  const response = await fetch(url, {
    method: options.method ?? "POST",
    headers,
    ...(options.method === "GET" ? {} : { body: options.body ?? "{}" }),
  });
  await response.text();
  return response.status;
};

await test("it speaks the MCP events protocol: discovery, ping, tools, one strict push event type", async () => {
  await withServer(async ({ client }) => {
    const discovered = await client.result("server/discover");
    expect(discovered["supportedVersions"]).toEqual(["2026-07-28"]);
    expect(discovered["resultType"]).toBe("complete");
    const extensions = record(record(discovered["capabilities"])["extensions"]);
    expect(Object.keys(extensions)).toEqual(["io.modelcontextprotocol/events"]);
    expect(await client.result("ping")).toEqual({ resultType: "complete" });
    const tools = list((await client.result("tools/list"))["tools"]).map(
      (tool) => record(tool)["name"],
    );
    expect(tools).toEqual(["webhook_create", "webhook_list", "webhook_delete"]);
    const events = list((await client.result("events/list"))["events"]);
    expect(events).toHaveLength(1);
    const event = record(events[0]);
    expect(event["name"]).toBe("webhook.received");
    expect(event["delivery"]).toEqual(["push"]);
    expect(event["inputSchema"]).toEqual({
      type: "object",
      properties: { hook: { type: "string" } },
      required: ["hook"],
      additionalProperties: false,
    });
    const payload = record(event["payloadSchema"]);
    expect(payload["additionalProperties"]).toBe(false);
    expect(payload["required"]).toEqual([
      "hook",
      "headers",
      "body_digest",
      "body",
      "timestamp_ms",
    ]);
    const unknown = await client.request("nope");
    expect(record(unknown["error"])["code"]).toBe(-32601);
    // Held open by design: it is acknowledged, never answered.
    client.send({
      id: 900,
      method: "subscriptions/listen",
      params: { notifications: ["events"] },
    });
    await client.until(
      () =>
        client.messages.find(
          (message) =>
            message["method"] === "notifications/subscriptions/acknowledged",
        ),
      "the listen acknowledgement",
    );
  });
});

await test("a tool call the server cannot serve is an error result, and a bad line is ignored", async () => {
  await withServer(async ({ client }) => {
    const unknown = await client.tool("webhook_nope", {});
    expect(unknown.isError).toBe(true);
    expect(unknown.value["error"]).toContain("Unknown tool");
    client.child.stdin?.write("not json\n");
    client.child.stdin?.write(`${JSON.stringify({ hello: "world" })}\n`);
    await client.until(
      () =>
        client.stderr.join("").includes("ignored an unparsable line")
          ? true
          : undefined,
      "the unparsable line to be reported",
    );
    expect(await client.result("ping")).toEqual({ resultType: "complete" });
  });
});

await test("webhook_create returns the id, url and watch target, writes url and key to a 0600 config, and never returns the key", async () => {
  await withServer(async ({ client, state, ui }) => {
    expect(await stat(state).catch(() => undefined)).toBeUndefined();
    const config = path.join(ui, "config.json");
    const created = await client.tool("webhook_create", {
      name: "review-queue",
      config,
    });
    expect(created.isError).toBe(false);
    const { id, url, ...rest } = created.value;
    expect(rest).toEqual({
      name: "review-queue",
      server: "pstack-webhooks",
      event: "webhook.received",
      args: { hook: id },
    });
    expect(url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:\\d+/webhook/${String(id)}$`),
    );
    const written = record(JSON.parse(await readFile(config, "utf8")));
    expect(Object.keys(written).toSorted()).toEqual(["key", "url"]);
    expect(written["url"]).toBe(url);
    const key = written["key"];
    if (typeof key !== "string") throw new Error("the config has no key");
    expect(Buffer.from(key, "base64url")).toHaveLength(32);
    expect((await stat(config)).mode & 0o777).toBe(0o600);

    const listing = await client.tool("webhook_list", {});
    expect(listing.value).toEqual({
      hooks: [{ id, name: "review-queue", url, listening: false }],
    });
    const spoken = JSON.stringify(client.messages) + client.stderr.join("");
    expect(spoken).not.toContain(key);
    const stateText = await readFile(path.join(state, "hooks.json"), "utf8");
    expect(stateText).not.toContain(key);
    expect(stateText).toContain(createHash("sha256").update(key).digest("hex"));
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(state, "hooks.json"))).mode & 0o777).toBe(
      0o600,
    );
  });
});

await test("webhook_create refuses a bad name, a relative or non-json path, a duplicate name, a symlink and a directory", async () => {
  await withServer(async ({ client, ui }) => {
    const config = path.join(ui, "config.json");
    for (const args of [
      { name: "Not Kebab", config },
      { name: "kebab_not", config },
      { name: "review-queue", config: "config.json" },
      { name: "review-queue", config: path.join(ui, "config.txt") },
    ]) {
      const refused = await client.tool("webhook_create", args);
      expect(refused.isError).toBe(true);
    }
    await create(client, ui, "taken");
    const duplicate = await client.tool("webhook_create", {
      name: "taken",
      config: path.join(ui, "other.json"),
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.value["error"]).toContain("taken");

    const secret = path.join(ui, "secret.txt");
    await writeFile(secret, "keep me");
    const link = path.join(ui, "link.json");
    await symlink(secret, link);
    const linked = await client.tool("webhook_create", {
      name: "linked",
      config: link,
    });
    expect(linked.isError).toBe(true);
    expect(linked.value["error"]).toContain("symlink");
    expect(await readFile(secret, "utf8")).toBe("keep me");

    const directory = path.join(ui, "dir.json");
    await mkdir(directory);
    const dir = await client.tool("webhook_create", {
      name: "dir",
      config: directory,
    });
    expect(dir.isError).toBe(true);
    const names = (await client.tool("webhook_list", {})).value["hooks"];
    expect(list(names).map((hook) => record(hook)["name"])).toEqual(["taken"]);
  });
});

await test("creates and deletes sent at once are applied one after another and none is lost", async () => {
  await withServer(async ({ client, ui }) => {
    const [first, second, third] = await Promise.all(
      ["first", "second", "third"].map((name) =>
        client.tool("webhook_create", {
          name,
          config: path.join(ui, `${name}.json`),
        }),
      ),
    );
    for (const created of [first, second, third])
      expect(created?.isError).toBe(false);
    const names = async () =>
      list((await client.tool("webhook_list", {})).value["hooks"])
        .map((hook) => record(hook)["name"])
        .toSorted();
    expect(await names()).toEqual(["first", "second", "third"]);

    const [removed, added] = await Promise.all([
      client.tool("webhook_delete", { id: first?.value["id"] }),
      client.tool("webhook_create", {
        name: "fourth",
        config: path.join(ui, "fourth.json"),
      }),
    ]);
    expect(removed.isError).toBe(false);
    expect(added.isError).toBe(false);
    expect(await names()).toEqual(["fourth", "second", "third"]);
  });
});

await test("two creates for one config leave a complete config for the later hook", async () => {
  await withServer(async ({ client, ui }) => {
    const config = path.join(ui, "shared.json");
    const [early, late] = await Promise.all(
      ["early", "late"].map((name) =>
        client.tool("webhook_create", { name, config }),
      ),
    );
    expect(early?.isError).toBe(false);
    expect(late?.isError).toBe(false);
    const written = record(JSON.parse(await readFile(config, "utf8")));
    const { key, url } = written;
    expect(url).toBe(late?.value["url"]);
    expect(
      await post(String(url), { key: typeof key === "string" ? key : "" }),
    ).toBe(503);
    expect(await readdir(ui)).toEqual(["shared.json"]);
  });
});

await test("a hook that cannot be saved leaves an existing config as it was, and the same create works on retry", async () => {
  await inTemp(async (root) => {
    const ui = path.join(root, "ui");
    await mkdir(ui);
    const sent: Message[] = [];
    const server = new WebhookServer(path.join(root, "state"), (message) => {
      sent.push(message);
    });
    let next = 1;
    const tool = async (name: string, args: Message) => {
      const id = next++;
      await server.handle({
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
      const reply = record(
        sent.find((message) => message["id"] === id)?.["result"],
      );
      const text = record(list(reply["content"])[0])["text"];
      return {
        isError: reply["isError"] === true,
        value: record(JSON.parse(String(text))),
      };
    };
    try {
      const failingPort = mock.method(HookStore.prototype, "save", () =>
        Promise.reject(systemError("ENOSPC", "the port could not be saved")),
      );
      const config = path.join(ui, "beta.json");
      await writeFile(config, '{"url":"old","key":"old"}\n');
      const failedPort = await tool("webhook_create", { name: "beta", config });
      const port = failingPort.mock.calls[0]?.arguments[0]?.port;
      failingPort.mock.restore();
      expect(failedPort.isError).toBe(true);
      expect(port).toBeGreaterThan(0);
      await expect(
        fetch(`http://127.0.0.1:${String(port)}/`),
      ).rejects.toThrow();

      const hookStore = new HookStore(path.join(root, "state"));
      const save = hookStore.save.bind(hookStore);
      const failingFirstHook = mock.method(
        HookStore.prototype,
        "save",
        (state: Parameters<HookStore["save"]>[0]) =>
          state.hooks.length === 0
            ? save(state)
            : Promise.reject(
                systemError("ENOSPC", "the first hook could not be saved"),
              ),
      );
      const failedFirstHook = await tool("webhook_create", {
        name: "beta",
        config,
      });
      failingFirstHook.mock.restore();
      const firstPort = (await hookStore.load()).port;
      expect(failedFirstHook.isError).toBe(true);
      expect(firstPort).toBeGreaterThan(0);
      await expect(
        fetch(`http://127.0.0.1:${String(firstPort)}/`),
      ).rejects.toThrow();

      await tool("webhook_create", {
        name: "alpha",
        config: path.join(ui, "alpha.json"),
      });
      const failing = mock.method(HookStore.prototype, "save", () =>
        Promise.reject(systemError("ENOSPC", "the disk is full")),
      );
      const failed = await tool("webhook_create", { name: "beta", config });
      failing.mock.restore();
      expect(failed.isError).toBe(true);
      expect(failed.value["error"]).toContain("the disk is full");
      expect(await readFile(config, "utf8")).toBe(
        '{"url":"old","key":"old"}\n',
      );
      expect(await readdir(ui)).toEqual(["alpha.json", "beta.json"]);
      const names = async () =>
        list((await tool("webhook_list", {})).value["hooks"]).map(
          (hook) => record(hook)["name"],
        );
      expect(await names()).toEqual(["alpha"]);

      const retried = await tool("webhook_create", { name: "beta", config });
      expect(retried.isError).toBe(false);
      expect(record(JSON.parse(await readFile(config, "utf8")))["url"]).toBe(
        retried.value["url"],
      );
      expect(await names()).toEqual(["alpha", "beta"]);
    } finally {
      await server.stop();
    }
  });
});

await test("webhook_create refuses the webhook state file as the config", async () => {
  await withServer(async ({ client, state, ui }) => {
    await create(client, ui, "first");
    const before = await readFile(path.join(state, "hooks.json"), "utf8");
    const refused = await client.tool("webhook_create", {
      name: "second",
      config: path.join(state, "hooks.json"),
    });
    expect(refused.isError).toBe(true);
    expect(refused.value["error"]).toContain("state file");
    expect(await readFile(path.join(state, "hooks.json"), "utf8")).toBe(before);
  });
});

await test("a config in a directory that does not exist yet is created there", async () => {
  await withServer(async ({ client, ui }) => {
    const config = path.join(ui, "new", "dir", "config.json");
    const created = await client.tool("webhook_create", {
      name: "fresh",
      config,
    });
    expect(created.isError).toBe(false);
    expect((await stat(config)).mode & 0o777).toBe(0o600);
  });
});

await test("a POST answers 404 for an unknown hook, 405 for another method, 401 for a missing or wrong key", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const base = hook.url.slice(0, hook.url.lastIndexOf("/") + 1);
    expect(await post(`${base}nope`, { key: hook.key })).toBe(404);
    expect(await post(base, { key: hook.key })).toBe(404);
    expect(await post(hook.url, { method: "GET", key: hook.key })).toBe(405);
    expect(await post(hook.url)).toBe(401);
    expect(await post(hook.url, { key: "wrong" })).toBe(401);
    expect(await post(hook.url, { key: `${hook.key}x` })).toBe(401);
    expect(
      await post(hook.url, { headers: { authorization: `Basic ${hook.key}` } }),
    ).toBe(401);
    expect(await post(hook.url, { headers: { authorization: hook.key } })).toBe(
      401,
    );
  });
});

await test("after the key, a POST answers 415 for a wrong content type, 413 over 64 KiB and 400 for a body that is not a JSON object", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const key = hook.key;
    expect(await post(hook.url, { key, contentType: "text/plain" })).toBe(415);
    expect(await post(hook.url, { key, contentType: undefined })).toBe(415);
    expect(
      await post(hook.url, {
        key,
        body: `{"pad":"${"x".repeat(MAX_BODY_BYTES)}"}`,
      }),
    ).toBe(413);
    for (const body of ["not json", "[1,2]", "42", "null", '"text"', ""])
      expect(await post(hook.url, { key, body })).toBe(400);
    expect(await post(hook.url, { body: "x".repeat(MAX_BODY_BYTES * 2) })).toBe(
      401,
    );
  });
});

await test("a POST with no stream listening is 503 and is not kept for later", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    expect(await post(hook.url, { key: hook.key, body: '{"n":1}' })).toBe(503);
    const stream = await client.stream(hook.id);
    expect(await post(hook.url, { key: hook.key, body: '{"n":2}' })).toBe(200);
    const events = await client.waitForEvents(stream, 1);
    expect(events).toHaveLength(1);
    expect(record(events[0]?.["data"])["body"]).toBe('{"n":2}');
  });
});

await test("a delivered event matches the advertised payload schema and carries the posted body, digest, headers and time", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const stream = await client.stream(hook.id);
    const body = '{"action":"approve","item":7}';
    const before = Date.now();
    expect(
      await post(hook.url, {
        key: hook.key,
        body,
        contentType: "application/json; charset=utf-8",
        headers: { "user-agent": "bot-ui/1" },
      }),
    ).toBe(200);
    const [event] = await client.waitForEvents(stream, 1);
    if (event === undefined) throw new Error("expected an event");
    expect(event["name"]).toBe("webhook.received");
    expect(typeof event["eventId"]).toBe("string");
    expect(event["cursor"]).toMatch(/^c\d+$/);
    expect(Date.parse(String(event["timestamp"]))).toBeGreaterThanOrEqual(
      before - 1_000,
    );
    const data = record(event["data"]);
    expect(data).toEqual({
      hook: hook.id,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "bot-ui/1",
      },
      body_digest: createHash("sha256").update(body).digest("hex"),
      body,
      timestamp_ms: data["timestamp_ms"],
    });
    expect(Number(data["timestamp_ms"])).toBeGreaterThanOrEqual(before);
    const advertised = record(
      record(list((await client.result("events/list"))["events"])[0])[
        "payloadSchema"
      ],
    );
    expect(conforms(advertised, data)).toBe(true);
    expect(JSON.stringify(event)).not.toContain(hook.key);
    expect(JSON.stringify(event).toLowerCase()).not.toContain("authorization");
  });
});

await test("a POST with no user agent still carries a string for it", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const stream = await client.stream(hook.id);
    // fetch always sends a user agent, so send the request by hand without one.
    const { request } = await import("node:http");
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const url = new URL(hook.url);
      const outgoing = request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "POST",
          headers: {
            authorization: `Bearer ${hook.key}`,
            "content-type": "application/json",
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => {
            resolve(response.statusCode);
          });
        },
      );
      outgoing.on("error", reject);
      outgoing.end("{}");
    });
    expect(status).toBe(200);
    const [event] = await client.waitForEvents(stream, 1);
    expect(record(record(event?.["data"])["headers"])["user-agent"]).toBe("");
  });
});

await test("a stream receives only its own hook's events", async () => {
  await withServer(async ({ client, ui }) => {
    const a = await create(client, ui, "alpha");
    const b = await create(client, ui, "beta");
    const streamA = await client.stream(a.id);
    const streamB = await client.stream(b.id);
    expect(await post(a.url, { key: a.key, body: '{"for":"a"}' })).toBe(200);
    expect(await post(b.url, { key: b.key, body: '{"for":"b"}' })).toBe(200);
    expect(await post(a.url, { key: a.key, body: '{"for":"a2"}' })).toBe(200);
    const eventsA = await client.waitForEvents(streamA, 2);
    const eventsB = await client.waitForEvents(streamB, 1);
    expect(
      eventsA.map((event) => record(record(event["data"]))["body"]),
    ).toEqual(['{"for":"a"}', '{"for":"a2"}']);
    expect(eventsB.map((event) => record(event["data"])["body"])).toEqual([
      '{"for":"b"}',
    ]);
    expect(await post(a.url, { key: b.key })).toBe(401);
    const listing = list(
      (await client.tool("webhook_list", {})).value["hooks"],
    );
    expect(listing.map((hook) => record(hook)["listening"])).toEqual([
      true,
      true,
    ]);
  });
});

await test("two streams on one hook both receive an event, and a cancelled stream stops the 200", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const first = await client.stream(hook.id);
    const second = await client.stream(hook.id);
    expect(await post(hook.url, { key: hook.key })).toBe(200);
    await client.waitForEvents(first, 1);
    await client.waitForEvents(second, 1);
    client.cancel(first);
    client.cancel(second);
    // The cancellation is a notification with no reply, so the next request orders behind it.
    await client.result("ping");
    expect(await post(hook.url, { key: hook.key })).toBe(503);
    expect(
      record(list((await client.tool("webhook_list", {})).value["hooks"])[0])[
        "listening"
      ],
    ).toBe(false);
  });
});

await test("a stream that resumes with a cursor gets what it missed, and says when the buffer no longer reaches back", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const first = await client.stream(hook.id);
    for (const n of [1, 2, 3])
      expect(
        await post(hook.url, { key: hook.key, body: `{"n":${String(n)}}` }),
      ).toBe(200);
    const seen = await client.waitForEvents(first, 3);
    const cursors = seen.map((event) => String(event["cursor"]));
    client.cancel(first);
    await client.result("ping");

    const resumed = await client.stream(hook.id, { cursor: cursors[0] });
    const [active] = client.streamMessages(
      resumed,
      "notifications/events/active",
    );
    expect(active?.["cursor"]).toBe(cursors[0]);
    expect(active?.["truncated"]).toBe(false);
    expect(active?.["heartbeatMs"]).toBe(30_000);
    const replay = await client.waitForEvents(resumed, 2);
    expect(replay.map((event) => record(event["data"])["body"])).toEqual([
      '{"n":2}',
      '{"n":3}',
    ]);
    expect(replay.map((event) => event["cursor"])).toEqual(cursors.slice(1));

    const stale = await client.stream(hook.id, { cursor: "c0", maxAgeMs: -1 });
    await client.result("ping");
    expect(client.events(stale)).toEqual([]);

    const live = await client.stream(hook.id);
    await client.result("ping");
    expect(client.events(live)).toEqual([]);

    for (let n = 0; n < BUFFERED_EVENTS; n++)
      await post(hook.url, { key: hook.key, body: `{"fill":${String(n)}}` });
    await client.waitForEvents(live, BUFFERED_EVENTS);
    client.cancel(live);
    await client.result("ping");
    const late = await client.stream(hook.id, { cursor: cursors[0] });
    const [lateActive] = client.streamMessages(
      late,
      "notifications/events/active",
    );
    expect(lateActive?.["truncated"]).toBe(true);
    expect(await client.waitForEvents(late, BUFFERED_EVENTS)).toHaveLength(
      BUFFERED_EVENTS,
    );
  });
});

await test("a stream for an unknown hook, another event or a bad cursor is refused or starts at now", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const unknown = await client.stream("nope");
    expect(
      record(
        client.messages.find((message) => message["id"] === unknown)?.["error"],
      )["message"],
    ).toBe("No such webhook");
    const other = await client.request("events/stream", {
      name: "job.finished",
      arguments: { hook: hook.id },
    });
    expect(record(other["error"])["code"]).toBe(-32602);
    const bare = await client.request("events/stream", {
      name: WEBHOOK_EVENT,
    });
    expect(record(bare["error"])["message"]).toBe("No such webhook");
    const stream = await client.stream(hook.id, { cursor: "garbage" });
    const [active] = client.streamMessages(
      stream,
      "notifications/events/active",
    );
    expect(String(active?.["cursor"])).toMatch(/^c\d+$/);
  });
});

await test("heartbeats arrive on an open stream inside the granted interval", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const stream = await client.stream(hook.id);
    const beat = await client.until(
      () => client.streamMessages(stream, "notifications/events/heartbeat")[0],
      "a heartbeat",
    );
    expect(beat["cursor"]).toMatch(/^c\d+$/);
  });
});

await test("webhook_delete ends the hook's streams, answers 404 afterwards, and closes the port with the last hook", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui, "alpha");
    const keep = await create(client, ui, "beta");
    const stream = await client.stream(hook.id);
    expect(
      (await client.tool("webhook_delete", { id: "missing" })).isError,
    ).toBe(true);
    expect((await client.tool("webhook_delete", { id: 7 })).isError).toBe(true);
    expect(await client.tool("webhook_delete", { id: hook.id })).toMatchObject({
      value: { id: hook.id, deleted: true },
    });
    const ended = await client.until(
      () =>
        client.messages.find(
          (message) =>
            message["id"] === stream && message["error"] !== undefined,
        ),
      "the stream to end",
    );
    expect(record(ended["error"])["message"]).toContain("deleted");
    expect(await post(hook.url, { key: hook.key })).toBe(404);
    expect(await post(keep.url, { key: keep.key })).toBe(503);
    await client.tool("webhook_delete", { id: keep.id });
    const refused = await post(keep.url, { key: keep.key }).then(
      () => false,
      () => true,
    );
    expect(refused).toBe(true);
  });
});

await test("the port survives a restart, opens only while a hook exists, and hooks and keys still work", async () => {
  await withServer(async ({ client, ui, restart }) => {
    const hook = await create(client, ui);
    const port = new URL(hook.url).port;
    const next = await restart();
    const listing = list((await next.tool("webhook_list", {})).value["hooks"]);
    expect(record(listing[0])["url"]).toBe(hook.url);
    expect(new URL(hook.url).port).toBe(port);
    const stream = await next.stream(hook.id);
    expect(
      await post(hook.url, { key: hook.key, body: '{"again":true}' }),
    ).toBe(200);
    await next.waitForEvents(stream, 1);
    await next.tool("webhook_delete", { id: hook.id });
    const idle = await restart();
    await idle.result("ping");
    const closed = await post(hook.url, { key: hook.key }).then(
      () => false,
      () => true,
    );
    expect(closed).toBe(true);
    const again = await create(idle, ui, "second");
    expect(new URL(again.url).port).toBe(port);
  });
});

await test("a busy port the hooks depend on is reported, not taken over", async () => {
  await withServer(async ({ client, ui, restart, state }) => {
    const hook = await create(client, ui);
    await client.stop();
    const { createServer } = await import("node:net");
    const blocker = createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(Number(new URL(hook.url).port), "127.0.0.1", () => {
        resolve();
      });
    });
    try {
      const next = await restart();
      await next.result("ping");
      await next.until(
        () =>
          next.stderr.join("").includes("could not listen") ? true : undefined,
        "the listen failure to be logged",
      );
      const refused = await next.tool("webhook_create", {
        name: "other",
        config: path.join(ui, "other.json"),
      });
      expect(refused.isError).toBe(true);
      expect(
        await stat(path.join(ui, "other.json")).catch(() => undefined),
      ).toBeUndefined();
      expect(await readFile(path.join(state, "hooks.json"), "utf8")).toContain(
        hook.id,
      );
    } finally {
      await new Promise<void>((resolve) => {
        blocker.close(() => {
          resolve();
        });
      });
    }
  });
});

await test("a saved port nobody depends on yet moves when it is busy", async () => {
  await withServer(async ({ client, ui, restart, state }) => {
    const hook = await create(client, ui);
    const taken = Number(new URL(hook.url).port);
    await client.tool("webhook_delete", { id: hook.id });
    await client.stop();
    const { createServer } = await import("node:net");
    const blocker = createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(taken, "127.0.0.1", () => {
        resolve();
      });
    });
    try {
      const next = await restart();
      const created = await create(next, ui, "moved");
      expect(new URL(created.url).port).not.toBe(String(taken));
      expect(await readFile(path.join(state, "hooks.json"), "utf8")).toContain(
        new URL(created.url).port,
      );
    } finally {
      await new Promise<void>((resolve) => {
        blocker.close(() => {
          resolve();
        });
      });
    }
  });
});

await test("a state file that is not hooks is reported, not overwritten", async () => {
  await inTemp(async (root) => {
    const state = path.join(root, "state");
    await mkdir(state);
    await writeFile(path.join(state, "hooks.json"), '{"hooks":"nope"}');
    const client = Client.start(state);
    try {
      const refused = await client.tool("webhook_list", {});
      expect(refused.isError).toBe(true);
      expect(refused.value["error"]).toContain("not a webhook state file");
      expect(await readFile(path.join(state, "hooks.json"), "utf8")).toBe(
        '{"hooks":"nope"}',
      );
    } finally {
      await client.stop();
    }
  });
});

await test("a state file with an id, digest, port or JSON that no hook could have is reported as not a webhook state file", async () => {
  const hook = {
    id: "a".repeat(32),
    name: "review-queue",
    keyDigest: "b".repeat(64),
    created: 1,
  };
  const states: [string, string][] = [
    ["not json", "{"],
    [
      "a short digest",
      JSON.stringify({ hooks: [{ ...hook, keyDigest: "ab" }] }),
    ],
    [
      "a non-hex digest",
      JSON.stringify({ hooks: [{ ...hook, keyDigest: "z".repeat(64) }] }),
    ],
    [
      "an id that is not 32 hex",
      JSON.stringify({ hooks: [{ ...hook, id: "../x" }] }),
    ],
    [
      "a name that is not kebab-case",
      JSON.stringify({ hooks: [{ ...hook, name: "Bad Name" }] }),
    ],
    [
      "a duplicate id",
      JSON.stringify({ hooks: [hook, { ...hook, name: "other" }] }),
    ],
    ["a fractional port", JSON.stringify({ port: 1.5, hooks: [hook] })],
    ["port 0", JSON.stringify({ port: 0, hooks: [hook] })],
    ["a port over 65535", JSON.stringify({ port: 70000, hooks: [hook] })],
    ["a string port", JSON.stringify({ port: "80", hooks: [hook] })],
  ];
  for (const [label, text] of states)
    await inTemp(async (root) => {
      await writeFile(path.join(root, "hooks.json"), text);
      const failure = await new HookStore(root).load().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect([label, failure instanceof WebhookError]).toEqual([label, true]);
      expect(failure instanceof Error ? failure.message : "").toContain(
        "is not a webhook state file",
      );
    });
  await inTemp(async (root) => {
    await writeFile(
      path.join(root, "hooks.json"),
      JSON.stringify({ port: 65535, hooks: [hook] }),
    );
    expect((await new HookStore(root).load()).hooks).toEqual([hook]);
  });
});

await test("an expected failure is a tool error result, and a program defect is a generic internal error with the stack on stderr only", async () => {
  await inTemp(async (root) => {
    const sent: Message[] = [];
    const server = new WebhookServer(path.join(root, "state"), (message) => {
      sent.push(message);
    });
    const written: string[] = [];
    const stderr = mock.method(process.stderr, "write", (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    let next = 1;
    const call = async (name: string) => {
      const id = next++;
      await server.handle({
        id,
        method: "tools/call",
        params: { name, arguments: {} },
      });
      return record(sent.find((message) => message["id"] === id));
    };
    try {
      const denied = mock.method(HookStore.prototype, "load", () =>
        Promise.reject(systemError("EACCES", "EACCES: permission denied")),
      );
      const expected = await call("webhook_list");
      denied.mock.restore();
      const result = record(expected["result"]);
      expect(result["isError"]).toBe(true);
      expect(String(record(list(result["content"])[0])["text"])).toContain(
        "EACCES",
      );
      expect(written.join("")).not.toContain("    at ");

      const broken = mock.method(HookStore.prototype, "load", () =>
        Promise.reject(new TypeError("secret internal detail")),
      );
      const defect = await call("webhook_list");
      broken.mock.restore();
      expect(defect["result"]).toBeUndefined();
      expect(defect["error"]).toEqual({
        code: -32603,
        message: "Internal error",
      });
      expect(JSON.stringify(sent)).not.toContain("secret internal detail");
      const logged = written.join("");
      expect(logged).toContain("TypeError: secret internal detail");
      expect(logged).toContain("    at ");
    } finally {
      stderr.mock.restore();
      await server.stop();
    }
  });
});

await test("an HTTP request that hits a program defect is a generic 500 with the stack on stderr only", async () => {
  await inTemp(async (root) => {
    const ui = path.join(root, "ui");
    await mkdir(ui);
    const sent: Message[] = [];
    const server = new WebhookServer(path.join(root, "state"), (message) => {
      sent.push(message);
    });
    const written: string[] = [];
    try {
      await server.handle({
        id: 1,
        method: "tools/call",
        params: {
          name: "webhook_create",
          arguments: { name: "alpha", config: path.join(ui, "a.json") },
        },
      });
      const text = record(
        list(record(record(sent[0])["result"])["content"])[0],
      )["text"];
      const url = String(record(JSON.parse(String(text)))["url"]);
      const stderr = mock.method(process.stderr, "write", (chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
      const broken = mock.method(HookStore.prototype, "load", () =>
        Promise.reject(new TypeError("secret internal detail")),
      );
      let status: number;
      let body: string;
      try {
        const response = await fetch(url, { method: "POST", body: "{}" });
        status = response.status;
        body = await response.text();
      } finally {
        broken.mock.restore();
        stderr.mock.restore();
      }
      expect(status).toBe(500);
      expect(body).toBe("internal error\n");
      expect(written.join("")).toContain("TypeError: secret internal detail");
    } finally {
      await server.stop();
    }
  });
});

await test("a body that is not UTF-8 is refused, so a delivered body always matches its digest", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const stream = await client.stream(hook.id);
    const key = hook.key;
    const invalid = new Uint8Array([
      0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
    ]);
    expect(await post(hook.url, { key, body: invalid })).toBe(400);
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    expect(await post(hook.url, { key, body: withBom })).toBe(400);
    const body = '{"text":"héllo ✓"}';
    expect(await post(hook.url, { key, body })).toBe(200);
    const [event] = await client.waitForEvents(stream, 1);
    const data = record(event?.["data"]);
    expect(data["body"]).toBe(body);
    expect(data["body_digest"]).toBe(
      createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex"),
    );
    expect(client.events(stream)).toHaveLength(1);
  });
});

await test("a sender that disconnects mid-body is not logged as a failure, and the server keeps serving", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const stream = await client.stream(hook.id);
    const { connect } = await import("node:net");
    const url = new URL(hook.url);
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(
          `POST ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${hook.key}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"part`,
          () => {
            socket.destroy();
          },
        );
      });
      socket.on("error", reject);
      socket.on("close", () => {
        resolve();
      });
    });
    expect(await post(hook.url, { key: hook.key, body: '{"n":1}' })).toBe(200);
    await client.waitForEvents(stream, 1);
    expect(client.stderr.join("")).not.toContain("request failed");
    expect(client.events(stream)).toHaveLength(1);
  });
});

await test("a cursor that is not a safe integer starts the stream at now with a well-formed cursor", async () => {
  await withServer(async ({ client, ui }) => {
    const hook = await create(client, ui);
    const stream = await client.stream(hook.id, {
      cursor: `c${"9".repeat(400)}`,
    });
    const [active] = client.streamMessages(
      stream,
      "notifications/events/active",
    );
    expect(String(active?.["cursor"])).toMatch(/^c\d+$/);
    expect(
      Number.isSafeInteger(Number(String(active?.["cursor"]).slice(1))),
    ).toBe(true);
  });
});

await test("a request with an id but no method name is an invalid request, and a message that is not JSON-RPC is logged", async () => {
  await withServer(async ({ client }) => {
    const invalid = await client.request("ignored");
    expect(invalid["id"]).toBeDefined();
    client.send({ id: 800, method: 7 });
    const refused = await client.until(
      () => client.messages.find((message) => message["id"] === 800),
      "the invalid request answer",
    );
    expect(record(refused["error"])["code"]).toBe(-32600);
    client.child.stdin?.write(
      `${JSON.stringify({ id: 801, method: "ping" })}\n`,
    );
    await client.until(
      () =>
        client.stderr.join("").includes("not JSON-RPC 2.0") ? true : undefined,
      "the non-JSON-RPC message to be reported",
    );
    expect(await client.result("ping")).toEqual({ resultType: "complete" });
    expect(client.messages.some((message) => message["id"] === 801)).toBe(
      false,
    );
  });
});

await test("the state directory defaults to OpenCode's data home, under pstack/webhooks", () => {
  expect(
    webhookDirectory({ XDG_DATA_HOME: "/data", [WEBHOOK_DIR_ENV]: "" }),
  ).toBe("/data/opencode/pstack/webhooks");
  expect(webhookDirectory({ [WEBHOOK_DIR_ENV]: "/somewhere/else" })).toBe(
    "/somewhere/else",
  );
  expect(webhookDirectory({})).toMatch(
    /\.local\/share\/opencode\/pstack\/webhooks$/,
  );
  expect(webhookDirectory({ XDG_DATA_HOME: "" })).toMatch(
    /\.local\/share\/opencode\/pstack\/webhooks$/,
  );
});

await test("the plugin registers one pooled, project-independent local 2026-07-28 MCP server, and keeps a user's definition of the same name", async () => {
  const run = async (initial: Record<string, unknown>) => {
    const servers = new Map(Object.entries(initial));
    const ctx: unknown = {
      mcp: {
        transform: (apply: (editor: unknown) => void) => {
          apply({
            get: (name: string) => servers.get(name),
            set: (name: string, config: unknown) => servers.set(name, config),
          });
          return Promise.resolve(() => undefined);
        },
      },
    };
    if (!isMcpCtx(ctx)) throw new Error("the fake context has no mcp domain");
    await registerWebhookServer(ctx, { XDG_DATA_HOME: "/data" });
    return servers;
  };
  const registered = await run({});
  expect(registered.get(WEBHOOK_SERVER)).toEqual({
    type: "local",
    command: [process.execPath, SERVER_FILE],
    cwd: homedir(),
    pool: true,
    environment: {
      BUN_BE_BUN: "1",
      PSTACK_WEBHOOKS_DIR: "/data/opencode/pstack/webhooks",
    },
    protocol: "2026-07-28",
  });
  const user = { type: "local", command: ["mine"] };
  expect((await run({ [WEBHOOK_SERVER]: user })).get(WEBHOOK_SERVER)).toBe(
    user,
  );
});

function isMcpCtx(value: unknown): value is Ctx {
  return (
    isRecord(value) &&
    isRecord(value["mcp"]) &&
    typeof value["mcp"]["transform"] === "function"
  );
}

function conforms(schema: Record<string, unknown>, value: unknown): boolean {
  switch (schema["type"]) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object": {
      if (!isRecord(value)) return false;
      const properties = record(schema["properties"]);
      const required = list(schema["required"] ?? []);
      return (
        required.every((key) => typeof key === "string" && key in value) &&
        (schema["additionalProperties"] !== false ||
          Object.keys(value).every((key) => key in properties)) &&
        Object.entries(properties).every(
          ([key, child]) =>
            !(key in value) || conforms(record(child), value[key]),
        )
      );
    }
    default:
      return false;
  }
}
