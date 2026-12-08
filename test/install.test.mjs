import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  readdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = "@justjoshn/opencode-pstack";
const AGENT = "pstack/poteto-agent";
const REVIEW_MCP_TOOL = "review_probe_echo";

const text = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (part?.type === "text" ? part.text : ""))
          .join("\n")
      : "";

function replyToReviewMcp(res, request) {
  const results = {
    initialize: {
      protocolVersion: request.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "review-probe", version: "1.0.0" },
    },
    "tools/list": {
      tools: [{ name: "echo", description: "Echo a review marker", inputSchema: { type: "object" } }],
    },
    "tools/call": { content: [{ type: "text", text: "REVIEW_MCP_REACHED" }] },
  };
  if (request.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    jsonrpc: "2.0",
    id: request.id,
    ...(results[request.method]
      ? { result: results[request.method] }
      : { error: { code: -32601, message: "Method not found" } }),
  }));
}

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
      if (req.url === "/mcp") {
        if (req.method !== "POST") return res.writeHead(405).end();
        replyToReviewMcp(res, JSON.parse(Buffer.concat(chunks).toString("utf8")));
        return;
      }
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

const pluginReady = (call) => until(async () =>
  (await call("/api/plugin")).find(({ id }) => id === "pstack")?.state.status === "active", "pstack plugin active");

let root;
let model;
let server;
let serverExit;
let serverLog = "";
let pkgDir;
let api;
let cli;
let project;
let configDir;

