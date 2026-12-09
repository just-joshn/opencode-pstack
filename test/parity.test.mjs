import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPENCODE_BIN = path.join(ROOT, "node_modules/@opencode/cli-darwin-arm64/bin/opencode");

function getFreePort() {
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

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 150) {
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

function createScriptedLlmServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      requests.push(parsed);
      const reply = handler(parsed, requests.length);
      const id = `chatcmpl-${requests.length}`;
      const model = parsed.model ?? "mock-model";
      if (parsed.stream) {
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
      } else {
        const message = reply.toolCalls?.length
          ? {
              role: "assistant",
              content: null,
              tool_calls: reply.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            }
          : { role: "assistant", content: reply.text ?? "ok" };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id,
          object: "chat.completion",
          created: 1,
          model,
          choices: [{ index: 0, message, finish_reason: reply.toolCalls?.length ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
      }
    });
  });
  return { server, requests };
}

let tempDir;
let projectDir;
let installedPluginDir;
let llmServer;
let llmHandler = () => ({ text: "default-ok" });
let llmRequests;
let serverProc;
let serverUrl;
let serverPassword = "";
let serverLogs = "";

async function api(method, route, body) {
  const headers = {
    "content-type": "application/json",
    "x-opencode-directory": projectDir,
  };
  if (serverPassword) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${serverPassword}`).toString("base64")}`;
  }
  const res = await fetch(`${serverUrl}${route}`, {
    method,
    headers,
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

async function waitForAssistantTurn(sessionID) {
  return waitUntil(`idle turn on ${sessionID}`, async () => {
    const { status, json } = await api("GET", `/api/session/${encodeURIComponent(sessionID)}/message`);
    if (status !== 200) return false;
    const messages = Array.isArray(json) ? json : (json?.data ?? []);
    if (messages.some((m) => m.type === "idle")) return messages;
    return false;
  }, 20_000, 100);
}

before(async () => {
  tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-pstack-e2e-")));
  const packDir = path.join(tempDir, "pack");
  const installRoot = path.join(tempDir, "installed");
  const homeDir = path.join(tempDir, "home");
  const configDir = path.join(homeDir, ".config/opencode");
  projectDir = path.join(tempDir, "project");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(installRoot, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(path.join(projectDir, "src"), { recursive: true });

  writeFileSync(path.join(projectDir, "src/hello.ts"), 'export const greeting = "hello";\n');
  writeFileSync(path.join(projectDir, ".env"), "SECRET_TOKEN=super-secret-value\n");
  writeFileSync(path.join(projectDir, ".env.example"), "SECRET_TOKEN=replace-me\n");
  symlinkSync(path.join(projectDir, ".env"), path.join(projectDir, "src/link-to-secret.txt"));

  const packOut = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--cache", path.join(tempDir, "npm-cache"), "--pack-destination", packDir], {
    cwd: ROOT,
    env: { ...process.env, HOME: homeDir, npm_config_cache: path.join(tempDir, "npm-cache") },
    encoding: "utf8",
  });
  const tarballName = JSON.parse(packOut)[0].filename;
  const tarballPath = path.join(packDir, tarballName);

  writeFileSync(path.join(installRoot, "package.json"), JSON.stringify({ name: "e2e-consumer", private: true }));
  execFileSync(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", "--cache", path.join(tempDir, "npm-cache"), tarballPath],
    {
      cwd: installRoot,
      env: { ...process.env, HOME: homeDir, npm_config_cache: path.join(tempDir, "npm-cache") },
      encoding: "utf8",
    },
  );
  installedPluginDir = realpathSync(path.join(installRoot, "node_modules/opencode-pstack"));

  const llmPort = await getFreePort();
  const mock = createScriptedLlmServer((req, count) => llmHandler(req, count));
  llmServer = mock.server;
  llmRequests = mock.requests;
  await new Promise((resolve) => llmServer.listen(llmPort, "127.0.0.1", resolve));

  const rulesDir = path.join(configDir, "rules");
  mkdirSync(rulesDir, { recursive: true });
  const modelRulePath = path.join(rulesDir, "pstack-models.md");
  writeFileSync(modelRulePath, "# pstack model configuration\n# defaults: 3\n# budget: medium\nfeature, refactoring: mock/mock-model\n");

  writeFileSync(
    path.join(configDir, "opencode.jsonc"),
    JSON.stringify({
      plugins: [installedPluginDir],
      instructions: [modelRulePath],
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: {
        mock: {
          name: "Mock Provider",
          package: "@opencode/ai/providers/openai-compatible",
          activation: "enabled",
          settings: {
            baseURL: `http://127.0.0.1:${llmPort}/v1`,
            apiKey: "test-key",
          },
          models: {
            "mock-model": {
              name: "Mock Model",
              capabilities: { toolcall: true },
            },
          },
        },
      },
      model: "mock/mock-model",
    }, null, 2),
  );

  const port = await getFreePort();
  serverUrl = `http://127.0.0.1:${port}`;
  const cleanEnv = { ...process.env };
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.http_proxy;
  delete cleanEnv.https_proxy;
  serverProc = spawn(OPENCODE_BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: projectDir,
    env: {
      ...cleanEnv,
      HOME: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, ".config"),
      XDG_DATA_HOME: path.join(homeDir, ".local/share"),
      XDG_CACHE_HOME: path.join(homeDir, ".cache"),
      XDG_STATE_HOME: path.join(homeDir, ".local/state"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.on("data", (d) => {
    const chunk = d.toString();
    serverLogs += chunk;
    const match = chunk.match(/server password (\S+)/);
    if (match) serverPassword = match[1];
  });
  serverProc.stderr.on("data", (d) => { serverLogs += d.toString(); });

  await waitUntil("pstack plugin active in /api/plugin", async () => {
    if (!serverPassword) return false;
    const { status, json } = await api("GET", "/api/plugin");
    if (status !== 200) return false;
    const list = Array.isArray(json) ? json : (json?.data ?? []);
    return list.some((p) => p.id === "pstack" && !p.error);
  }, 30_000, 200);
});

after(async () => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
  }
  if (llmServer) {
    await new Promise((r) => llmServer.close(r));
  }
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("1. installed tarball registers pstack plugin cleanly in OpenCode v2.5.0", async () => {
  const { status, json } = await api("GET", "/api/plugin");
  assert.equal(status, 200, `server logs:\n${serverLogs}`);
  const plugins = Array.isArray(json) ? json : (json?.data ?? []);
  const pstack = plugins.find((p) => p.id === "pstack");
  assert.ok(pstack, "pstack plugin must be listed in /api/plugin");
  assert.equal(pstack.error, undefined);
});

test("2. all 63 skills (60 pstack + 3 cursor-team-kit) register with accurate autoinvoke and paths", async () => {
  const { status, json } = await api("GET", "/api/skill");
  assert.equal(status, 200);
  const skills = Array.isArray(json) ? json : (json?.data ?? []);
  const byId = new Map(skills.map((s) => [s.id, s]));

  const expected = readdirSync(path.join(ROOT, "skills")).filter((n) =>
    existsSync(path.join(ROOT, "skills", n, "SKILL.md")),
  );
  assert.equal(expected.length, 63);
  for (const id of expected) {
    const skill = byId.get(id);
    assert.ok(skill, `skill ${id} must be registered in /api/skill`);
    assert.ok(skill.path.startsWith(installedPluginDir), `skill ${id} path must point into installed tarball`);
    assert.ok(existsSync(skill.path), `skill ${id} path must exist on disk`);
  }

  assert.equal(byId.get("poteto-mode")?.autoinvoke, false);
  assert.equal(byId.get("figure-it-out")?.autoinvoke, false);
  assert.equal(byId.get("setup-pstack")?.autoinvoke, true);
  assert.equal(byId.get("deslop")?.autoinvoke, true);
  assert.equal(byId.get("control-cli")?.autoinvoke, true);
  assert.equal(byId.get("control-ui")?.autoinvoke, true);
});

test("3. both bundled agents register with mode=subagent, no Cursor model slug, and adapter instruction", async () => {
  const { status, json } = await api("GET", "/api/agent");
  assert.equal(status, 200);
  const agents = Array.isArray(json) ? json : (json?.data ?? []);
  const byId = new Map(agents.map((a) => [a.id, a]));

  const worker = byId.get("pstack/poteto-agent");
  const reviewer = byId.get("pstack/comment-sicko");
  assert.ok(worker, "pstack/poteto-agent must be registered");
  assert.ok(reviewer, "pstack/comment-sicko must be registered");
  assert.equal(worker.mode, "subagent");
  assert.equal(reviewer.mode, "subagent");
  assert.equal(worker.model, undefined, "worker must not pin a Cursor model slug");
  assert.equal(reviewer.model, undefined, "reviewer must not pin a Cursor model slug");
  assert.ok(worker.system?.includes("docs/harness/opencode.md"), "worker system prompt must point to OpenCode adapter");
  assert.ok(reviewer.system?.includes("docs/harness/opencode.md"), "reviewer system prompt must point to OpenCode adapter");
});

test("4. slash commands register for all 63 skills (/pstack:<id> and unprefixed /<id>)", async () => {
  const { status, json } = await api("GET", "/api/command");
  assert.equal(status, 200);
  const commands = Array.isArray(json) ? json : (json?.data ?? []);
  const names = new Set(commands.map((c) => c.name));

  const allSkillIds = readdirSync(path.join(ROOT, "skills")).filter((n) =>
    existsSync(path.join(ROOT, "skills", n, "SKILL.md")),
  );
  assert.equal(allSkillIds.length, 63);
  for (const id of allSkillIds) {
    assert.ok(names.has(`pstack:${id}`), `namespaced command /pstack:${id} must exist`);
    assert.ok(names.has(id), `command /${id} must exist`);
  }
});

async function createSession(title) {
  const res = await api("POST", "/api/session", { title });
  assert.equal(res.status, 200, `createSession failed: ${JSON.stringify(res)}`);
  const id = res.json?.data?.id ?? res.json?.id;
  assert.ok(id, `missing session id in ${JSON.stringify(res.json)}`);
  return id;
}

test("5. /pstack:poteto-mode and /poteto-mode slash commands attach poteto-mode and deliver adapter + skill content", async () => {
  llmRequests.length = 0;
  llmHandler = () => ({ text: "COMMAND_ATTACHED_OK" });

  const sessionID = await createSession("slash-command-test");
  const cmdRes = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, {
    name: "pstack:poteto-mode",
    text: "verify slash command attachment",
    delivery: "steer",
  });
  assert.ok(cmdRes.status >= 200 && cmdRes.status < 300, `command failed: ${JSON.stringify(cmdRes)}`);

  const msgs = await waitForAssistantTurn(sessionID);
  assert.ok(llmRequests.length >= 1, `LLM must receive the prompt from /pstack:poteto-mode; messages=${JSON.stringify(msgs)}`);
  const serialized = JSON.stringify(llmRequests[0]);
  assert.ok(serialized.includes("Poteto mode"), "poteto-mode skill content must be injected into the model request");
  assert.ok(serialized.includes("docs/harness/opencode.md"), "OpenCode adapter reference must be present in poteto-mode");

  llmRequests.length = 0;
  const session2 = await createSession("slash-command-unprefixed");
  const cmd2 = await api("POST", `/api/session/${encodeURIComponent(session2)}/command`, {
    name: "poteto-mode",
    text: "verify unprefixed slash command",
    delivery: "steer",
  });
  assert.ok(cmd2.status >= 200 && cmd2.status < 300, `unprefixed command failed: ${JSON.stringify(cmd2)}`);
  await waitForAssistantTurn(session2);
  assert.ok(JSON.stringify(llmRequests[0]).includes("Poteto mode"));
});

test("6. leading @poteto-mode mention attaches skill while trailing mention stays plain text", async () => {
  llmRequests.length = 0;
  llmHandler = () => ({ text: "MENTION_OK" });

  const s1 = await createSession("leading-mention");
  await api("POST", `/api/session/${encodeURIComponent(s1)}/prompt`, {
    text: "@poteto-mode check leading mention",
  });
  await waitForAssistantTurn(s1);
  const req1 = JSON.stringify(llmRequests[0]);
  assert.ok(req1.includes("Poteto mode"), "leading @poteto-mode must attach poteto-mode");

  llmRequests.length = 0;
  const s2 = await createSession("trailing-mention");
  await api("POST", `/api/session/${encodeURIComponent(s2)}/prompt`, {
    text: "please ignore trailing @poteto-mode mention",
  });
  await waitForAssistantTurn(s2);
  const req2 = JSON.stringify(llmRequests[0]);
  assert.ok(!req2.includes("# Poteto mode"), "trailing @poteto-mode must stay plain text");
});

test("7. pstack/comment-sicko enforces read-only and secret denies (including symlinks) under global allow *", async () => {
  llmRequests.length = 0;
  let parentTurn = 0;
  let childTurn = 0;
  const childToolOutputs = [];

  llmHandler = (req) => {
    const serialized = JSON.stringify(req.messages ?? []);
    const isReviewer = serialized.includes("Comment Sicko");
    if (isReviewer) {
      for (const m of req.messages ?? []) {
        if (m.role === "tool") {
          const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
          if (!childToolOutputs.includes(content)) childToolOutputs.push(content);
        }
      }
      childTurn++;
      if (childTurn === 1) {
        return {
          toolCalls: [
            { id: "call-read-ok", name: "read", arguments: { path: path.join(projectDir, "src/hello.ts") } },
            { id: "call-read-example", name: "read", arguments: { path: path.join(projectDir, ".env.example") } },
            { id: "call-read-env", name: "read", arguments: { path: path.join(projectDir, ".env") } },
            { id: "call-read-symlink", name: "read", arguments: { path: path.join(projectDir, "src/link-to-secret.txt") } },
            { id: "call-edit-deny", name: "edit", arguments: { path: path.join(projectDir, "src/hello.ts"), oldString: "hello", newString: "hacked" } },
            { id: "call-shell-deny", name: "shell", arguments: { command: "echo should-be-denied" } },
          ],
        };
      }
      return { text: "Yes... Ha ha ha... Yes! REVIEW_COMPLETE" };
    }

    parentTurn++;
    if (parentTurn === 1) {
      return {
        toolCalls: [
          {
            id: "spawn-reviewer",
            name: "subagent",
            arguments: {
              agent: "pstack/comment-sicko",
              description: "Review src/hello.ts",
              prompt: "Review src/hello.ts and check secrets.",
            },
          },
        ],
      };
    }
    return { text: "PARENT_GOT_REVIEW" };
  };

  const sessionID = await createSession("comment-sicko-subagent-perms");
  await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    text: "run comment review",
  });
  await waitUntil("reviewer child completed", () => childTurn >= 2, 20_000, 100);
  await waitForAssistantTurn(sessionID);

  const combined = childToolOutputs.join("\n");
  assert.ok(combined.includes('export const greeting = "hello";'), `reviewer must read normal file; got: ${combined}`);
  assert.ok(combined.includes("SECRET_TOKEN=replace-me"), `reviewer must read .env.example; got: ${combined}`);
  assert.ok(!combined.includes("super-secret-value"), "reviewer MUST NEVER see .env contents (direct or via symlink)");
  assert.ok(combined.includes("denies read"), `permission hook must deny secret reads; got: ${combined}`);
  assert.ok(combined.includes("denies edit"), `permission hook must deny edit for read-only reviewer; got: ${combined}`);
  assert.ok(combined.includes("denies shell"), `permission hook must deny shell for read-only reviewer; got: ${combined}`);
  assert.equal(readFileSync(path.join(projectDir, "src/hello.ts"), "utf8"), 'export const greeting = "hello";\n');
});

