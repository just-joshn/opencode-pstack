import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = "@justjoshn/opencode-pstack";
const AGENT = "pstack/poteto-agent";
const MODEL_RULE_MARKER = "PSTACK_CUSTOM_CONFIG_RULE";

const text = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (part?.type === "text" ? part.text : ""))
          .join("\n")
      : "";

async function startScriptedModel() {
  const requests = [];
  const model = {
    requests,
    script: () => undefined,
    baseURL: "",
    close: () => {},
  };
  let counter = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          req.url.endsWith("/models")
            ? JSON.stringify({
                object: "list",
                data: [{ id: "test", object: "model" }],
              })
            : "{}",
        );
        return;
      }
      const chat = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(chat);
      const reply = model.script(chat) ?? { text: "Scripted reply." };
      const id = `chatcmpl-${++counter}`;
      const created = Math.floor(Date.now() / 1000);
      const call = reply.call && {
        id: `call_${counter}`,
        type: "function",
        function: {
          name: reply.call.name,
          arguments: JSON.stringify(reply.call.input),
        },
      };
      const usage = {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      };
      const finish = call ? "tool_calls" : "stop";
      if (chat.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model: chat.model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: call ? null : reply.text,
                  ...(call ? { tool_calls: [call] } : {}),
                },
                finish_reason: finish,
              },
            ],
            usage,
          }),
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const chunk = (choices, extra = {}) =>
        res.write(
          `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: chat.model, choices, ...extra })}\n\n`,
        );
      chunk([
        {
          index: 0,
          delta: call
            ? { role: "assistant", tool_calls: [{ index: 0, ...call }] }
            : { role: "assistant", content: reply.text },
          finish_reason: null,
        },
      ]);
      chunk([{ index: 0, delta: {}, finish_reason: finish }]);
      chunk([], { usage });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  model.baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  model.close = () => new Promise((resolve) => server.close(resolve));
  return model;
}

async function freePort() {
  const socket = createSocket();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function until(fn, label, attempts = 300) {
  let last;
  for (let n = 0; n < attempts; n++) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Not reached: ${label}${last ? ` (${last.message})` : ""}`);
}

let root;
let model;
let server;
let serverExit;
let serverLog = "";
let pkgDir;
let api;

before(async () => {
  root = await realpath(
    await mkdtemp(path.join(process.env.PSTACK_TEST_TMP ?? tmpdir(), "pstack-install-")),
  );
  const fixture = path.join(root, "fixture");
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const configDir = path.join(root, "custom-config");
  const rule = path.join(configDir, "rules", "pstack-models.md");
  await Promise.all([
    mkdir(fixture, { recursive: true }),
    mkdir(project),
    mkdir(home),
    mkdir(path.dirname(rule), { recursive: true }),
  ]);
  await writeFile(rule, `# ${MODEL_RULE_MARKER}\nbug-fix: scripted/delegate#medium\n`);
  await writeFile(path.join(configDir, "opencode.jsonc"), JSON.stringify({ instructions: [rule] }));

  let tarball = process.env.PSTACK_TEST_TARBALL;
  if (!tarball) {
    const packed = await run(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", fixture],
      { cwd: repo },
    );
    tarball = path.join(fixture, JSON.parse(packed.stdout)[0].filename);
  }
  await writeFile(
    path.join(fixture, "package.json"),
    JSON.stringify({ name: "fixture", private: true }),
  );
  await run(
    "npm",
    [
      "install",
      path.resolve(tarball),
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
    ],
    { cwd: fixture },
  );
  pkgDir = await realpath(path.join(fixture, "node_modules", PACKAGE));

  model = await startScriptedModel();
  const capabilities = { tools: true, input: ["text"], output: ["text"] };
  await writeFile(
    path.join(project, "opencode.json"),
    JSON.stringify({
      plugins: [pkgDir],
      model: "scripted/test",
      agents: {
        "poteto-agent": { mode: "primary", description: "Local primary agent" },
      },
      providers: {
        scripted: {
          name: "Scripted",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: model.baseURL, apiKey: "test" },
          models: {
            test: {
              name: "Scripted test",
              capabilities,
              limit: { context: 200_000, output: 8_192 },
            },
            delegate: {
              name: "Scripted delegate",
              capabilities,
              limit: { context: 200_000, output: 8_192 },
              variants: [{ id: "medium" }],
            },
          },
        },
      },
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "scripted", effect: "allow" },
      ],
    }),
  );

  const port = await freePort();
  const password = crypto.randomUUID();
  server = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: project,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        XDG_DATA_HOME: path.join(home, ".data"),
        XDG_STATE_HOME: path.join(home, ".state"),
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_PASSWORD: password,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverExit = new Promise((resolve) => server.once("close", resolve));
  server.on("error", (error) => (serverLog += `\n${error.message}`));
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    "content-type": "application/json",
  };
  api = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      headers,
      ...(body === undefined
        ? {}
        : { method: "POST", body: JSON.stringify(body) }),
    });
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok)
      throw new Error(`${route} ${response.status} ${JSON.stringify(value)}`);
    return value?.data ?? value;
  };
  await until(() => api("/api/skill"), "server ready");
});