before(async () => {
  root = await realpath(
    await mkdtemp(path.join(process.env.PSTACK_TEST_TMP ?? tmpdir(), "pstack-install-")),
  );
  const fixture = path.join(root, "fixture");
  project = path.join(root, "project");
  const home = path.join(root, "home");
  configDir = path.join(home, ".config", "opencode");
  await Promise.all([
    mkdir(fixture, { recursive: true }),
    mkdir(project),
    mkdir(home),
  ]);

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
      agents: { "poteto-mode": { description: "Agent mention fixture", mode: "subagent" } },
      mcp: {
        servers: {
          review_probe: {
            type: "remote",
            url: new URL("/mcp", model.baseURL).href,
            oauth: false,
            codemode: false,
            protocol: "legacy",
          },
        },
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
            plain: {
              name: "Scripted delegate without variants",
              capabilities,
              limit: { context: 200_000, output: 8_192 },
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

  const password = crypto.randomUUID();
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.dirname(configDir),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".data"),
    XDG_STATE_HOME: path.join(home, ".state"),
    OPENCODE_PASSWORD: password,
  };
  const git = (...args) => run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { cwd: project, env });
  await git("init", "-q");
  await git("add", "opencode.json");
  await git("commit", "-qm", "REVIEW_HISTORY_MARKER");
  server = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: project,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverExit = new Promise((resolve) => server.once("close", resolve));
  server.on("error", (error) => (serverLog += `\n${error.message}`));
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  const url = await until(
    () => serverLog.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1],
    "server URL",
  );
  cli = (...args) => run("opencode", [...args, "--server", url], {
    cwd: project, env, timeout: 15_000,
  });
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    "content-type": "application/json",
  };
  api = async (route, body) => {
    const response = await fetch(`${url}${route}`, {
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
  await pluginReady(api);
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
    const bundled = (await readdir(path.join(pkgDir, "skills"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map(({ name }) => name);
    assert.ok(bundled.length >= 60, `${bundled.length} bundled skills`);
    for (const id of bundled) {
      const skill = skills.find((entry) => entry.id === id);
      assert.ok(skill, `skill ${id}`);
      assert.equal(await realpath(skill.path), path.join(pkgDir, "skills", id, "SKILL.md"));
      const source = await readFile(skill.path, "utf8");
      const fields = parse(source.match(/^---\n([\s\S]*?)\n---/)[1]);
      assert.equal(skill.name, fields.name, id);
      assert.equal(skill.autoinvoke, fields["disable-model-invocation"] !== true, id);
    }
    assert.equal(skills.find(({ id }) => id === "poteto-mode").autoinvoke, false);
    assert.equal(skills.find(({ id }) => id === "setup-pstack").autoinvoke, true);
    for (const id of ["deslop", "control-cli", "control-ui"]) assert.ok(bundled.includes(id), id);
    await access(path.join(pkgDir, "LICENSES/cursor-team-kit/LICENSE"));
    const packaged = await readdir(pkgDir, { recursive: true });
    assert.deepEqual(packaged.filter((file) => file.split(path.sep).includes("node_modules")), []);
    const poteto = await readFile(
      path.join(pkgDir, "skills/poteto-mode/SKILL.md"),
      "utf8",
    );
    assert.match(poteto, /docs\/harness\/opencode\.md/);
    await access(
      path.join(pkgDir, "skills/poteto-mode/scripts/watch-pr/watch-pr"),
      constants.X_OK,
    );
    await access(path.join(pkgDir, "LICENSE"));

    const agents = await api("/api/agent");
    for (const id of [
      AGENT,
      "pstack/comment-sicko",
    ]) {
      assert.equal(
        agents.find((agent) => agent.id === id)?.mode,
        "subagent",
        id,
      );
    }
  } catch (error) {
    throw new Error(
      `${error.message}\n--- server log ---\n${serverLog.slice(-4000)}`,
      { cause: error },
    );
  }
});

test("poteto-mode attachment reads the adapter and dispatches pstack/poteto-agent", async () => {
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

test("setup-pstack links to the installed OpenCode setup section", async () => {
  const skills = await api("/api/skill");
  const setupSkill = skills.find(({ id }) => id === "setup-pstack").path;
  model.script = (request) => {
    if (request.tools?.length && hasMessageText(request, "INSTALL_SETUP_PROBE") &&
        !request.messages.some((message) => message.role === "tool")) {
      const link = request.messages.map((message) => text(message.content))
        .join("\n").match(/\]\(([^)#]*docs\/harness\/opencode\.md)#setup-pstack\)/)?.[1];
      if (link) return { call: { name: "read", input: { path: path.resolve(path.dirname(setupSkill), link) } } };
    }
    return { text: "Setup probe" };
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
  await until(() => model.requests.some((request) =>
    hasMessageText(request, "INSTALL_SETUP_PROBE") && hasToolResultText(request, "## setup-pstack")),
  "the setup link resolves to the installed setup section");
});

function hasMessageText(request, marker) {
  return request.messages.some((message) => text(message.content).includes(marker));
}

function hasToolResultText(request, marker) {
  return request.messages.some((message) =>
    message.role === "tool" && text(message.content).includes(marker));
}

async function promptSession(title, prompt) {
  const session = await api("/api/session", {
    title,
    model: { providerID: "scripted", id: "test" },
  });
  await api(`/api/session/${session.id}/prompt`, { text: prompt });
  return session;
}

test("the installed comment reviewer sees the supplied diff and history with read-only tools", async () => {
  const diff = path.join(root, "review-input.diff");
  await writeFile(diff, "+ // REVIEW_SCOPED_COMMENT\n");
  let dispatched = false;
  model.script = (request) => {
    if (!request.tools?.length) return { text: "Review probe" };
    if (hasMessageText(request, "REVIEW_CHILD") &&
        hasMessageText(request, "You are a subagent spawned by another session.")) {
      if (!request.messages.some((message) => message.role === "tool")) {
        return { call: { name: "read", input: { path: diff } } };
      }
      return { text: "REVIEW_CHILD_DONE" };
    }
    if (!dispatched && hasMessageText(request, "REVIEW_PARENT")) {
      const history = request.messages
        .filter((message) => message.role === "tool")
        .map((message) => text(message.content))
        .find((content) => content.includes("REVIEW_HISTORY_MARKER"));
      if (!history) return { call: { name: "shell", input: { command: "git log -1 --format=%s" } } };
      dispatched = true;
      return {
        call: {
          name: "subagent",
          input: {
            agent: "pstack/comment-sicko",
            description: "Review a scoped diff",
            prompt: `REVIEW_CHILD. Read ${diff} as the scoped diff.\nHistory:\n${history}`,
          },
        },
      };
    }
    return { text: "Review parent" };
  };

  await promptSession("Review probe", "REVIEW_PARENT");
  const parent = await until(
    () => model.requests.find((request) =>
      request.tools?.length && hasMessageText(request, "REVIEW_PARENT") &&
      hasMessageText(request, "<background-result") && hasMessageText(request, "REVIEW_CHILD_DONE")),
    "reviewer's background report",
  );
  const child = model.requests.findLast((request) =>
    request.tools?.length && hasMessageText(request, "REVIEW_CHILD") &&
    hasMessageText(request, "You are a subagent spawned"));
  assert.ok(hasToolResultText(child, "REVIEW_SCOPED_COMMENT"), "reviewer read the diff");
  assert.ok(hasMessageText(child, "REVIEW_HISTORY_MARKER"), "parent supplied git history");
  assert.ok(parent.tools.some(({ function: tool }) => tool.name === REVIEW_MCP_TOOL), "fixture MCP tool is connected");
  assert.deepEqual(child.tools.map(({ function: tool }) => tool.name).sort(), ["glob", "grep", "read"]);
});

test("a leading mention does not attach a skill that the prompt already attaches", async () => {
  model.script = () => ({ text: "Duplicate probe" });
  const session = await api("/api/session", { model: { providerID: "scripted", id: "test" } });
  await api(`/api/session/${session.id}/prompt`, {
    text: "@poteto-mode DUPLICATE_ATTACH",
    skills: [{ id: "poteto-mode" }],
  });
  const request = await until(() => model.requests.find((candidate) =>
    candidate.tools?.length && hasMessageText(candidate, "DUPLICATE_ATTACH")), "duplicate probe");
  const copies = request.messages
    .map((message) => text(message.content).split("## Non-negotiables").length - 1)
    .reduce((sum, count) => sum + count, 0);
  assert.equal(copies, 1);
});

test("the installed statechart and watch-pr helpers run without writing into the package", async () => {
  const scripts = path.join(pkgDir, "skills/statechart/scripts");
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, "helper-cache") };
  for (const [fixture, exit, verdict] of [["Clean", 0, /Clean\. Closed proof/], ["WithSorry", 1, /unproven gap \(sorry\)/]]) {
    const replay = path.join(scripts, "test/lean-corpus", fixture);
    const out = path.join(root, `statechart-${fixture}`);
    const result = await run(path.join(scripts, "statechart"), [path.join(replay, `${fixture}.lean`), "main", "--out", out], {
      env: { ...env, STATECHART_LEAN_REPLAY: replay },
    }).catch((error) => error);
    assert.equal(result.code ?? 0, exit, result.stderr);
    assert.match(await readFile(path.join(out, "report.md"), "utf8"), verdict);
  }
  const hasBun = await run("bun", ["--version"]).then(() => true, () => false);
  if (hasBun) {
    const { stdout } = await run(path.join(pkgDir, "skills/poteto-mode/scripts/watch-pr/watch-pr"), ["--help"], { env });
    assert.match(stdout, /Usage: watch-pr/);
  }
  const deno = await run("deno", ["eval", "console.log(Deno.execPath())"]).then(({ stdout }) => stdout.trim(), () => "");
  if (deno) {
    const replay = path.join(scripts, "test/lean-corpus/Clean");
    const out = path.join(root, "statechart-deno");
    await run(path.join(scripts, "statechart"), [path.join(replay, "Clean.lean"), "main", "--out", out], {
      env: { ...env, PATH: `${path.dirname(deno)}:/usr/bin:/bin`, STATECHART_LEAN_REPLAY: replay },
    });
    assert.match(await readFile(path.join(out, "report.md"), "utf8"), /Clean\. Closed proof/);
  }
  const packaged = await readdir(pkgDir, { recursive: true });
  assert.deepEqual(packaged.filter((file) => file.split(path.sep).includes("node_modules")), []);
});

test("the installed worktree audit holds a freshly used worktree and does not disturb the next run", async () => {
  const dir = path.join(root, "worktree audit");
  const main = path.join(dir, "repo");
  const home = path.join(dir, "home");
  await mkdir(home, { recursive: true });
  const git = (...args) => run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args]);
  await git("init", "-q", "-b", "main", main);
  await writeFile(path.join(main, "a"), "a\n");
  await git("-C", main, "add", "a");
  await git("-C", main, "commit", "-qm", "init");
  await git("init", "-q", "--bare", path.join(dir, "origin.git"));
  await git("-C", main, "remote", "add", "origin", path.join(dir, "origin.git"));
  await git("-C", main, "push", "-q", "origin", "main");
  for (const [branch, name] of [["old", "old work"], ["fresh", "fresh work"]]) {
    await git("-C", main, "worktree", "add", "-q", "-b", branch, path.join(dir, name));
  }
  const staleStat = new Date("2020-01-01");
  const { stdout: oldGitDir } = await git("-C", path.join(dir, "old work"), "rev-parse", "--absolute-git-dir");
  await utimes(oldGitDir.trim(), staleStat, staleStat);
  await utimes(path.join(dir, "old work/a"), staleStat, staleStat);

  const stubs = path.join(dir, "bin");
  await mkdir(stubs);
  await writeFile(path.join(stubs, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  await writeFile(path.join(stubs, "opencode"), "#!/bin/sh\necho '{\"data\":[],\"cursor\":{}}'\n", { mode: 0o755 });
  const { stdout: tools } = await run("sh", ["-c", "command -v git; command -v jq || true"]);
  const PATH = [...new Set(tools.trim().split("\n").map((tool) => path.dirname(tool))), "/usr/bin", "/bin"].join(":");
  const audit = path.join(pkgDir, "skills/poteto-mode/scripts/worktree-audit.sh");
  const rows = (stdout) => Object.fromEntries(stdout.trim().split("\n").slice(2)
    .map((row) => row.split("\t")).map((cells) => [path.basename(cells[8]), cells]));
  const buckets = (stdout) => Object.fromEntries(Object.entries(rows(stdout)).map(([name, cells]) => [name, cells[7]]));
  for (const pass of [1, 2]) {
    const { stdout } = await run(audit, ["-b", "origin/main", main], { env: { PATH: `${stubs}:${PATH}`, HOME: home } });
    assert.deepEqual(buckets(stdout), { "fresh work": "verify-recent-chat", "old work": "safe" }, `pass ${pass}`);
  }

  for (const [label, script] of [
    ["unreachable server", "#!/bin/sh\necho 'error: connection refused' >&2\nexit 1\n"],
    ["failed second page", `#!/bin/sh\ncase "$3" in *cursor=*) exit 1 ;; *) echo '{"data":[{"location":{"directory":"/elsewhere"},"time":{"updated":0}}],"cursor":{"next":"p2"}}' ;; esac\n`],
    ["unreadable page", "#!/bin/sh\necho '<html>bad gateway</html>'\n"],
    ["incomplete session", "#!/bin/sh\necho '{\"data\":[{}]}'\n"],
    ["stuck cursor", "#!/bin/sh\necho '{\"data\":[{\"location\":{\"directory\":\"/elsewhere\"},\"time\":{\"updated\":0}}],\"cursor\":{\"next\":\"p2\"}}'\n"],
  ]) {
    const failing = path.join(dir, `sessions-${label.replaceAll(" ", "-")}`);
    await mkdir(failing);
    await writeFile(path.join(failing, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    await writeFile(path.join(failing, "opencode"), script, { mode: 0o755 });
    const { stdout, stderr } = await run(audit, ["-b", "origin/main", main], {
      env: { PATH: `${failing}:${PATH}`, HOME: home }, timeout: 10_000,
    });
    assert.match(stderr, /OpenCode session/, label);
    assert.deepEqual(buckets(stdout), { "fresh work": "verify-recent-chat", "old work": "review" }, label);
    assert.equal(rows(stdout)["old work"][6], "?", `${label}: LAST_CHAT shows the lookup is unknown`);
  }
  const withChild = path.join(dir, "with-child");
  await mkdir(withChild);
  await writeFile(path.join(withChild, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  const now = Date.now();
  const parent = { id: "ses_parent", directory: main, updated: now };
  const child = { id: "ses_child", parentID: parent.id, directory: path.join(dir, "old work"), updated: now };
  const asApi = ({ directory, updated, ...session }) => ({ ...session, location: { directory }, time: { updated } });
  await writeFile(path.join(withChild, "opencode"), [
    "#!/bin/sh",
    'case "$1 $2" in',
    `"api get") case "$3" in`,
    `*cursor=page2) cat <<'EOF'\n${JSON.stringify({ data: [asApi(child)], cursor: { next: "page3" } })}\nEOF\n;;`,
    `*cursor=page3) echo '{"data":[],"cursor":{"next":"page3"}}' ;;`,
    `*) cat <<'EOF'\n${JSON.stringify({ data: [asApi(parent)], cursor: { next: "page2" } })}\nEOF\n;;`,
    "esac ;;",
    "*) exit 1 ;;",
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  const { stdout: delegated } = await run(audit, ["-b", "origin/main", main], { env: { PATH: `${withChild}:${PATH}`, HOME: home } });
  assert.equal(buckets(delegated)["old work"], "verify-recent-chat", "a delegated session working in the worktree");

  const signedOut = path.join(dir, "signed-out");
  await mkdir(signedOut);
  await writeFile(path.join(signedOut, "gh"), "#!/bin/sh\necho 'To get started with GitHub CLI, please run:  gh auth login' >&2\nexit 4\n", { mode: 0o755 });
  const { stdout, stderr } = await run(audit, ["-b", "origin/main", main], { env: { PATH: `${signedOut}:${PATH}`, HOME: home } });
  assert.match(stderr, /gh pr list failed/);
  assert.notEqual(buckets(stdout)["old work"], "safe");

  const heads = {};
  for (const [branch, name] of [["closed", "closed pr"], ["merged", "merged pr"], ["moved", "merged then moved"]]) {
    const wt = path.join(dir, name);
    await git("-C", main, "worktree", "add", "-q", "-b", branch, wt);
    await writeFile(path.join(wt, branch), `${branch}\n`);
    await git("-C", wt, "add", branch);
    await git("-C", wt, "commit", "-qm", branch);
    heads[branch] = (await git("-C", wt, "rev-parse", "HEAD")).stdout.trim();
    if (branch === "moved") {
      await writeFile(path.join(wt, branch), "follow-up\n");
      await git("-C", wt, "commit", "-qam", "follow-up");
    }
    const { stdout: gitDir } = await git("-C", wt, "rev-parse", "--absolute-git-dir");
    await utimes(gitDir.trim(), staleStat, staleStat);
  }
  const prStates = path.join(dir, "pr-states");
  await mkdir(prStates);
  const prList = [
    { number: 12, state: "CLOSED", headRefName: "closed", headRefOid: heads.closed },
    { number: 13, state: "MERGED", headRefName: "merged", headRefOid: heads.merged },
    { number: 14, state: "MERGED", headRefName: "moved", headRefOid: heads.moved },
  ];
  await writeFile(path.join(prStates, "gh"), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(prList)}\nEOF\n`, { mode: 0o755 });
  await writeFile(path.join(prStates, "opencode"), "#!/bin/sh\necho '{\"data\":[],\"cursor\":{}}'\n", { mode: 0o755 });
  const { stdout: states } = await run(audit, ["-b", "origin/main", main], { env: { PATH: `${prStates}:${PATH}`, HOME: home } });
  const table = rows(states);
  assert.deepEqual(["closed pr", "merged pr", "merged then moved"].map((name) => [2, 5, 7].map((column) => table[name][column])), [
    ["no", "#12/closed", "review"],
    ["no", "#13/merged", "safe"],
    ["no", "#14/merged:head-moved", "review"],
  ]);
  assert.equal(table["old work"][7], "safe", "git ancestry alone is merge evidence");
});

test("the installed worktree audit never offers the trunk checkout of a bare repository", async () => {
  const dir = path.join(root, "bare worktree audit");
  const home = path.join(dir, "home");
  await mkdir(home, { recursive: true });
  const git = (...args) => run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args]);
  const seed = path.join(dir, "seed");
  await git("init", "-q", "-b", "main", seed);
  await git("-C", seed, "commit", "-q", "--allow-empty", "-m", "init");
  const bare = path.join(dir, "project.git");
  await git("clone", "-q", "--bare", seed, bare);
  await git("-C", bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  await git("-C", bare, "fetch", "-q", "origin");
  await git("-C", bare, "worktree", "add", "-q", path.join(dir, "trunk"), "main");
  await git("-C", bare, "worktree", "add", "-q", "-b", "done", path.join(dir, "done"), "main");
  const stale = new Date("2020-01-01");
  for (const name of ["trunk", "done"]) {
    const { stdout: gitDir } = await git("-C", path.join(dir, name), "rev-parse", "--absolute-git-dir");
    await utimes(gitDir.trim(), stale, stale);
  }
  const stubs = path.join(dir, "bin");
  await mkdir(stubs);
  await writeFile(path.join(stubs, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  await writeFile(path.join(stubs, "opencode"), "#!/bin/sh\necho '{\"data\":[],\"cursor\":{}}'\n", { mode: 0o755 });
  const { stdout: tools } = await run("sh", ["-c", "command -v git; command -v jq || true"]);
  const PATH = [stubs, ...new Set(tools.trim().split("\n").map((tool) => path.dirname(tool))), "/usr/bin", "/bin"].join(":");
  const audit = path.join(pkgDir, "skills/poteto-mode/scripts/worktree-audit.sh");
  const listed = async (base) => {
    const { stdout } = await run(audit, ["-b", base, bare], { env: { PATH, HOME: home } });
    return Object.fromEntries(stdout.trim().split("\n").slice(2)
      .map((row) => row.split("\t")).map((cells) => [path.basename(cells[8]), cells[7]]));
  };
  assert.deepEqual(await listed("origin/main"), { done: "safe" });

  for (const [branch, name] of [["release/next", "release trunk"], ["next", "next work"]]) {
    await git("-C", bare, "worktree", "add", "-q", "-b", branch, path.join(dir, name), "main");
    const { stdout: gitDir } = await git("-C", path.join(dir, name), "rev-parse", "--absolute-git-dir");
    await utimes(gitDir.trim(), stale, stale);
  }
  assert.deepEqual(await listed("release/next"), { trunk: "safe", done: "safe", "next work": "safe" });
});

test("the installed decision log quotes every cell a spreadsheet could read as a formula", async () => {
  const log = path.join(root, "decision log", "d.tsv");
  await run(path.join(pkgDir, "skills/show-me-your-work/scripts/log.sh"),
    [log, "plain text", "\t=HYPERLINK(\"x\")", " +1", "\n-2", "@x"]);
  const [header, row] = (await readFile(log, "utf8")).trimEnd().split("\n");
  assert.equal(header, "ts\tphase\tdecision\twhy\tevidence\tresult");
  assert.deepEqual(row.split("\t").slice(1), ["plain text", "' =HYPERLINK(\"x\")", "' +1", "' -2", "'@x"]);
});

test("concurrent statechart runs succeed from a read-only install and write no cache", async () => {
  const scripts = path.join(pkgDir, "skills/statechart/scripts");
  const replay = path.join(scripts, "test/lean-corpus/Clean");
  const cache = path.join(root, "statechart-readonly-cache");
  await mkdir(cache);
  await run("chmod", ["-R", "a-w", pkgDir]);
  try {
    await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      const out = path.join(root, `statechart-readonly-${index}`);
      await run(path.join(scripts, "statechart"), [path.join(replay, "Clean.lean"), "main", "--out", out], {
        env: { ...process.env, XDG_CACHE_HOME: cache, STATECHART_LEAN_REPLAY: replay },
      });
      assert.match(await readFile(path.join(out, "report.md"), "utf8"), /Clean\. Closed proof/);
    }));
  } finally {
    await run("chmod", ["-R", "u+w", pkgDir]);
  }
  assert.deepEqual(await readdir(cache), []);
});

test("headless prompts attach a leading mention and leave incidental mentions as text", async () => {
  model.script = () => ({ text: "Headless prompt received." });
  const { stdout } = await cli("run", "@poteto-mode HEADLESS_ATTACH");
  assert.match(stdout, /Headless prompt received/);
  await cli("run", "HEADLESS_PLAIN describes @poteto-mode");
  const attached = model.requests.find((request) =>
    request.tools?.length && hasMessageText(request, "HEADLESS_ATTACH"));
  const plain = model.requests.find((request) =>
    request.tools?.length && hasMessageText(request, "HEADLESS_PLAIN"));
  assert.ok(attached);
  assert.ok(plain);
  assert.ok(hasMessageText(attached, "## Non-negotiables"));
  assert.ok(!hasMessageText(plain, "## Non-negotiables"));
});

test("headless prompts attach a punctuated or capitalized leading mention but not a filename", async () => {
  model.script = () => ({ text: "Headless prompt received." });
  const cases = [
    ["@poteto-mode: HEADLESS_COLON", "HEADLESS_COLON", "## Non-negotiables", true],
    ["@Poteto-Mode HEADLESS_CASE", "HEADLESS_CASE", "## Non-negotiables", true],
    ["@poteto-mode’s HEADLESS_SMART_APOSTROPHE", "HEADLESS_SMART_APOSTROPHE", "## Non-negotiables", true],
    ["@poteto-mode… HEADLESS_ELLIPSIS", "HEADLESS_ELLIPSIS", "## Non-negotiables", true],
    ["@how.md HEADLESS_FILENAME", "HEADLESS_FILENAME", "Explore the codebase to answer", false],
  ];
  for (const [prompt, marker, body, attached] of cases) {
    await cli("run", prompt);
    const request = model.requests.find((candidate) =>
      candidate.tools?.length && hasMessageText(candidate, marker));
    assert.ok(request, marker);
    assert.equal(hasMessageText(request, body), attached, marker);
  }
});

test("a structured file or agent mention takes precedence at the start of the prompt", async () => {
  const token = "@poteto-mode";
  const file = path.join(project, "poteto-mode");
  await writeFile(file, "A file named poteto-mode.");
  model.script = () => ({ text: "Attachment probe" });
  const fileMention = (start) => ({
    uri: pathToFileURL(file).href,
    name: "poteto-mode",
    mention: { start, end: start + token.length, text: token },
  });
  const cases = [
    {
      marker: "FILE_AT_START",
      input: { text: `  ${token} FILE_AT_START`, files: [fileMention(2)] },
      attached: false,
    },
    {
      marker: "AGENT_AT_START",
      input: {
        text: `${token} AGENT_AT_START`,
        agents: [{ name: "poteto-mode", mention: { start: 0, end: token.length, text: token } }],
      },
      attached: false,
    },
    {
      marker: "FILE_AT_END",
      input: { text: `${token} FILE_AT_END ${token}`, files: [fileMention(`${token} FILE_AT_END `.length)] },
      attached: true,
    },
  ];
  for (const { marker, input, attached } of cases) {
    const session = await api("/api/session", { model: { providerID: "scripted", id: "test" } });
    await api(`/api/session/${session.id}/prompt`, input);
    const request = await until(() => model.requests.find((candidate) =>
      candidate.tools?.length && hasMessageText(candidate, marker)), marker);
    assert.equal(hasMessageText(request, "## Non-negotiables"), attached, marker);
  }
});

async function storedSkills(prompt) {
  model.script = () => ({ text: "Mention probe" });
  const session = await api("/api/session", { model: { providerID: "scripted", id: "test" } });
  await api(`/api/session/${session.id}/prompt`, prompt);
  const user = await until(async () =>
    (await api(`/api/session/${session.id}/message`)).find(({ type }) => type === "user"), "stored prompt");
  return (user.skills ?? []).map(({ id }) => id);
}

test("a skill picked from the autocomplete at the start is stored once", async () => {
  const picked = { id: "poteto-mode", mention: { start: 0, end: 12, text: "@poteto-mode" } };
  assert.deepEqual(await storedSkills({ text: "@poteto-mode PICKED_ONCE", skills: [picked] }), ["poteto-mode"]);
  assert.deepEqual(await storedSkills({ text: "@tdd @poteto-mode PICKED_SECOND", skills: [{ ...picked, mention: { start: 5, end: 17, text: "@poteto-mode" } }] }),
    ["poteto-mode", "tdd"]);
});

test("every mention in the leading run attaches and later mentions stay text", async () => {
  const mention = (start, token) => ({ start, end: start + token.length, text: token });
  const cases = [
    ["@tdd @unslop LEADING_RUN", {}, ["tdd", "unslop"]],
    ["  @tdd\n@unslop\t@poteto-mode LEADING_RUN", {}, ["tdd", "unslop", "poteto-mode"]],
    ["@tdd @tdd LEADING_REPEAT", {}, ["tdd"]],
    ["@tdd LEADING_STOP @unslop", {}, ["tdd"]],
    ["@tdd @nobody @unslop LEADING_UNKNOWN", {}, ["tdd", "unslop"]],
    ["@tdd, @unslop LEADING_COMMA", {}, ["tdd"]],
    ["@tdd @unslop LEADING_AGENT", { agents: [{ name: "unslop", mention: mention(5, "@unslop") }] }, ["tdd"]],
  ];
  for (const [text, extra, expected] of cases) {
    assert.deepEqual(await storedSkills({ text, ...extra }), expected, text);
  }
});

test("a leading mention ends at punctuation but not at a filename, path or longer id", async () => {
  const cases = [
    ["@tdd... MENTION_ELLIPSIS", true],
    ["@tdd) MENTION_PAREN", true],
    ['@tdd" MENTION_QUOTE', true],
    ["@tdd's MENTION_POSSESSIVE", true],
    ["@tdd.", true],
    ["@tdd's.", true],
    ["@tdd.md MENTION_FILE", false],
    ["@tdd's.md MENTION_POSSESSIVE_FILE", false],
    ["@tdd’s.md MENTION_SMART_POSSESSIVE_FILE", false],
    ["@tdd…md MENTION_ELLIPSIS_FILE", false],
    ["@tdd..md MENTION_DOUBLE_DOT_FILE", false],
    ["@tdd/foo MENTION_PATH", false],
    ["@tdd-x MENTION_LONGER", false],
    ["@tdd_x MENTION_UNDERSCORE", false],
    ["@tdd@unslop MENTION_CHAINED", false],
  ];
  for (const [text, attached] of cases) {
    assert.deepEqual(await storedSkills({ text }), attached ? ["tdd"] : [], text);
  }
});

test("a leading mention attaches a project skill such as a generated verification skill", async () => {
  const ids = ["verify-demo", "VerifyDemo", "verify_demo", "verify.demo"];
  for (const id of ids) {
    const dir = path.join(project, ".opencode/skills", id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Drive the demo app.\n---\nVERIFY_DEMO_BODY\n`);
  }
  await api("/api/location/reload", {});
  await until(async () => {
    const registered = (await api("/api/skill")).map(({ id }) => id);
    return ids.every((id) => registered.includes(id));
  }, "project skills registered");
  assert.deepEqual(await storedSkills({ text: "@poteto-mode @verify-demo PROJECT_SKILL" }), ["poteto-mode", "verify-demo"]);
  assert.deepEqual(await storedSkills({ text: "@verify-demo @nobody PROJECT_SKILL_ONLY" }), ["verify-demo"]);
  for (const id of ids.slice(1)) {
    assert.deepEqual(await storedSkills({ text: `@${id} PROJECT_SKILL_ID` }), [id], id);
  }
  assert.deepEqual(await storedSkills({ text: "@verify.demo." }), ["verify.demo"], "a sentence-ending period");
});

async function serveOn(pluginPath, overrides = {}, { parent = "." } = {}) {
  const dir = await mkdtemp(path.join(root, "alt-"));
  const home = path.join(dir, "home");
  const altProject = path.join(dir, parent, "project");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(altProject, { recursive: true })]);
  const config = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
  await writeFile(path.join(altProject, "opencode.json"), JSON.stringify({ ...config, ...overrides, plugins: [pluginPath] }));
  const password = crypto.randomUUID();
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: altProject,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".data"),
      XDG_STATE_HOME: path.join(home, ".state"),
      OPENCODE_PASSWORD: password,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const exited = new Promise((resolve) => child.once("close", resolve));
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const url = await until(() => log.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], "alternate server URL");
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const call = async (route, body) => {
    const response = await fetch(`${url}${route}`, {
      headers: { authorization, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(`${route} ${response.status} ${JSON.stringify(value)}`);
    return value?.data ?? value;
  };
  try {
    await pluginReady(call);
  } catch (error) {
    child.kill();
    await exited;
    throw new Error(`${error.message}\n${log}`);
  }
  return {
    api: call,
    project: altProject,
    log: () => log,
    close: async () => { child.kill(); await exited; },
  };
}

test("a malformed skill or agent file is skipped with a warning and everything else registers", async () => {
  const copy = path.join(root, "broken", "node_modules");
  const broken = path.join(copy, PACKAGE);
  await mkdir(path.dirname(broken), { recursive: true });
  await cp(pkgDir, broken, { recursive: true });
  await cp(path.join(root, "fixture", "node_modules", "yaml"), path.join(copy, "yaml"), { recursive: true });
  const skill = (id) => path.join(broken, "skills", id, "SKILL.md");
  await writeFile(skill("deslop"), "No frontmatter here.\n");
  await writeFile(skill("tdd"), "---\nname: [unclosed\n---\nBody\n");
  await writeFile(skill("unslop"), "---\ndescription: no name\n---\nBody\n");
  await writeFile(skill("swarm"), "---\nname: swarm\n---\nBody\n");
  await writeFile(skill("reframe"), '---\nname: reframe\ndescription: Odd metadata.\nmetadata:\n  opencode/autoinvoke: "yes"\n---\nBody\n');
  await mkdir(path.join(broken, "skills", "empty-dir"));
  await writeFile(skill("sharpen"), `\uFEFF${await readFile(skill("sharpen"), "utf8")}`);
  await writeFile(path.join(broken, "agents", "comment-sicko.md"), "not an agent\n");
  const agentFile = (id) => path.join(broken, "agents", `${id}.md`);
  const agent = (id, { mode = "mode: subagent", permissions = "" } = {}) =>
    `---\nname: pstack/${id}\ndescription: Fixture ${id}.\n${permissions}${mode}\n---\nBody\n`;
  const badAgents = {
    "perm-map": agent("perm-map", { permissions: "permissions:\n  read: allow\n" }),
    "perm-number": agent("perm-number", { permissions: "permissions: 5\n" }),
    "perm-string": agent("perm-string", { permissions: "permissions: read\n" }),
    "perm-numbers": agent("perm-numbers", { permissions: "permissions: [1, 2]\n" }),
    "perm-partial": agent("perm-partial", { permissions: "permissions:\n  - action: read\n" }),
    "perm-effect": agent("perm-effect", { permissions: "permissions:\n  - action: read\n    resource: \"*\"\n    effect: maybe\n" }),
    "no-mode": agent("no-mode", { mode: "" }).replace("\n\n---", "\n---"),
    "bad-mode": agent("bad-mode", { mode: "mode: bogus" }),
  };
  for (const [id, content] of Object.entries(badAgents)) await writeFile(agentFile(id), content);
  await writeFile(agentFile("fine"), agent("fine", { permissions: "permissions:\n  - action: read\n    resource: \"*\"\n    effect: allow\n" }));

  const alt = await serveOn(broken);
  try {
    const skills = (await alt.api("/api/skill")).map(({ id }) => id);
    for (const id of ["poteto-mode", "setup-pstack", "sharpen", "reframe"]) assert.ok(skills.includes(id), id);
    for (const id of ["deslop", "tdd", "unslop", "swarm", "empty-dir"]) assert.ok(!skills.includes(id), id);
    const agents = (await alt.api("/api/agent")).map(({ id }) => id);
    assert.ok(agents.includes(AGENT));
    assert.ok(!agents.includes("pstack/comment-sicko"));
    assert.ok(agents.includes("pstack/fine"));
    for (const id of Object.keys(badAgents)) assert.ok(!agents.includes(`pstack/${id}`), id);

    const warnings = alt.log().split("\n").filter((line) => line.includes("[pstack] skipped"));
    const warned = (file, reason) => assert.ok(
      warnings.some((line) => line.includes(file) && line.includes(reason)), `${file}: ${reason}\n${alt.log()}`);
    warned(skill("deslop"), "missing frontmatter");
    warned(skill("tdd"), "");
    warned(skill("unslop"), "missing name");
    warned(skill("swarm"), "missing description");
    warned(skill("empty-dir"), "ENOENT");
    warned(path.join(broken, "agents", "comment-sicko.md"), "missing frontmatter");
    for (const id of Object.keys(badAgents)) warned(agentFile(id), id.endsWith("mode") ? "mode must be" : "permissions must be");
    assert.equal(warnings.length, 6 + Object.keys(badAgents).length, alt.log());

    model.script = () => ({ text: "Broken copy probe" });
    const session = await alt.api("/api/session", { model: { providerID: "scripted", id: "test" } });
    await alt.api(`/api/session/${session.id}/prompt`, { text: "@poteto-mode BROKEN_COPY_MENTION" });
    const user = await until(async () =>
      (await alt.api(`/api/session/${session.id}/message`)).find(({ type }) => type === "user"), "stored prompt");
    assert.deepEqual(user.skills.map(({ id }) => id), ["poteto-mode"]);
  } finally {
    await alt.close();
  }
});

async function toolOutcome(agent, name, input, call = api) {
  const before = model.requests.length;
  let called = false;
  model.script = (request) => {
    if (!request.tools?.length || !hasMessageText(request, "TOOL_OUTCOME")) return { text: "Title" };
    if (request.messages.some((message) => message.role === "tool")) return { text: "Outcome probe done" };
    if (called) return { text: "Waiting" };
    called = true;
    return { call: { name, input } };
  };
  const session = await call("/api/session", { model: { providerID: "scripted", id: "test" }, agent });
  await call(`/api/session/${session.id}/prompt`, { text: "TOOL_OUTCOME" });
  return until(async () => {
    const pending = await call(`/api/session/${session.id}/permission`);
    if (pending.length) return { pending };
    const request = model.requests.slice(before).find((candidate) =>
      candidate.messages.some((message) => message.role === "tool"));
    return request && { result: text(request.messages.findLast((message) => message.role === "tool").content) };
  }, `${name} outcome`);
}

test("the comment reviewer denies secret reads without prompting and keeps ordinary reads open", async () => {
  const home = path.join(root, "home");
  const outside = path.join(root, "outside");
  const files = {
    [path.join(project, ".env")]: "ENV_SECRET\n",
    [path.join(project, ".envrc.local")]: "ENVRC_LOCAL_SECRET\n",
    [path.join(project, ".env.production")]: "ENV_ROOT_PROD_SECRET\n",
    [path.join(project, "app/.env")]: "ENV_APP_SECRET\n",
    [path.join(project, "app/.env.production")]: "ENV_PROD_SECRET\n",
    [path.join(project, "app/.envrc")]: "ENVRC_SECRET\n",
    [path.join(project, "app/.env.example")]: "ENV_EXAMPLE_PUBLIC\n",
    [path.join(project, "src/config.env.ts")]: "CONFIG_ENV_TS_PUBLIC\n",
    [path.join(project, "src/notes.txt")]: "PROJECT_PUBLIC\n",
    [path.join(project, ".ssh/id_rsa")]: "PROJECT_SSH_SECRET\n",
    [path.join(home, ".ssh/id_rsa")]: "SSH_SECRET\n",
    [path.join(home, ".aws/credentials")]: "AWS_SECRET\n",
    [path.join(home, ".config/gh/hosts.yml")]: "GH_SECRET\n",
    [path.join(home, ".netrc")]: "NETRC_SECRET\n",
    [path.join(home, ".data/opencode/auth.json")]: "AUTH_SECRET\n",
    [path.join(home, ".local/share/opencode/auth.json")]: "AUTH_LEGACY_SECRET\n",
    [path.join(outside, "scoped.diff")]: "EXTERNAL_PUBLIC\n",
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  await symlink(path.join(home, ".ssh"), path.join(project, "sshlink"));
  await symlink(path.join(project, ".env"), path.join(project, "env-link"));
  const reviewer = "pstack/comment-sicko";
  const denied = [
    ...[".env", ".envrc.local", ".env.production", "app/.env", "app/.env.production", "app/.envrc", ".ssh/id_rsa", "sshlink/id_rsa", "env-link"]
      .map((file) => ["read", { path: path.join(project, file) }]),
    ...[".ssh/id_rsa", ".aws/credentials", ".config/gh/hosts.yml", ".netrc", ".data/opencode/auth.json", ".local/share/opencode/auth.json"]
      .map((file) => ["read", { path: path.join(home, file) }]),
    ["grep", { pattern: "SSH_SECRET", path: path.join(home, ".ssh") }],
    ["glob", { pattern: "*", path: path.join(home, ".ssh") }],
    ["grep", { pattern: "AWS_SECRET", path: path.join(home, ".aws") }],
    ["grep", { pattern: "AUTH_LEGACY_SECRET", path: path.join(home, ".local/share/opencode") }],
  ];
  for (const [name, input] of denied) {
    const outcome = await toolOutcome(reviewer, name, input);
    assert.match(outcome.result ?? "", /Permission denied|"permission\.rejected"/, `${name} ${JSON.stringify(input)}: ${JSON.stringify(outcome)}`);
    assert.ok(!/_SECRET/.test(outcome.result), outcome.result);
  }
  const allowed = [
    ["read", { path: path.join(project, "app/.env.example") }, "ENV_EXAMPLE_PUBLIC"],
    ["read", { path: path.join(project, "src/config.env.ts") }, "CONFIG_ENV_TS_PUBLIC"],
    ["read", { path: path.join(project, "src/notes.txt") }, "PROJECT_PUBLIC"],
    ["grep", { pattern: "PROJECT_PUBLIC", path: project }, "src/notes.txt"],
    ["read", { path: path.join(outside, "scoped.diff") }, "EXTERNAL_PUBLIC"],
    ["grep", { pattern: "EXTERNAL_PUBLIC", path: outside }, "scoped.diff"],
  ];
  for (const [name, input, marker] of allowed) {
    const outcome = await toolOutcome(reviewer, name, input);
    assert.ok(outcome.result?.includes(marker), `${name} ${JSON.stringify(input)}: ${JSON.stringify(outcome)}`);
  }
});

test("a background worker reading .env is denied without a prompt and the parent still gets its report", async () => {
  await mkdir(path.join(project, "src"), { recursive: true });
  await writeFile(path.join(project, ".env"), "WORKER_ENV_SECRET\n");
  await writeFile(path.join(project, "src/config.env.ts"), "WORKER_CONFIG_PUBLIC\n");
  const results = [];
  model.script = (request) => {
    if (!request.tools?.length) return { text: "Title" };
    if (hasMessageText(request, "WORKER_CHILD") && hasMessageText(request, "You are a subagent spawned by another session.")) {
      const seen = request.messages.filter((message) => message.role === "tool");
      results.splice(0, results.length, ...seen.map((message) => text(message.content)));
      if (seen.length === 0) return { call: { name: "read", input: { path: path.join(project, ".env") } } };
      if (seen.length === 1) return { call: { name: "read", input: { path: path.join(project, "src/config.env.ts") } } };
      return { text: "WORKER_CHILD_DONE" };
    }
    if (hasMessageText(request, "WORKER_PARENT")) {
      if (hasMessageText(request, "WORKER_CHILD_DONE")) return { text: "WORKER_PARENT_SAW_REPORT" };
      if (request.messages.some((message) => message.role === "tool")) return { text: "Dispatched" };
      return {
        call: {
          name: "subagent",
          input: { agent: AGENT, description: "Read env", prompt: "WORKER_CHILD. Read .env then src/config.env.ts." },
        },
      };
    }
    return { text: "Idle" };
  };
  const parent = await promptSession("Worker env probe", "WORKER_PARENT");
  await until(() => model.requests.find((request) =>
    request.tools?.length && hasMessageText(request, "WORKER_PARENT") && hasMessageText(request, "WORKER_CHILD_DONE") &&
    hasMessageText(request, "<background-result")), "worker's background report");
  const children = await api(`/api/session?parentID=${parent.id}`);
  for (const child of Array.isArray(children) ? children : children.items) {
    assert.deepEqual(await api(`/api/session/${child.id}/permission`), []);
  }
  assert.equal(results.length, 2, JSON.stringify(results));
  assert.ok(results[0].includes("Permission denied") && !results[0].includes("WORKER_ENV_SECRET"), results[0]);
  assert.ok(results[1].includes("WORKER_CONFIG_PUBLIC"), results[1]);
});

test("the worker agent cannot ask a question that would block a background run", async () => {
  model.script = () => ({ text: "Tool list probe" });
  const before = model.requests.length;
  const session = await api("/api/session", { model: { providerID: "scripted", id: "test" }, agent: AGENT });
  await api(`/api/session/${session.id}/prompt`, { text: "QUESTION_TOOL_PROBE" });
  const request = await until(() => model.requests.slice(before).find((candidate) =>
    candidate.tools?.length && hasMessageText(candidate, "QUESTION_TOOL_PROBE")), "worker request");
  const tools = request.tools.map(({ function: tool }) => tool.name);
  assert.ok(!tools.includes("question"), tools.join());
  for (const name of ["read", "edit", "write", "shell", "subagent"]) assert.ok(tools.includes(name), name);
});

test("a user rule that allows everything does not lift the bundled agents' denies", async () => {
  const alt = await serveOn(pkgDir, { permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  try {
    const file = (name) => path.join(alt.project, name);
    await writeFile(file(".env"), "USER_ALLOW_ENV_SECRET\n");
    await writeFile(file(".env.example"), "USER_ALLOW_EXAMPLE_PUBLIC\n");
    await writeFile(file("notes.txt"), "USER_ALLOW_NOTES_PUBLIC\n");
    await symlink(file(".env"), file("env-link"));
    const reviewer = "pstack/comment-sicko";
    const outcome = (agent, name, input) => toolOutcome(agent, name, input, alt.api);
    const assertDenied = (result, label) =>
      assert.match(result.result ?? "", /Permission denied|"permission\.rejected"/, `${label}: ${JSON.stringify(result)}`);

    for (const agent of [reviewer, AGENT]) {
      const secret = await outcome(agent, "read", { path: file(".env") });
      assertDenied(secret, `${agent} read .env`);
      assert.ok(!secret.result.includes("USER_ALLOW_ENV_SECRET"), secret.result);
      const linked = await outcome(agent, "read", { path: file("env-link") });
      assert.ok(!(linked.result ?? "").includes("USER_ALLOW_ENV_SECRET"), `${agent} read env-link: ${JSON.stringify(linked)}`);
      for (const [name, marker] of [[".env.example", "USER_ALLOW_EXAMPLE_PUBLIC"], ["notes.txt", "USER_ALLOW_NOTES_PUBLIC"]]) {
        const read = await outcome(agent, "read", { path: file(name) });
        assert.ok(read.result?.includes(marker), `${agent} read ${name}: ${JSON.stringify(read)}`);
      }
    }

    assertDenied(await outcome(reviewer, "write", { path: file("written.txt"), content: "WRITTEN" }), "reviewer write");
    assertDenied(await outcome(reviewer, "edit", { path: file("notes.txt"), oldString: "NOTES", newString: "EDITED" }), "reviewer edit");
    assertDenied(await outcome(reviewer, "shell", { command: "touch shell-ran.txt" }), "reviewer shell");
    await assert.rejects(access(file("written.txt")));
    await assert.rejects(access(file("shell-ran.txt")));
    assert.equal(await readFile(file("notes.txt"), "utf8"), "USER_ALLOW_NOTES_PUBLIC\n");

    const question = { questions: [{ question: "Continue?", header: "Continue", options: [{ label: "Yes", description: "Go on" }] }] };
    for (const agent of [reviewer, AGENT]) assertDenied(await outcome(agent, "question", question), `${agent} question`);
  } finally {
    await alt.close();
  }
});

test("a project under a folder named like a secret stays readable to the reviewer", async () => {
  const alt = await serveOn(pkgDir, {}, { parent: "infra.aws" });
  try {
    await writeFile(path.join(alt.project, "README.md"), "NESTED_PUBLIC\n");
    await writeFile(path.join(alt.project, ".env"), "NESTED_SECRET\n");
    const read = (name) => toolOutcome("pstack/comment-sicko", "read", { path: path.join(alt.project, name) }, alt.api);
    const readme = await read("README.md");
    assert.ok(readme.result?.includes("NESTED_PUBLIC"), JSON.stringify(readme));
    const secret = await read(".env");
    assert.ok(!(secret.result ?? "").includes("NESTED_SECRET"), JSON.stringify(secret));
  } finally {
    await alt.close();
  }
});

test("a registered rule selects a model default and explicit export selects the older session", async () => {
  const rule = path.join(configDir, "rules", "pstack-models.md");
  const config = path.join(configDir, "opencode.jsonc");
  model.script = () => ({ text: "Rule probe" });
  const older = await promptSession("Older session", "RULE_BEFORE");
  const before = await until(() => model.requests.find((request) =>
    request.tools?.length && hasMessageText(request, "RULE_BEFORE")), "prompt before rule");
  assert.ok(!hasMessageText(before, "MODEL_RULE_PROBE"));

  await mkdir(path.dirname(rule), { recursive: true });
  await writeFile(rule, "bug-fix: scripted/delegate#medium\njudgment and prose: scripted/plain\nMODEL_RULE_PROBE\n");
  await writeFile(config, JSON.stringify({ instructions: [rule] }));
  await api("/api/location/reload", {});
  let dispatched = false;
  model.script = (request) => {
    if (request.tools?.length && !dispatched && hasMessageText(request, "RULE_AFTER") &&
        hasMessageText(request, "judgment and prose: scripted/plain")) {
      dispatched = true;
      return {
        call: {
          name: "subagent",
          input: {
            agent: AGENT,
            description: "Check model without variants",
            prompt: "Run the model default probe.",
            model: "scripted/plain",
          },
        },
      };
    }
    return { text: "Rule probe" };
  };
  const newer = await promptSession("Newer session", "RULE_AFTER");
  const after = await until(() => model.requests.find((request) =>
    request.tools?.length && hasMessageText(request, "RULE_AFTER")), "prompt after rule");
  assert.ok(hasMessageText(after, "MODEL_RULE_PROBE"));
  const child = await until(async () => {
    const children = await api(`/api/session?parentID=${newer.id}`);
    return (Array.isArray(children) ? children : children.items)?.find(({ agent }) => agent === AGENT);
  }, "child using the model default");
  assert.deepEqual(child.model, { providerID: "scripted", id: "plain", variant: "default" });

  const { stdout: list } = await cli("session", "list", "--format", "json");
  const sessions = JSON.parse(list);
  const listed = (id) => sessions.find((session) => session.id === id);
  assert.ok(listed(newer.id));
  assert.equal(listed(older.id)?.directory, listed(newer.id).directory);
  const { stdout: exported } = await cli("session", "export", "--sanitize", older.id);
  assert.ok(JSON.stringify(JSON.parse(exported)).includes(older.id));
  assert.ok(!exported.includes(newer.id));
});