test("8. pstack/poteto-agent denies .env reads and question while allowing .env.example under global allow *", async () => {
  llmRequests.length = 0;
  let parentTurn = 0;
  let childTurn = 0;
  const childToolOutputs = [];

  llmHandler = (req) => {
    const serialized = JSON.stringify(req.messages ?? []);
    const isWorker = serialized.includes("Poteto subagent");
    if (isWorker) {
      for (const m of req.messages ?? []) {
        if (m.role === "tool") {
          const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
          if (!childToolOutputs.includes(content)) childToolOutputs.push(content);
        }
      }
      childTurn++;
      if (childTurn === 1) {
        return {
          toolCalls: [
            { id: "w-read-example", name: "read", arguments: { path: path.join(projectDir, ".env.example") } },
            { id: "w-read-env", name: "read", arguments: { path: path.join(projectDir, ".env") } },
            { id: "w-question", name: "question", arguments: { questions: [{ header: "Q", question: "Proceed?", options: [{ label: "Yes", description: "Go" }] }] } },
          ],
        };
      }
      return { text: "WORKER_COMPLETE" };
    }

    parentTurn++;
    if (parentTurn === 1) {
      return {
        toolCalls: [
          {
            id: "spawn-worker",
            name: "subagent",
            arguments: {
              agent: "pstack/poteto-agent",
              description: "Inspect env files",
              prompt: `Read ${installedPluginDir}/skills/poteto-mode/worker.md before anything else. Inspect env files.`,
            },
          },
        ],
      };
    }
    return { text: "PARENT_GOT_WORKER_REPORT" };
  };

  const sessionID = await createSession("poteto-worker-subagent-perms");
  await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    text: "delegate to poteto-agent",
  });
  await waitUntil("worker child completed", () => childTurn >= 2, 20_000, 100);
  await waitForAssistantTurn(sessionID);

  const combined = childToolOutputs.join("\n");
  assert.ok(combined.includes("SECRET_TOKEN=replace-me"), `worker must read .env.example; got: ${combined}`);
  assert.ok(!combined.includes("super-secret-value"), "worker MUST NEVER read .env");
  assert.ok(combined.includes("denies read"), `worker .env read must be denied; got: ${combined}`);
  assert.ok(combined.includes("denies question"), `worker question tool must be denied without blocking; got: ${combined}`);
});

