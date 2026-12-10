import { execFile, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OPENCODE_BIN = path.join(ROOT, "node_modules/.bin", process.platform === "win32" ? "opencode.cmd" : "opencode");

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

export function isolatedEnv(homeDir, extra = {}) {
  const env = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_DATA_HOME: path.join(homeDir, ".local/share"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    XDG_STATE_HOME: path.join(homeDir, ".local/state"),
    ...extra,
  };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "OPENCODE_SERVER_PASSWORD"]) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

export function run(file, args, { cwd, env, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, timeout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr, error: err });
    });
  });
}

export const listOf = (json) => (Array.isArray(json) ? json : (json?.data ?? []));

export const messageText = (m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));

export const CHILD_PREFIX = "You are a subagent spawned by another session.";

export function childTask(req) {
  return (req.messages ?? []).filter((m) => m.role === "user").map(messageText).find((text) => text.includes(CHILD_PREFIX));
}

export function lastMessageIncludes(req, role, needle) {
  const last = (req.messages ?? []).at(-1);
  return last?.role === role && messageText(last).includes(needle);
}

export const countOf = (haystack, needle) => haystack.split(needle).length - 1;

export function createMockLlm() {
  const requests = [];
  const hangs = new Set();
  let handler = () => ({ text: "default-ok" });

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      const parsed = JSON.parse(body || "{}");
      requests.push(parsed);
      const reply = parsed.tools?.length ? await handler(parsed) : { text: "Mock title" };
      if (reply.hang) {
        await new Promise((resolve) => {
          hangs.add(resolve);
          res.on("close", resolve);
        });
        if (res.destroyed || res.writableEnded) return;
      }
      if (res.destroyed) return;
      if (reply.status) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: reply.message ?? "mock failure", type: "invalid_request_error" } }));
        return;
      }
      const id = `chatcmpl-${requests.length}`;
      const model = parsed.model ?? "mock-model";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sendChunk = (delta, finishReason = null) => {
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
      };
      if (reply.toolCalls?.length) {
        sendChunk({
          role: "assistant",
          tool_calls: reply.toolCalls.map((tc, index) => ({
            index,
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });
        sendChunk({}, "tool_calls");
      } else {
        sendChunk({ role: "assistant", content: reply.text ?? "ok" });
        sendChunk({}, "stop");
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return {
    server,
    requests,
    agentTurns: () => requests.filter((r) => r.tools?.length),
    handle(fn) {
      handler = fn;
    },
    releaseHangs() {
      for (const resolve of hangs) resolve();
      hangs.clear();
    },
    async listen(port) {
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    },
    async close() {
      this.releaseHangs();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startServer({ cwd, env, ready }) {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const state = { url, password: "", logs: "", proc: undefined, directory: cwd };
  state.proc = spawn(OPENCODE_BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  state.proc.stdout.on("data", (d) => {
    state.logs += d.toString();
    const match = state.logs.match(/server password (\S+)\s/);
    if (match) state.password = match[1];
  });
  state.proc.stderr.on("data", (d) => {
    state.logs += d.toString();
  });
  state.api = (method, route, body) => api(state, method, route, body);
  state.stop = () => stopProcess(state.proc);
  await waitUntil("opencode server ready", async () => {
    if (!state.password) return false;
    const { status, json } = await state.api("GET", "/api/plugin");
    return status === 200 && ready(listOf(json));
  }, 60_000, 200).catch((err) => {
    throw new Error(`${err.message}\nserver logs:\n${state.logs}`);
  });
  return state;
}

async function api(state, method, route, body) {
  const res = await fetch(`${state.url}${route}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-opencode-directory": state.directory,
      authorization: `Basic ${Buffer.from(`opencode:${state.password}`).toString("base64")}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill("SIGTERM");
  const timer = setTimeout(() => proc.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}