after(async () => {
  server?.kill();
  await serverExit;
  await model?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

test("installed tarball registers the pstack plugin, skills and agents", async () => {
  try {
    const plugins = await until(async () => {
      const list = await api("/api/plugin");
      return list.some((plugin) => plugin.id === "pstack") && list;
    }, "plugin listed");
    assert.equal(
      plugins.find((plugin) => plugin.id === "pstack").state.status,
      "active",
    );

    const skills = await api("/api/skill");
    for (const id of ["poteto-mode", "setup-pstack"]) {
      const skill = skills.find((entry) => entry.id === id);
      assert.ok(skill, `skill ${id}`);
      assert.equal(
        await realpath(skill.path),
        path.join(pkgDir, "skills", id, "SKILL.md"),
      );
    }
    const poteto = await readFile(
      path.join(pkgDir, "skills/poteto-mode/SKILL.md"),
      "utf8",
    );
    assert.match(poteto, /docs\/harness\/opencode\.md/);
    await access(
      path.join(pkgDir, "skills/poteto-mode/scripts/watch-pr/watch-pr"),
      constants.X_OK,
    );
    await access(path.join(pkgDir, "plugin.json"));

    const agents = await api("/api/agent");
    for (const id of [AGENT, "pstack/comment-sicko"]) {
      assert.equal(
        agents.find((agent) => agent.id === id)?.mode,
        "subagent",
        id,
      );
    }
    assert.equal(agents.find(({ id }) => id === "poteto-agent")?.mode, "primary");
  } catch (error) {
    throw new Error(
      `${error.message}\n--- server log ---\n${serverLog.slice(-4000)}`,
      { cause: error },
    );
  }
});

test("poteto-mode attachment dispatches the bundled delegate alongside a local agent", async () => {
  const skills = await api("/api/skill");
  const skillPath = await realpath(
    skills.find((entry) => entry.id === "poteto-mode").path,
  );
  const adapter = path.resolve(
    path.dirname(skillPath),
    "../../docs/harness/opencode.md",
  );
  const adapterText = await readFile(adapter, "utf8");
  const marker = adapterText.split("\n").find((line) => line.trim()) ?? "";
  const worker = path.join(path.dirname(skillPath), "worker.md");
  let dispatched = false;

  model.script = (chat) => {
    if (!chat.tools?.length) return { text: "Install smoke" };
    const messages = chat.messages;
    const texts = messages.map((m) => text(m.content));
    if (
      texts.some(
        (t) =>
          t.includes("<background-result") && t.includes("INSTALL_CHILD_OK"),
      )
    )
      return { text: "INSTALL_PARENT_DONE" };
    if (
      texts.some((t) => t.includes("You are a subagent spawned by another session.")) &&
      texts.some((t) => t.includes("INSTALL_CHILD_PROBE"))
    ) {
      return {
        text: texts.some((t) => t.includes("The parent session owns the playbook"))
          ? "INSTALL_CHILD_OK"
          : "INSTALL_CHILD_WRONG_AGENT",
      };
    }
    if (!texts.some((t) => t.includes("INSTALL_PARENT_PROBE")))
      return undefined;
    if (!messages.some((m) => m.role === "tool"))
      return { call: { name: "read", input: { path: adapter, limit: 20 } } };
    if (!dispatched) {
      dispatched = true;
      return {
        call: {
          name: "subagent",
          input: {
            agent: AGENT,
            description: "Install smoke child",
            prompt: `Read ${worker} before anything else.\nINSTALL_CHILD_PROBE`,
            model: "scripted/delegate#medium",
          },
        },
      };
    }
    return { text: "Waiting for the child" };
  };

  const session = await api("/api/session", {
    model: { providerID: "scripted", id: "test" },
  });
  await api(`/api/session/${session.id}/prompt`, {
    text: "INSTALL_PARENT_PROBE",
    skills: [{ id: "poteto-mode" }],
  });

  const toolResult = await until(
    () =>
      model.requests
        .flatMap((r) => r.messages)
        .find((m) => m.role === "tool" && text(m.content).includes(marker)),
    "real read tool result",
  );
  assert.ok(text(toolResult.content).includes(marker));

  const withSkill = model.requests.find(
    (r) =>
      r.messages.some((m) =>
        text(m.content).includes("INSTALL_PARENT_PROBE"),
      ) && r.tools?.length,
  );
  assert.ok(
    withSkill.messages.some((m) =>
      text(m.content).includes("## Non-negotiables"),
    ),
    "skill body attached",
  );

  const child = await until(async () => {
    const children = await api(`/api/session?parentID=${session.id}`);
    return (Array.isArray(children) ? children : children.items)?.find(
      (s) => s.agent === AGENT,
    );
  }, "native child session");
  assert.deepEqual(child.model, {
    providerID: "scripted",
    id: "delegate",
    variant: "medium",
  });

  await until(
    () =>
      model.requests.some((r) =>
        r.messages.some(
          (m) =>
            text(m.content).includes("<background-result") &&
            text(m.content).includes("INSTALL_CHILD_OK"),
        ),
      ),
    "background report delivered to parent",
  );
});

test("setup-pstack sees the adapter pointer and the model rule in a custom config directory", async () => {
  const adapter = path.join(pkgDir, "docs/harness/opencode.md");
  model.script = (request) => {
    if (!request.tools?.length ||
        !request.messages.some((message) => text(message.content).includes("INSTALL_SETUP_PROBE"))) return;
    if (request.messages.some((message) => message.role === "tool")) return { text: "Setup probe" };
    return { call: { name: "read", input: { path: adapter } } };
  };

  const session = await api("/api/session", {
    model: { providerID: "scripted", id: "test" },
  });
  await api(`/api/session/${session.id}/prompt`, {
    text: "INSTALL_SETUP_PROBE",
    skills: [{ id: "setup-pstack" }],
  });
  const prompt = await until(
    () => model.requests.find(
      (request) =>
        request.tools?.length &&
        request.messages.some((message) => text(message.content).includes("INSTALL_SETUP_PROBE")),
    ),
    "model setup prompt",
  );
  assert.ok(
    prompt.messages.some(
      (message) => text(message.content).includes("docs/harness/opencode.md#setup-pstack"),
    ),
  );
  assert.ok(
    prompt.messages.some((message) => text(message.content).includes(MODEL_RULE_MARKER)),
    "the existing rule in the active config is present",
  );

  const instructions = await until(() => model.requests
    .flatMap(({ messages }) => messages)
    .find((message) => message.role === "tool" && text(message.content).includes("## setup-pstack")),
  "the installed adapter is read");
  assert.match(text(instructions.content), /opencode debug paths config/);
  assert.match(text(instructions.content), /<config>\/rules\/pstack-models\.md/);
  assert.match(text(instructions.content), /<config>\/pstack\/models\.json/);
});

test("packed helpers run read-only and repack without nested dependencies", async () => {
  const statechart = path.join(pkgDir, "skills/statechart/scripts/statechart");
  const watcher = path.join(pkgDir, "skills/poteto-mode/scripts/watch-pr/watch-pr");
  const bin = path.join(root, "node-only");
  const lean = path.join(repo, "skills/statechart/scripts/test/lean-corpus/Clean");
  const chart = path.join(root, "chart");
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, "node"));

  await run("chmod", ["-R", "a-w", pkgDir]);
  try {
    await run(statechart, [path.join(lean, "Clean.lean"), "main", "--out", chart], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        STATECHART_LEAN_REPLAY: lean,
      },
    });
    assert.match(await readFile(path.join(chart, "report.md"), "utf8"), /Closed proof/);

    const help = await run("bun", ["--no-install", watcher, "--help"], { cwd: root })
      .catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return run(
          "npm",
          ["exec", "--yes", "--package=bun@1.4.5", "--", "bun", "--no-install", watcher, "--help"],
          { cwd: root },
        );
      });
    assert.match(help.stdout, /^Usage: watch-pr /);
  } finally {
    await run("chmod", ["-R", "u+w", pkgDir]);
  }

  const nested = path.resolve(path.dirname(watcher), "../node_modules");
  await assert.rejects(access(nested), { code: "ENOENT" });
  await mkdir(path.join(nested, "example"), { recursive: true });
  await writeFile(path.join(nested, "example/index.js"), "export {};\n");
  const packed = await run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
  });
  const nestedFiles = JSON.parse(packed.stdout)[0].files.filter(
    (file) => file.path.split("/").includes("node_modules"),
  );
  assert.deepEqual(nestedFiles, []);
});