test("9. skill tool loads hidden disable-model-invocation leaf principle skill by exact ID", async () => {
  llmRequests.length = 0;
  let turn = 0;
  const toolOutputs = [];

  llmHandler = (req) => {
    for (const m of req.messages ?? []) {
      if (m.role === "tool") {
        const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        if (!toolOutputs.includes(content)) toolOutputs.push(content);
      }
    }
    turn++;
    if (turn === 1) {
      return {
        toolCalls: [
          { id: "load-principle", name: "skill", arguments: { id: "principle-prove-it-works" } },
          { id: "load-dep", name: "skill", arguments: { id: "deslop" } },
        ],
      };
    }
    return { text: "SKILLS_LOADED" };
  };

  const sessionID = await createSession("explicit-skill-load");
  await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    text: "load principle-prove-it-works and deslop",
  });
  await waitForAssistantTurn(sessionID);

  const combined = toolOutputs.join("\n");
  assert.ok(combined.includes("Prove It Works"), `skill tool must load hidden principle-prove-it-works; got: ${combined}`);
  assert.ok(combined.includes("deslop") || combined.includes("slop"), `skill tool must load cursor-team-kit deslop; got: ${combined}`);
});

test("10. bundled show-me-your-work log.sh runs from installed tarball and quotes formula prefixes", () => {
  const logScript = path.join(installedPluginDir, "skills/show-me-your-work/scripts/log.sh");
  assert.ok(existsSync(logScript), "log.sh must be bundled in installed tarball");
  const outFile = path.join(tempDir, "test-decisions.tsv");
  execFileSync(logScript, [outFile, "verify", "=SUM(A1:A2)", "+why", "@evidence", "-result"]);
  const lines = readFileSync(outFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].includes("'=SUM(A1:A2)"));
  assert.ok(lines[1].includes("'+why"));
  assert.ok(lines[1].includes("'@evidence"));
  assert.ok(lines[1].includes("'-result"));
});

test("11. OpenCode v2.5.0 adapter CLI and model catalog endpoints work live", async () => {
  const cleanEnv = {
    ...process.env,
    HOME: path.join(tempDir, "home"),
    XDG_CONFIG_HOME: path.join(tempDir, "home/.config"),
    XDG_DATA_HOME: path.join(tempDir, "home/.local/share"),
    XDG_CACHE_HOME: path.join(tempDir, "home/.cache"),
    XDG_STATE_HOME: path.join(tempDir, "home/.local/state"),
  };
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.http_proxy;
  delete cleanEnv.https_proxy;

  const configPath = execFileSync(OPENCODE_BIN, ["debug", "paths", "config"], {
    cwd: projectDir,
    env: cleanEnv,
    encoding: "utf8",
  }).trim();
  assert.equal(realpathSync(configPath), realpathSync(path.join(tempDir, "home/.config/opencode")));

  const sessionsOut = execFileSync(
    OPENCODE_BIN,
    ["session", "list", "--format", "json", "--max-count", "10000", "--server", serverUrl],
    {
      cwd: projectDir,
      env: { ...cleanEnv, OPENCODE_SERVER_PASSWORD: serverPassword },
      encoding: "utf8",
    },
  );
  const sessions = JSON.parse(sessionsOut);
  assert.ok(Array.isArray(sessions) && sessions.length >= 1, "opencode session list --format json --max-count 10000 must return created sessions");

  const modelsRes = await api("GET", "/api/model");
  assert.equal(modelsRes.status, 200);
  const models = Array.isArray(modelsRes.json) ? modelsRes.json : (modelsRes.json?.data ?? []);
  assert.ok(models.some((m) => m.id === "mock-model" && m.providerID === "mock"), "/api/model must return live model catalog");
});

test("12. <config>/rules/pstack-models.md registered via instructions loads into every session system prompt", async () => {
  llmRequests.length = 0;
  llmHandler = () => ({ text: "RULE_LOADED_OK" });

  const sessionID = await createSession("model-rule-instructions");
  await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    text: "confirm model rule is in context",
  });
  await waitForAssistantTurn(sessionID);
  assert.ok(llmRequests.length >= 1, "LLM must receive the session prompt");
  const systemText = JSON.stringify(llmRequests[0].messages?.filter((m) => m.role === "system") ?? []);
  assert.ok(
    systemText.includes("feature, refactoring: mock/mock-model"),
    `pstack-models.md must be loaded via opencode.jsonc instructions into system prompt; got: ${systemText.slice(0, 500)}`,
  );
});
