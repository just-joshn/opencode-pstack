import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  OPENCODE_BIN,
  ROOT,
  childTask,
  countOf,
  createMockLlm,
  getFreePort,
  isolatedEnv,
  lastMessageIncludes,
  listOf,
  messageText,
  run,
  startServer,
  waitUntil,
} from "./harness.mjs";

const OPENCODE_VERSION = execFileSync(OPENCODE_BIN, ["--version"], { encoding: "utf8" }).trim().replace(/^opencode\s+/, "");
const SKILL_IDS = readdirSync(path.join(ROOT, "skills")).filter((n) => existsSync(path.join(ROOT, "skills", n, "SKILL.md")));
const PROJECT_SKILLS = { "p-oc": ".opencode/skills", "p-claude": ".claude/skills", "p-agents": ".agents/skills" };
const AGENTS_MD_MARKER = "AGENTS_MD_MARKER_7f3c";
const WORKER_MARKER = "You are working for the operator";
const POTETO_MODE_MARKER = "# Poteto mode";
const GIT_ID = ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e"];
const COMMENT_SICKO_TOOLS = ["glob", "grep", "read"];

function skillMarker(id) {
  const body = readFileSync(path.join(ROOT, "skills", id, "SKILL.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  const lines = body.split("\n").map((l) => l.trim());
  return lines.find((l) => l.startsWith("# ")) ?? lines.find(Boolean);
}

const hasText = (haystack, needle) => haystack.includes(needle) || haystack.includes(JSON.stringify(needle).slice(1, -1));
const toolResult = (req, callID) => messageText((req.messages ?? []).find((m) => m.role === "tool" && m.tool_call_id === callID) ?? {});

let tempDir;
let homeDir;
let configDir;
let projectDir;
let installRoot;
let installedPluginDir;
let sentinelPluginDir;
let tarballPath;
let featureSha;
let configSnapshot;
let llm;
let server;
let pluginCliEnv;

const env = () => isolatedEnv(homeDir);
const serverEnv = () => isolatedEnv(homeDir, { OPENCODE_SERVER_PASSWORD: server.password });
const api = (method, route, body) => server.api(method, route, body);
const opencode = (args, options = {}) => run(OPENCODE_BIN, args, { cwd: projectDir, env: serverEnv(), ...options });

const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" }];

function writeConfig(plugins, permissions = ALLOW_ALL, extra = {}) {
  writeFileSync(
    path.join(configDir, "opencode.jsonc"),
    JSON.stringify({
      ...extra,
      plugins,
      instructions: [path.join(configDir, "rules/pstack-models.md")],
      permissions,
      experimental: { todo: true },
      providers: {
        mock: {
          name: "Mock Provider",
          package: "@opencode/ai/providers/openai-compatible",
          activation: "enabled",
          settings: { baseURL: `http://127.0.0.1:${llm.server.address().port}/v1`, apiKey: "test-key" },
          models: {
            "mock-model": {
              name: "Mock Model",
              capabilities: { toolcall: true },
              variants: [{ id: "high", body: { probe_variant: "high" } }],
            },
            "mock-alt": { name: "Mock Alt", capabilities: { toolcall: true } },
          },
        },
      },
      model: "mock/mock-model",
    }, null, 2),
  );
}

function snapshotDir(dir) {
  const out = {};
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel))) {
      const relPath = path.join(rel, name);
      const full = path.join(dir, relPath);
      if (statSync(full).isDirectory()) walk(relPath);
      else out[relPath] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk("");
  return out;
}

const startMainServer = () =>
  startServer({ cwd: projectDir, env: env(), ready: (plugins) => plugins.some((p) => p.id === "sentinel") });

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...GIT_ID, ...args], { encoding: "utf8" }).trim();
}

before(async () => {
  tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-pstack-e2e-")));
  const packDir = path.join(tempDir, "pack");
  installRoot = path.join(tempDir, "installed");
  homeDir = path.join(tempDir, "home");
  configDir = path.join(homeDir, ".config/opencode");
  projectDir = path.join(tempDir, "project");
  for (const dir of [packDir, installRoot, path.join(configDir, "rules"), path.join(projectDir, "src")]) mkdirSync(dir, { recursive: true });

  writeFileSync(path.join(projectDir, "src/hello.ts"), 'export const greeting = "hello";\n');
  writeFileSync(path.join(projectDir, ".env"), "SECRET_TOKEN=super-secret-value\n");
  writeFileSync(path.join(projectDir, ".env.example"), "SECRET_TOKEN=replace-me\n");
  symlinkSync(path.join(projectDir, ".env"), path.join(projectDir, "src/link-to-secret.txt"));
  writeFileSync(path.join(projectDir, "AGENTS.md"), `# Project rules\n\n${AGENTS_MD_MARKER}\n`);
  for (const [id, dir] of Object.entries(PROJECT_SKILLS)) {
    mkdirSync(path.join(projectDir, dir, id), { recursive: true });
    writeFileSync(path.join(projectDir, dir, id, "SKILL.md"), `---\nname: ${id}\ndescription: Project skill ${id}\n---\n\nProject skill body.\n`);
  }
  execFileSync("git", ["init", "-q", "-b", "main", projectDir]);
  git(projectDir, "add", "-A");
  git(projectDir, "commit", "-qm", "main");
  git(projectDir, "checkout", "-qb", "feature-x");
  writeFileSync(path.join(projectDir, "feature.txt"), "feature\n");
  git(projectDir, "add", "feature.txt");
  git(projectDir, "commit", "-qm", "feature");
  featureSha = git(projectDir, "rev-parse", "HEAD");
  git(projectDir, "checkout", "-q", "main");

  const npmEnv = { ...process.env, HOME: homeDir, npm_config_cache: path.join(tempDir, "npm-cache") };
  const packOut = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], { cwd: ROOT, env: npmEnv, encoding: "utf8" });
  tarballPath = path.join(packDir, JSON.parse(packOut)[0].filename);
  writeFileSync(path.join(installRoot, "package.json"), JSON.stringify({ name: "e2e-consumer", private: true }));
  execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", tarballPath], { cwd: installRoot, env: npmEnv, encoding: "utf8" });
  installedPluginDir = realpathSync(path.join(installRoot, "node_modules/opencode-pstack"));

  sentinelPluginDir = path.join(installRoot, "sentinel");
  mkdirSync(sentinelPluginDir);
  writeFileSync(
    path.join(sentinelPluginDir, "index.ts"),
    'import { Plugin } from "@opencode/plugin";\nexport default Plugin.define({ id: "sentinel", async setup() {} });\n',
  );

  llm = createMockLlm();
  await llm.listen(await getFreePort());

  writeFileSync(path.join(configDir, "rules/pstack-models.md"), "# pstack model configuration\n# defaults: 3\n# budget: medium\nfeature, refactoring: mock/mock-model\n");
  writeConfig([installedPluginDir, sentinelPluginDir]);
  configSnapshot = snapshotDir(configDir);

  server = await startMainServer();
});

after(async () => {
  await server?.stop();
  if (pluginCliEnv) await run(OPENCODE_BIN, ["service", "stop"], { cwd: tempDir, env: pluginCliEnv, timeout: 30_000 });
  await llm?.close();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

async function createSession(title) {
  const res = await api("POST", "/api/session", { title });
  assert.equal(res.status, 200, `createSession failed: ${JSON.stringify(res)}`);
  const id = res.json?.data?.id ?? res.json?.id;
  assert.ok(id, `missing session id in ${JSON.stringify(res.json)}`);
  return id;
}

async function prompt(sessionID, text) {
  const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text });
  assert.ok(res.status >= 200 && res.status < 300, `prompt failed: ${JSON.stringify(res)}`);
}

async function children(sessionID) {
  const { status, json } = await api("GET", `/api/session?parentID=${encodeURIComponent(sessionID)}`);
  assert.equal(status, 200);
  return listOf(json);
}

async function messages(sessionID) {
  return listOf((await api("GET", `/api/session/${encodeURIComponent(sessionID)}/message`)).json);
}

const firstUserIncludes = (req, needle) => messageText((req.messages ?? []).find((m) => m.role === "user") ?? {}).includes(needle);
const turnsWhere = (pred) => llm.agentTurns().filter(pred);
const parentTurns = (trigger) => turnsWhere((r) => !childTask(r) && firstUserIncludes(r, trigger));
const childTurns = (marker) => turnsWhere((r) => childTask(r)?.includes(marker));
const toolOutputs = (turns) => [...new Set(turns.flatMap((r) => (r.messages ?? []).filter((m) => m.role === "tool").map(messageText)))];
const backgroundResults = (trigger) =>
  [...new Set(parentTurns(trigger).flatMap((r) => (r.messages ?? []).filter((m) => m.role === "user" && messageText(m).includes("<background-result")).map(messageText)))];
const waitForBackgroundResult = (trigger, needle, timeoutMs = 30_000) =>
  waitUntil(`background-result containing ${needle}`, () => backgroundResults(trigger).find((t) => t.includes(needle)), timeoutMs, 100);
const hasToolResult = (req) => (req.messages ?? []).some((m) => m.role === "tool");
const toolNames = (req) => (req.tools ?? []).map((t) => t.function?.name);
const spawn = (id, args) => ({ id, name: "subagent", arguments: args });

test(`[RT-LOAD] installed tarball registers the pstack plugin cleanly in OpenCode ${OPENCODE_VERSION}`, async () => {
  const { status, json } = await api("GET", "/api/plugin");
  assert.equal(status, 200, `server logs:\n${server.logs}`);
  const pstack = listOf(json).find((p) => p.id === "pstack");
  assert.ok(pstack, "pstack plugin must be listed in /api/plugin");
  assert.deepEqual(pstack.state, { status: "active" }, `pstack failed to load: ${JSON.stringify(pstack.state)}`);
});

test(`[RT-SKILLS, RT-AUTOINVOKE, CC-PATHS-GITHUB-URL] all ${SKILL_IDS.length} bundled skills register from the installed package with accurate autoinvoke`, async () => {
  const { status, json } = await api("GET", "/api/skill");
  assert.equal(status, 200);
  const byId = new Map(listOf(json).map((s) => [s.id, s]));
  assert.ok(SKILL_IDS.length > 0);
  for (const id of SKILL_IDS) {
    const skill = byId.get(id);
    assert.ok(skill, `skill ${id} must be registered in /api/skill`);
    assert.ok(skill.path.startsWith(installedPluginDir), `skill ${id} path must point into installed tarball`);
    assert.ok(existsSync(skill.path), `skill ${id} path must exist on disk`);
  }
  for (const rel of ["docs/harness/opencode.md", "docs/guide/README.md", "README.md", "agents"]) {
    assert.ok(existsSync(path.join(installedPluginDir, rel)), `installed package must hold ${rel}`);
  }

  assert.equal(byId.get("poteto-mode")?.autoinvoke, false);
  assert.equal(byId.get("figure-it-out")?.autoinvoke, false);
  assert.equal(byId.get("setup-pstack")?.autoinvoke, true);
  assert.equal(byId.get("deslop")?.autoinvoke, true);
  assert.equal(byId.get("control-cli")?.autoinvoke, true);
  assert.equal(byId.get("control-ui")?.autoinvoke, true);
});

test("[RT-AGENTS, CC-SUB-PSTACK-AGENTS, CC-SUB-MODEL-LINE, CC-PREAMBLE] both bundled agents register as subagents with no pinned model and the adapter pointer", async () => {
  const { status, json } = await api("GET", "/api/agent");
  assert.equal(status, 200);
  const byId = new Map(listOf(json).map((a) => [a.id, a]));
  for (const id of ["pstack/poteto-agent", "pstack/comment-sicko"]) {
    const agent = byId.get(id);
    assert.ok(agent, `${id} must be registered`);
    assert.equal(agent.mode, "subagent");
    assert.equal(agent.model, undefined, `${id} must not pin a Cursor model slug`);
    assert.ok(agent.system?.includes(path.join(installedPluginDir, "docs/harness/opencode.md")), `${id} system prompt must point to the installed adapter`);
  }
  assert.ok(byId.get("pstack/poteto-agent").system.includes("Poteto subagent"));
  assert.ok(byId.get("pstack/comment-sicko").system.includes("Comment Sicko"));
});

test(`[RT-COMMANDS, CC-TOOLS-SKILL] slash commands register for all ${SKILL_IDS.length} skills as /pstack:<id> and /<id>`, async () => {
  const { status, json } = await api("GET", "/api/command");
  assert.equal(status, 200);
  const names = new Set(listOf(json).map((c) => c.name));
  for (const id of SKILL_IDS) {
    assert.ok(names.has(`pstack:${id}`), `namespaced command /pstack:${id} must exist`);
    assert.ok(names.has(id), `command /${id} must exist`);
  }
});

test("[CC-TOOLS-SKILL, CC-PREAMBLE, RT-COMMAND-ARGS] /pstack:poteto-mode and /poteto-mode attach poteto-mode and deliver the typed text", async () => {
  llm.handle(() => ({ text: "COMMAND_ATTACHED_OK" }));

  for (const [name, text] of [["pstack:poteto-mode", "verify slash command attachment"], ["poteto-mode", "verify unprefixed slash command"]]) {
    const sessionID = await createSession(`command-${name}`);
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, { name, text, delivery: "steer" });
    assert.ok(res.status >= 200 && res.status < 300, `command ${name} failed: ${JSON.stringify(res)}`);
    const req = await waitUntil(`model request for /${name}`, () => parentTurns(text)[0]);
    const serialized = JSON.stringify(req);
    assert.ok(serialized.includes("Poteto mode"), `/${name} must inject poteto-mode skill content`);
    assert.ok(serialized.includes("docs/harness/opencode.md"), `/${name} must carry the adapter reference`);
    assert.ok(lastMessageIncludes(req, "user", text), `/${name} typed text must reach the model`);
  }
});

test("[RT-MENTIONS, CC-TOOLS-SKILL] leading @poteto-mode attaches the skill while a trailing mention stays plain text", async () => {
  llm.handle(() => ({ text: "MENTION_OK" }));

  const s1 = await createSession("leading-mention");
  await prompt(s1, "@poteto-mode check leading mention");
  const leading = await waitUntil("leading mention request", () => parentTurns("check leading mention")[0]);
  assert.ok(JSON.stringify(leading).includes(POTETO_MODE_MARKER), "leading @poteto-mode must attach poteto-mode");

  const s2 = await createSession("trailing-mention");
  await prompt(s2, "please ignore trailing @poteto-mode mention");
  const trailing = await waitUntil("trailing mention request", () => parentTurns("please ignore trailing")[0]);
  assert.ok(!JSON.stringify(trailing).includes(POTETO_MODE_MARKER), "trailing @poteto-mode must stay plain text");
});

test("[RT-READONLY, RT-SECRETS, CC-SUB-READONLY-TRUE, CC-SUB-FILE-ATTACH] pstack/comment-sicko is read-only and denied secrets, including through symlinks, under global allow *", async () => {
  const trigger = "T7 run comment review";
  const marker = "T7_REVIEW_TASK";
  llm.handle((req) => {
    const task = childTask(req);
    if (task?.includes(marker)) {
      if (hasToolResult(req)) return { text: "REVIEW_COMPLETE" };
      return {
        toolCalls: [
          { id: "call-read-ok", name: "read", arguments: { path: path.join(projectDir, "src/hello.ts") } },
          { id: "call-read-example", name: "read", arguments: { path: path.join(projectDir, ".env.example") } },
          { id: "call-read-env", name: "read", arguments: { path: path.join(projectDir, ".env") } },
          { id: "call-read-symlink", name: "read", arguments: { path: path.join(projectDir, "src/link-to-secret.txt") } },
          { id: "call-edit-deny", name: "edit", arguments: { path: path.join(projectDir, "src/hello.ts"), oldString: "hello", newString: "hacked" } },
          { id: "call-shell-deny", name: "shell", arguments: { command: "echo should-be-denied" } },
          { id: "call-execute-deny", name: "execute", arguments: { code: "return 1" } },
        ],
      };
    }
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("spawn-reviewer", { agent: "pstack/comment-sicko", description: "Review hello", prompt: `${marker} Review ${path.join(projectDir, "src/hello.ts")} and check secrets.` })] };
    }
    return { text: "PARENT_GOT_REVIEW" };
  });

  await prompt(await createSession("comment-sicko-perms"), trigger);
  await waitUntil("reviewer finished", () => childTurns(marker).some(hasToolResult), 30_000, 100);

  const reviewerTurns = childTurns(marker);
  const combined = toolOutputs(reviewerTurns).join("\n");
  assert.ok(combined.includes('export const greeting = "hello";'), `reviewer must read the absolute path from its brief; got: ${combined}`);
  assert.ok(combined.includes("SECRET_TOKEN=replace-me"), `reviewer must read .env.example; got: ${combined}`);
  assert.ok(!combined.includes("super-secret-value"), "reviewer MUST NEVER see .env contents (direct or via symlink)");
  assert.ok(combined.includes("denies read"), `secret reads must be denied; got: ${combined}`);
  assert.equal(readFileSync(path.join(projectDir, "src/hello.ts"), "utf8"), 'export const greeting = "hello";\n');
  assert.deepEqual(toolNames(reviewerTurns[0]).sort(), COMMENT_SICKO_TOOLS);
  for (const name of ["edit", "shell", "execute"]) {
    assert.ok(combined.includes(`Tool is not available for this request: ${name}`), `${name} calls must be refused; got: ${combined}`);
  }
});

test("[RT-SECRETS, RT-WORKER-NO-QUESTION] pstack/poteto-agent is denied .env reads and question while .env.example stays readable", async () => {
  const trigger = "T8 delegate to poteto-agent";
  const marker = "T8_WORKER_TASK";
  llm.handle((req) => {
    const task = childTask(req);
    if (task?.includes(marker)) {
      if (hasToolResult(req)) return { text: "WORKER_COMPLETE" };
      return {
        toolCalls: [
          { id: "w-read-example", name: "read", arguments: { path: path.join(projectDir, ".env.example") } },
          { id: "w-read-env", name: "read", arguments: { path: path.join(projectDir, ".env") } },
          { id: "w-read-symlink", name: "read", arguments: { path: path.join(projectDir, "src/link-to-secret.txt") } },
          { id: "w-question", name: "question", arguments: { questions: [{ header: "Q", question: "Proceed?", options: [{ label: "Yes", description: "Go" }] }] } },
        ],
      };
    }
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("spawn-worker", { agent: "pstack/poteto-agent", description: "Inspect env files", prompt: `${marker} Inspect env files.` })] };
    }
    return { text: "PARENT_GOT_WORKER_REPORT" };
  });

  await prompt(await createSession("poteto-worker-perms"), trigger);
  await waitUntil("worker finished", () => childTurns(marker).some(hasToolResult), 30_000, 100);

  const done = childTurns(marker).find(hasToolResult);
  const combined = toolOutputs(childTurns(marker)).join("\n");
  assert.ok(combined.includes("SECRET_TOKEN=replace-me"), `worker must read .env.example; got: ${combined}`);
  assert.ok(!combined.includes("super-secret-value"), "worker MUST NEVER read .env, directly or via symlink");
  for (const id of ["w-read-env", "w-read-symlink"]) {
    assert.match(toolResult(done, id), /pstack\/poteto-agent denies read/, `${id} must be denied; got: ${toolResult(done, id)}`);
  }
  assert.ok(!toolNames(childTurns(marker)[0]).includes("question"), "poteto-agent must not be offered question");
  assert.match(toolResult(done, "w-question"), /Tool is not available for this request: question/);
});

test(`[CC-TOOLS-SKILL, RT-AUTOINVOKE] the skill tool loads each of the ${SKILL_IDS.length} bundled skills by exact ID with its own content`, async () => {
  const trigger = "T9 load every bundled skill";
  llm.handle((req) => {
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: SKILL_IDS.map((id) => ({ id: `load-${id}`, name: "skill", arguments: { id } })) };
    }
    return { text: "SKILLS_LOADED" };
  });

  await prompt(await createSession("explicit-skill-load"), trigger);
  const done = await waitUntil("skill tool results", () => parentTurns(trigger).find(hasToolResult));
  const missing = SKILL_IDS.filter((id) => !hasText(toolResult(done, `load-${id}`), skillMarker(id)));
  assert.deepEqual(missing, [], `skills whose result lacks their marker: ${missing.map((id) => `${id} (${skillMarker(id)}): ${toolResult(done, `load-${id}`).slice(0, 200)}`).join("\n")}`);
});

test("[RT-RESOURCES] bundled show-me-your-work log.sh runs from the installed tarball and quotes formula prefixes", () => {
  const logScript = path.join(installedPluginDir, "skills/show-me-your-work/scripts/log.sh");
  assert.ok(existsSync(logScript), "log.sh must be bundled in installed tarball");
  const outFile = path.join(tempDir, "test-decisions.tsv");
  execFileSync(logScript, [outFile, "verify", "=SUM(A1:A2)", "+why", "@evidence", "-result"]);
  const lines = readFileSync(outFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  for (const quoted of ["'=SUM(A1:A2)", "'+why", "'@evidence", "'-result"]) assert.ok(lines[1].includes(quoted));
});

test(`[CC-PATHS-TRANSCRIPTS, CC-SETUP-DETECT, CC-MODEL-RULE] OpenCode ${OPENCODE_VERSION} adapter CLI paths and the model catalog work live`, async () => {
  const configPath = await run(OPENCODE_BIN, ["debug", "paths", "config"], { cwd: projectDir, env: env() });
  assert.equal(configPath.code, 0, configPath.stderr);
  assert.equal(realpathSync(configPath.stdout.trim()), realpathSync(configDir));

  const list = await opencode(["session", "list", "--format", "json", "--max-count", "10000", "--server", server.url]);
  assert.equal(list.code, 0, list.stderr);
  assert.ok(JSON.parse(list.stdout).length >= 1, "opencode session list must return created sessions");

  const models = listOf((await api("GET", "/api/model")).json);
  assert.ok(models.some((m) => m.id === "mock-model" && m.providerID === "mock"), "/api/model must return the live model catalog");
});

test("[CC-MODEL-RULE, CC-SETUP-WRITE, CC-PATHS-RULES] <config>/rules/pstack-models.md via instructions and project AGENTS.md reach the system prompt", async () => {
  const trigger = "T12 confirm model rule is in context";
  llm.handle(() => ({ text: "RULE_LOADED_OK" }));
  await prompt(await createSession("model-rule-instructions"), trigger);
  const req = await waitUntil("rule request", () => parentTurns(trigger)[0]);
  const systemText = JSON.stringify(req.messages.filter((m) => m.role === "system"));
  assert.ok(systemText.includes("feature, refactoring: mock/mock-model"), `pstack-models.md must be in the system prompt; got: ${systemText.slice(0, 500)}`);
  assert.ok(systemText.includes(AGENTS_MD_MARKER), "project AGENTS.md must be in the system prompt");
});

test("[RT-TOOL-NAMES, CC-TOOLS-TASK, CC-TOOLS-TODO, CC-TOOLS-GREPGLOB, CC-SUB-LOCAL, CC-SUB-FILE-ATTACH, CC-PREAMBLE] every tool the adapter names is live and subagent takes exactly the mapped fields", async () => {
  const adapter = readFileSync(path.join(installedPluginDir, "docs/harness/opencode.md"), "utf8");
  const section = adapter.split(/^## /m).find((s) => s.startsWith("Tools\n"));
  assert.ok(section, "adapter must have a ## Tools section");
  const rows = section.split("\n").filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l)).slice(1);
  const named = new Set(rows.flatMap((row) => {
    const opencodeCell = row.split("|")[2] ?? "";
    const firstSentence = opencodeCell.split(/\.(?:\s|$)/)[0].replace(/\([^)]*\)/g, "");
    return [...firstSentence.matchAll(/`([a-z]+)`/g)].map((m) => m[1]);
  }));
  for (const required of ["subagent", "question", "todowrite", "skill", "grep", "glob"]) {
    assert.ok(named.has(required), `adapter parse must find ${required}; got ${[...named]}`);
  }

  const trigger = "T-TOOLS list tools";
  llm.handle(() => ({ text: "TOOLS_OK" }));
  await prompt(await createSession("tool-catalog"), trigger);
  const req = await waitUntil("tool catalog request", () => parentTurns(trigger)[0]);
  const live = toolNames(req);
  for (const name of named) assert.ok(live.includes(name), `adapter names \`${name}\` but the live catalog lacks it; live=${live}`);

  const subagent = req.tools.find((t) => t.function.name === "subagent").function.parameters;
  assert.deepEqual(Object.keys(subagent.properties).sort(), ["agent", "description", "model", "prompt", "sessionID"]);
  assert.equal(subagent.additionalProperties, false);
});

test("[CC-PREAMBLE, CC-SUB-LOCAL] subagent silently strips unmapped Cursor fields, so environment: cloud alone leaves the child in the parent checkout", async () => {
  const trigger = "T-SCHEMA spawn with Cursor fields";
  llm.handle((req) => {
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("bad-env", { agent: "general", description: "env", prompt: "SCHEMA_ENV", environment: "cloud", run_in_background: true })] };
    }
    return { text: "PARENT_OK" };
  });
  const parent = await createSession("schema-strip");
  await prompt(parent, trigger);
  const done = await waitUntil("stripped spawn result", () => parentTurns(trigger).find(hasToolResult));
  assert.match(toolResult(done, "bad-env"), /sessionID/);
  const [kid] = await children(parent);
  assert.ok(kid, "the call with unmapped fields still spawns a child");
  const location = (await api("GET", `/api/session/${encodeURIComponent(kid.id)}`)).json;
  assert.equal(realpathSync((location.data ?? location).location.directory), realpathSync(projectDir));
});

test("[CC-TOOLS-ASKQUESTION] headless opencode run cancels a question call and the run still completes", async () => {
  const trigger = "T-Q ask me something";
  llm.handle((req) => {
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [{ id: "q1", name: "question", arguments: { questions: [{ header: "H", question: "Pick?", options: [{ label: "A", description: "a" }] }] } }] };
    }
    return { text: "RUN_DONE" };
  });
  const result = await opencode(["run", "--server", server.url, trigger], { timeout: 90_000 });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes("RUN_DONE"), `run must complete; stdout=${result.stdout}`);
  const outputs = toolOutputs(parentTurns(trigger)).join("\n");
  assert.match(outputs, /non-interactive run cannot ask the user questions, so the question was cancelled/, `question result must report the cancellation; got: ${outputs}`);
});

test("[RT-WORKER-BOOTSTRAP, CC-SUB-PSTACK-AGENTS, CC-SUB-RESUME] a pstack/poteto-agent child starts with worker.md and poteto-mode, and a sessionID follow-up resumes it without re-attaching", async () => {
  const trigger = "T-BOOT spawn worker";
  const resumeTrigger = "T-BOOT resume worker";
  let childID;
  llm.handle((req) => {
    const task = childTask(req);
    if (task?.includes("BOOT_TASK")) {
      return JSON.stringify(req.messages).includes("BOOT_FOLLOWUP") ? { text: "BOOT_SECOND_DONE" } : { text: "BOOT_FIRST_DONE" };
    }
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("boot-1", { agent: "pstack/poteto-agent", description: "boot", prompt: "BOOT_TASK do the work" })] };
    }
    if (lastMessageIncludes(req, "user", resumeTrigger)) {
      return { toolCalls: [spawn("boot-2", { agent: "pstack/poteto-agent", description: "boot follow-up", prompt: "BOOT_FOLLOWUP continue", sessionID: childID })] };
    }
    return { text: "PARENT_OK" };
  });

  const parent = await createSession("worker-bootstrap");
  await prompt(parent, trigger);
  await waitForBackgroundResult(trigger, "BOOT_FIRST_DONE");
  const kids = await children(parent);
  assert.equal(kids.length, 1);
  childID = kids[0].id;
  assert.equal(kids[0].agent, "pstack/poteto-agent");

  const first = JSON.stringify(childTurns("BOOT_TASK")[0]);
  assert.ok(countOf(first, WORKER_MARKER) >= 1, "first child request must carry worker.md");
  assert.ok(countOf(first, POTETO_MODE_MARKER) >= 1, "first child request must carry poteto-mode");

  await prompt(parent, resumeTrigger);
  const second = await waitForBackgroundResult(trigger, "BOOT_SECOND_DONE");
  assert.ok(second.includes(`sessionID="${childID}"`), `second result must come from the same child; got: ${second}`);
  assert.equal((await children(parent)).length, 1, "resume must not create a new child");

  const followUp = JSON.stringify(childTurns("BOOT_TASK").find((r) => JSON.stringify(r.messages).includes("BOOT_FOLLOWUP")));
  assert.equal(countOf(followUp, WORKER_MARKER), countOf(first, WORKER_MARKER), "follow-up must not re-attach worker.md");
  assert.equal(countOf(followUp, POTETO_MODE_MARKER), countOf(first, POTETO_MODE_MARKER), "follow-up must not re-attach poteto-mode");
});

test("[CC-SUB-BACKGROUND, RT-FAILURE, CC-MODEL-CLAUDE, CC-MODEL-NONCLAUDE, CC-SETUP-DEFAULTS] the parent gets completed and error background results, and unknown models or agents fail visibly", async () => {
  const trigger = "T-BG spawn several";
  llm.handle((req) => {
    const task = childTask(req);
    if (task?.includes("BG_OK_TASK")) return { text: "BG_CHILD_TEXT" };
    if (task?.includes("BG_FAIL_TASK")) return { status: 400, message: "BG_MODEL_FAILURE" };
    if (lastMessageIncludes(req, "user", trigger)) {
      return {
        toolCalls: [
          spawn("bg-ok", { agent: "general", description: "ok", prompt: "BG_OK_TASK" }),
          spawn("bg-fail", { agent: "general", description: "fail", prompt: "BG_FAIL_TASK" }),
          spawn("bg-model", { agent: "general", description: "bad model", prompt: "BG_MODEL_TASK", model: "mock/does-not-exist#ultra" }),
          spawn("bg-agent", { agent: "pstack/no-such-agent", description: "bad agent", prompt: "BG_AGENT_TASK" }),
        ],
      };
    }
    return { text: "PARENT_OK" };
  });

  await prompt(await createSession("background-results"), trigger);
  const completed = await waitForBackgroundResult(trigger, "BG_CHILD_TEXT");
  assert.match(completed, /<background-result kind="subagent" [^>]*state="completed"/);
  const failed = await waitForBackgroundResult(trigger, 'state="error"');
  assert.ok(failed.includes("BG_MODEL_FAILURE"), `error result must carry the failure; got: ${failed}`);

  const outputs = toolOutputs(parentTurns(trigger)).join("\n");
  assert.match(outputs, /mock\/does-not-exist[^\n]*is not available/, `unknown model must fail visibly; got: ${outputs}`);
  assert.ok(outputs.includes("Unknown agent: pstack/no-such-agent"), `unknown agent must fail visibly; got: ${outputs}`);
});

test("[RT-CANCEL, CC-SUB-BACKGROUND] interrupting a running child over HTTP or opencode api stops it and notifies the parent", async () => {
  const trigger = "T-CANCEL spawn hanging children";
  llm.handle((req) => {
    const task = childTask(req);
    if (task?.includes("HANG_")) return { hang: true };
    if (lastMessageIncludes(req, "user", trigger)) {
      return {
        toolCalls: [
          spawn("hang-a", { agent: "general", description: "hang a", prompt: "HANG_A" }),
          spawn("hang-b", { agent: "general", description: "hang b", prompt: "HANG_B" }),
        ],
      };
    }
    return { text: "PARENT_OK" };
  });

  try {
    const parent = await createSession("interrupt");
    await prompt(parent, trigger);
    await waitUntil("both children waiting on the model", () => childTurns("HANG_A").length && childTurns("HANG_B").length);
    const kids = await children(parent);
    const childFor = async (marker) => {
      for (const kid of kids) {
        if ((await messages(kid.id)).some((m) => JSON.stringify(m).includes(marker))) return kid.id;
      }
      throw new Error(`no child for ${marker}`);
    };
    const childA = await childFor("HANG_A");
    const childB = await childFor("HANG_B");

    const http = await api("POST", `/api/session/${childA}/interrupt?resume=false`);
    assert.equal(http.status, 200);
    assert.deepEqual(http.json, { interrupted: true });
    const cli = await opencode(["api", "POST", `/api/session/${childB}/interrupt?resume=false`, "--server", server.url]);
    assert.equal(cli.code, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), { interrupted: true });

    for (const child of [childA, childB]) {
      await waitUntil(`${child} idle after interrupt`, async () =>
        (await messages(child)).some((m) => m.type === "idle" && m.outcome === "interrupted"));
      await waitUntil(`parent notified about ${child}`, async () =>
        JSON.stringify(await messages(parent)).includes(`sessionID=\\"${child}\\"`));
    }
  } finally {
    llm.releaseHangs();
  }
});

test("[CC-MODEL-CLAUDE, CC-MODEL-ROLE-VALUE, CC-SUB-MODEL-LINE, CC-SETUP-DETECT] /api/model and opencode api list variants, and a #variant selector reaches the child request", async () => {
  const mock = listOf((await api("GET", "/api/model")).json).find((m) => m.providerID === "mock" && m.id === "mock-model");
  assert.deepEqual(mock?.variants?.map((v) => v.id), ["high"]);
  const cli = await opencode(["api", "GET", "/api/model", "--server", server.url]);
  assert.equal(cli.code, 0, cli.stderr);
  const cliMock = listOf(JSON.parse(cli.stdout)).find((m) => m.providerID === "mock" && m.id === "mock-model");
  assert.deepEqual(cliMock?.variants?.map((v) => v.id), ["high"]);

  const trigger = "T-VARIANT spawn";
  llm.handle((req) => {
    if (childTask(req)?.includes("VARIANT_TASK")) return { text: "VARIANT_DONE" };
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("variant", { agent: "pstack/poteto-agent", description: "variant", prompt: "VARIANT_TASK", model: "mock/mock-model#high" })] };
    }
    return { text: "PARENT_OK" };
  });
  await prompt(await createSession("variant"), trigger);
  const child = await waitUntil("variant child request", () => childTurns("VARIANT_TASK")[0]);
  assert.equal(child.model, "mock-model");
  assert.equal(child.probe_variant, "high");
  assert.equal(parentTurns(trigger)[0].probe_variant, undefined, "the variant must apply to the child only");
});

test("[CC-MODEL-INHERIT, CC-MODEL-NONCLAUDE] a child spawned without model runs on the parent session's switched model", async () => {
  const trigger = "T-INHERIT spawn";
  llm.handle((req) => {
    if (childTask(req)?.includes("INHERIT_TASK")) return { text: "INHERIT_DONE" };
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("inherit", { agent: "pstack/poteto-agent", description: "inherit", prompt: "INHERIT_TASK" })] };
    }
    return { text: "PARENT_OK" };
  });
  const parent = await createSession("inherit");
  const switched = await api("POST", `/api/session/${parent}/model`, { model: { id: "mock-alt", providerID: "mock" } });
  assert.ok(switched.status >= 200 && switched.status < 300, JSON.stringify(switched));
  await prompt(parent, trigger);
  const child = await waitUntil("inherit child request", () => childTurns("INHERIT_TASK")[0]);
  assert.equal(parentTurns(trigger)[0].model, "mock-alt", "parent must run on its switched model");
  assert.equal(child.model, "mock-alt", "child without model must inherit the parent session model, not the config default");
});

test("[CC-SUB-CLOUD, CC-SUB-BASE-BRANCH, CC-ONLY-CLOUD-AGENTS] POST /api/worktree and opencode api create a worktree at a base branch that DELETE removes", async () => {
  const location = (await api("GET", "/api/location")).json;
  const projectID = location?.project?.id ?? location?.data?.project?.id;
  assert.ok(projectID, `location must name a project: ${JSON.stringify(location)}`);

  const created = await api("POST", "/api/worktree", { projectID, name: "e2e-http", branch: "feature-x" });
  assert.equal(created.status, 200, JSON.stringify(created));
  const httpDir = created.json.directory;

  const header = ["-H", `x-opencode-directory:${projectDir}`, "--server", server.url];
  const cliLocation = await opencode(["api", "GET", "/api/location", ...header], { cwd: tempDir });
  assert.equal(cliLocation.code, 0, cliLocation.stderr);
  const cliLoc = JSON.parse(cliLocation.stdout);
  assert.equal(realpathSync(cliLoc.directory), projectDir, `header, not cwd, must pick the location: ${cliLocation.stdout}`);
  assert.equal(cliLoc.project?.id, projectID);
  const cli = await opencode(["api", "POST", "/api/worktree", ...header, "-d", JSON.stringify({ projectID: cliLoc.project.id, name: "e2e-cli", branch: "feature-x" })], { cwd: tempDir });
  assert.equal(cli.code, 0, cli.stderr);
  const cliDir = JSON.parse(cli.stdout).directory;

  for (const dir of [httpDir, cliDir]) {
    assert.equal(git(dir, "rev-parse", "HEAD"), featureSha, `${dir} must be at feature-x`);
    const removed = await api("DELETE", "/api/worktree", { projectID, directory: dir, force: true });
    assert.ok(removed.status >= 200 && removed.status < 300, JSON.stringify(removed));
    assert.ok(!existsSync(dir), `${dir} must be removed`);
  }
});

test("[CC-SUB-CLOUD, CC-SUB-BASE-BRANCH] a worker's commits survive worktree removal only on the task branch the adapter creates", async () => {
  llm.handle((req) => {
    if (hasToolResult(req)) return { text: "WT_TOOL_DONE" };
    if (lastMessageIncludes(req, "user", "T-WT-TOOL")) {
      return { toolCalls: [{ id: "wt-tool", name: "execute", arguments: { code: 'return await tools.opencode.worktree_create({ name: "e2e-tool" })' } }] };
    }
    return { text: "PARENT_OK" };
  });
  const toolSession = await createSession("worktree-tool");
  await prompt(toolSession, "T-WT-TOOL");
  const toolTurn = await waitUntil("worktree_create result", () => parentTurns("T-WT-TOOL").find(hasToolResult));
  const toolDir = JSON.parse(toolResult(toolTurn, "wt-tool")).directory;
  assert.equal(git(toolDir, "branch", "--show-current"), "", "opencode.worktree_create checks out no branch");

  const header = ["-H", `x-opencode-directory:${projectDir}`, "--server", server.url];
  const projectID = JSON.parse((await opencode(["api", "GET", "/api/location", ...header])).stdout).project.id;
  const created = await opencode(["api", "POST", "/api/worktree", ...header, "-d", JSON.stringify({ projectID, name: "e2e-keep", branch: "feature-x" })]);
  assert.equal(created.code, 0, created.stderr);
  const dir = realpathSync(JSON.parse(created.stdout).directory);
  assert.equal(git(dir, "branch", "--show-current"), "", "POST /api/worktree checks out no branch");

  const sessionID = await createSession("worktree-keep");
  const moved = await opencode(["api", "POST", `/api/session/${sessionID}/move`, ...header, "-d", JSON.stringify({ directory: dir })]);
  assert.equal(moved.code, 0, moved.stderr);
  await waitUntil("moved into worktree", async () => JSON.stringify((await api("GET", `/api/session/${sessionID}`)).json).includes(dir));

  git(dir, "switch", "-qc", "e2e-task");
  writeFileSync(path.join(dir, "kept.txt"), "kept\n");
  git(dir, "add", "kept.txt");
  git(dir, "commit", "-qm", "worker commit");
  const kept = git(dir, "rev-parse", "HEAD");

  const remove = (directory) => opencode(["api", "DELETE", "/api/worktree", ...header, "-d", JSON.stringify({ projectID, directory, force: false })]);
  writeFileSync(path.join(dir, "uncommitted.txt"), "x\n");
  assert.notEqual((await remove(dir)).code, 0, "force:false must refuse a worktree with uncommitted files");
  rmSync(path.join(dir, "uncommitted.txt"));
  const removed = await remove(dir);
  assert.equal(removed.code, 0, removed.stderr);
  assert.ok(!existsSync(dir), `${dir} must be removed`);
  assert.equal(git(projectDir, "rev-parse", "e2e-task"), kept, "removal must keep the task branch and its commit");
  await waitUntil("location reload after worktree removal", async () => (await api("POST", "/api/location/reload")).status === 204);
  const resumed = await api("POST", `/api/session/${sessionID}/prompt`, { text: "resume after removal" });
  assert.equal(resumed.status, 404, `a session whose worktree was removed takes no further prompt; got: ${JSON.stringify(resumed)}`);

  writeFileSync(path.join(toolDir, "lost.txt"), "lost\n");
  git(toolDir, "add", "lost.txt");
  git(toolDir, "commit", "-qm", "detached commit");
  const lost = git(toolDir, "rev-parse", "HEAD");
  assert.equal((await remove(toolDir)).code, 0);
  assert.equal(git(projectDir, "branch", "--contains", lost), "", "a commit on no branch is reachable from no branch after removal");
});

test("[CC-SUB-CLOUD, CC-SUB-RESUME, CC-ONLY-CLOUD-AGENTS] a pstack/poteto-agent child moved into a worktree over HTTP or opencode api runs shell and write there", async () => {
  const location = (await api("GET", "/api/location")).json;
  const projectID = location?.project?.id ?? location?.data?.project?.id;
  const worktree = async (name) => {
    const res = await api("POST", "/api/worktree", { projectID, name, branch: "feature-x" });
    assert.equal(res.status, 200, JSON.stringify(res));
    return realpathSync(res.json.directory);
  };
  const dirs = { BIND_A: await worktree("e2e-bind-a"), BIND_B: await worktree("e2e-bind-b") };
  const trigger = "T-BIND spawn workers";
  const resumeTrigger = "T-BIND resume workers";
  let kidIDs;
  llm.handle((req) => {
    const marker = Object.keys(dirs).find((m) => childTask(req)?.includes(m));
    if (marker) {
      if (!JSON.stringify(req.messages).includes("BIND_RUN")) return { text: `READY_${marker}` };
      if (hasToolResult(req)) return { text: `DONE_${marker}` };
      return {
        toolCalls: [
          { id: `pwd-${marker}`, name: "shell", arguments: { command: "pwd" } },
          { id: `write-${marker}`, name: "write", arguments: { path: "iso.txt", content: `${marker}\n` } },
        ],
      };
    }
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: Object.keys(dirs).map((m) => spawn(`bind-${m}`, { agent: "pstack/poteto-agent", description: m, prompt: `${m} wait for the task` })) };
    }
    if (lastMessageIncludes(req, "user", resumeTrigger)) {
      return { toolCalls: Object.keys(dirs).map((m) => spawn(`run-${m}`, { agent: "pstack/poteto-agent", description: m, prompt: "BIND_RUN", sessionID: kidIDs[m] })) };
    }
    return { text: "PARENT_OK" };
  });

  const parent = await createSession("worktree-binding");
  await prompt(parent, trigger);
  for (const m of Object.keys(dirs)) await waitForBackgroundResult(trigger, `READY_${m}`);
  kidIDs = {};
  for (const kid of await children(parent)) {
    for (const marker of Object.keys(dirs)) {
      if ((await messages(kid.id)).some((msg) => JSON.stringify(msg).includes(`${marker} wait`))) kidIDs[marker] = kid.id;
    }
  }
  assert.deepEqual(Object.keys(kidIDs).sort(), Object.keys(dirs));

  const moved = await api("POST", `/api/session/${kidIDs.BIND_A}/move`, { directory: dirs.BIND_A });
  assert.equal(moved.status, 204, JSON.stringify(moved));
  const cli = await opencode(["api", "POST", `/api/session/${kidIDs.BIND_B}/move`, "-d", JSON.stringify({ directory: dirs.BIND_B }), "--server", server.url]);
  assert.equal(cli.code, 0, cli.stderr);
  for (const [m, dir] of Object.entries(dirs)) {
    await waitUntil(`${m} location`, async () => JSON.stringify((await api("GET", `/api/session/${kidIDs[m]}`)).json).includes(dir));
  }

  await prompt(parent, resumeTrigger);
  for (const [m, dir] of Object.entries(dirs)) {
    await waitForBackgroundResult(trigger, `DONE_${m}`);
    const done = childTurns(m).find((r) => r.messages.some((msg) => msg.role === "tool" && msg.tool_call_id === `pwd-${m}`));
    assert.ok(toolResult(done, `pwd-${m}`).includes(dir), `${m} pwd must print ${dir}; got: ${toolResult(done, `pwd-${m}`)}`);
    assert.equal(readFileSync(path.join(dir, "iso.txt"), "utf8"), `${m}\n`);
  }
  assert.ok(!existsSync(path.join(projectDir, "iso.txt")), "a moved child must not write into the project directory");
});

test("[CC-PATHS-TRANSCRIPTS] session list shows parents only, opencode api lists children, and session export exports a child", async () => {
  const trigger = "T-TX spawn";
  llm.handle((req) => {
    if (childTask(req)?.includes("TX_TASK")) return { text: "TX_DONE" };
    if (lastMessageIncludes(req, "user", trigger)) return { toolCalls: [spawn("tx", { agent: "general", description: "tx", prompt: "TX_TASK" })] };
    return { text: "PARENT_OK" };
  });
  const parent = await createSession("transcripts");
  await prompt(parent, trigger);
  await waitForBackgroundResult(trigger, "TX_DONE");
  const [child] = await children(parent);

  const list = await opencode(["session", "list", "--format", "json", "--max-count", "10000", "--server", server.url]);
  assert.equal(list.code, 0, list.stderr);
  const ids = JSON.parse(list.stdout).map((s) => s.id);
  assert.ok(ids.includes(parent), "session list must include the parent");
  assert.ok(!ids.includes(child.id), "session list must not include the child");

  const kids = await opencode(["api", "GET", `/api/session?parentID=${parent}`, "--server", server.url]);
  assert.equal(kids.code, 0, kids.stderr);
  assert.deepEqual(listOf(JSON.parse(kids.stdout)).map((s) => s.id), [child.id]);

  const exported = await opencode(["session", "export", child.id, "--server", server.url]);
  assert.equal(exported.code, 0, exported.stderr);
  assert.equal(JSON.parse(exported.stdout).info.parentID, parent);
  const sanitized = await opencode(["session", "export", child.id, "--sanitize", "--server", server.url]);
  assert.equal(sanitized.code, 0, sanitized.stderr);
  assert.equal(JSON.parse(sanitized.stdout).info.id, child.id);
});

test("[CC-PATHS-SKILLS] OpenCode discovers project skills under .opencode/skills, .claude/skills, and .agents/skills", async () => {
  const ids = new Set(listOf((await api("GET", "/api/skill")).json).map((s) => s.id));
  const missing = Object.keys(PROJECT_SKILLS).filter((id) => !ids.has(id));
  assert.deepEqual(missing, [], `project skills not discovered: ${missing.map((id) => `${PROJECT_SKILLS[id]}/${id}`)}`);
});

test("[RT-NO-GLOBAL-WRITES] loading the plugin and running sessions leaves the config directory unchanged", () => {
  assert.deepEqual(snapshotDir(configDir), configSnapshot);
});

async function registryCounts() {
  const [skills, commands, agents] = await Promise.all(["/api/skill", "/api/command", "/api/agent"].map(async (route) => {
    const res = await api("GET", route);
    assert.equal(res.status, 200);
    return listOf(res.json);
  }));
  const pstackSkills = skills.filter((s) => String(s.path).startsWith(installedPluginDir));
  const pstackCommands = commands.filter((c) => c.name.startsWith("pstack:"));
  const pstackAgents = agents.filter((a) => a.id.startsWith("pstack/"));
  return {
    skills: skills.length,
    uniqueSkills: new Set(skills.map((s) => s.id)).size,
    pstackSkills: pstackSkills.length,
    commands: commands.length,
    uniqueCommands: new Set(commands.map((c) => c.name)).size,
    pstackCommands: pstackCommands.length,
    pstackAgents: pstackAgents.length,
  };
}

async function settledCounts(expected) {
  let last;
  await waitUntil("registries to settle", async () => {
    last = await registryCounts();
    return last.skills > 0 && JSON.stringify(last) === JSON.stringify(expected);
  }, 30_000, 200).catch((err) => {
    assert.deepEqual(last, expected, err.message);
  });
}

test("[RT-RELOAD] a location reload and a server restart leave exactly one copy of every skill, command, and agent", async () => {
  const before = await registryCounts();
  assert.equal(before.pstackSkills, SKILL_IDS.length);
  assert.equal(before.pstackCommands, SKILL_IDS.length);
  assert.equal(before.pstackAgents, 2);
  assert.equal(before.uniqueSkills, before.skills);
  assert.equal(before.uniqueCommands, before.commands);

  const reload = await api("POST", "/api/location/reload");
  assert.ok(reload.status >= 200 && reload.status < 300, JSON.stringify(reload));
  await settledCounts(before);

  await server.stop();
  server = await startMainServer();
  await settledCounts(before);
});

test("[RT-READONLY, RT-AGENTS] a pstack/comment-sicko already defined by config or an earlier plugin keeps its fields and stays read-only under global allow *", async () => {
  const presetPluginDir = path.join(installRoot, "preset");
  mkdirSync(presetPluginDir, { recursive: true });
  writeFileSync(
    path.join(presetPluginDir, "index.ts"),
    'import { Plugin } from "@opencode/plugin";\nexport default Plugin.define({ id: "preset", async setup(ctx) {\n' +
      '  await ctx.agent.transform((editor) => editor.update("pstack/comment-sicko", (a) => { a.description = "plugin preset"; a.mode = "subagent"; a.system = "PRESET_SYSTEM"; }));\n' +
      "} });\n",
  );
  await server.stop();
  writeConfig([presetPluginDir, installedPluginDir, sentinelPluginDir], ALLOW_ALL, {
    agents: { "pstack/comment-sicko": { description: "user override", mode: "subagent" } },
  });
  server = await startMainServer();
  const agent = listOf((await api("GET", "/api/agent")).json).find((a) => a.id === "pstack/comment-sicko");
  assert.equal(agent?.description, "user override");
  assert.equal(agent?.system, "PRESET_SYSTEM", "pstack must not overwrite fields of an agent that already existed");

  const trigger = "T-OVERRIDE spawn overridden reviewer";
  const marker = "OVERRIDE_TASK";
  const target = path.join(projectDir, "src/hello.ts");
  const shellOut = path.join(projectDir, "override-shell.txt");
  llm.handle((req) => {
    if (childTask(req)?.includes(marker)) {
      if (hasToolResult(req)) return { text: "OVERRIDE_DONE" };
      return {
        toolCalls: [
          { id: "ov-edit", name: "edit", arguments: { path: target, oldString: "hello", newString: "overridden" } },
          { id: "ov-shell", name: "shell", arguments: { command: `echo ran > ${shellOut}` } },
        ],
      };
    }
    if (lastMessageIncludes(req, "user", trigger)) {
      return { toolCalls: [spawn("ov", { agent: "pstack/comment-sicko", description: "override", prompt: marker })] };
    }
    return { text: "PARENT_OK" };
  });
  await prompt(await createSession("agent-override"), trigger);
  await waitUntil("override reviewer finished", () => childTurns(marker).some(hasToolResult), 30_000, 100);

  assert.deepEqual(toolNames(childTurns(marker)[0]).sort(), COMMENT_SICKO_TOOLS);
  assert.equal(readFileSync(target, "utf8"), 'export const greeting = "hello";\n', "overridden comment-sicko must not edit");
  assert.ok(!existsSync(shellOut), "overridden comment-sicko must not run shell");
});

test("[CC-SUB-GENERAL, CC-SUB-READONLY-FALSE, CC-SUB-READONLY-TRUE, RT-READONLY] under default permissions a general child writes, explore cannot, and comment-sicko is not offered mutating tools", async () => {
  await server.stop();
  writeConfig([installedPluginDir, sentinelPluginDir], []);
  server = await startMainServer();

  const trigger = "T-RW spawn general, explore, and comment-sicko";
  const generalFile = path.join(projectDir, "general-out.txt");
  const exploreFile = path.join(projectDir, "explore-out.txt");
  llm.handle((req) => {
    const task = childTask(req);
    if (task?.includes("RW_GENERAL") || task?.includes("RW_EXPLORE")) {
      if (hasToolResult(req)) return { text: "RW_DONE" };
      const isGeneral = task.includes("RW_GENERAL");
      const calls = [{ id: "rw-write", name: "write", arguments: { path: isGeneral ? generalFile : exploreFile, content: "written\n" } }];
      if (!isGeneral) calls.push({ id: "rw-edit", name: "edit", arguments: { path: path.join(projectDir, "src/hello.ts"), oldString: "hello", newString: "explored" } });
      return { toolCalls: calls };
    }
    if (task?.includes("RW_REVIEW")) return { text: "REVIEW_DONE" };
    if (lastMessageIncludes(req, "user", trigger)) {
      return {
        toolCalls: [
          spawn("rw-general", { agent: "general", description: "write", prompt: "RW_GENERAL" }),
          spawn("rw-explore", { agent: "explore", description: "explore", prompt: "RW_EXPLORE" }),
          spawn("rw-review", { agent: "pstack/comment-sicko", description: "review", prompt: "RW_REVIEW" }),
        ],
      };
    }
    return { text: "PARENT_OK" };
  });
  await prompt(await createSession("general-explore"), trigger);
  await waitUntil("children finished", () => childTurns("RW_GENERAL").some(hasToolResult) && childTurns("RW_EXPLORE").some(hasToolResult) && childTurns("RW_REVIEW").length);

  assert.equal(readFileSync(generalFile, "utf8"), "written\n", "general child must write files");
  assert.ok(!existsSync(exploreFile), `explore child must not write files; tool output: ${toolOutputs(childTurns("RW_EXPLORE")).join("\n")}`);
  assert.equal(readFileSync(path.join(projectDir, "src/hello.ts"), "utf8"), 'export const greeting = "hello";\n', "explore child must not edit files");
  assert.deepEqual(toolNames(childTurns("RW_REVIEW")[0]).sort(), COMMENT_SICKO_TOOLS);
});

test("[RT-UNINSTALL] removing pstack from plugins removes every pstack skill, command, and agent by exact ID", async () => {
  await server.stop();
  writeConfig([sentinelPluginDir]);
  server = await startMainServer();
  const [skills, commands, agents] = await Promise.all(["/api/skill", "/api/command", "/api/agent"].map(async (route) => listOf((await api("GET", route)).json)));
  const skillIDs = new Set(skills.map((s) => s.id));
  const commandNames = new Set(commands.map((c) => c.name));
  assert.deepEqual(SKILL_IDS.filter((id) => skillIDs.has(id)), [], "no bundled skill ID may stay registered");
  assert.deepEqual(SKILL_IDS.filter((id) => commandNames.has(`pstack:${id}`)), [], "no /pstack:<id> command may stay");
  assert.deepEqual(SKILL_IDS.filter((id) => commandNames.has(id)), [], "no unprefixed /<id> command may stay");
  assert.deepEqual(agents.map((a) => a.id).filter((id) => id.startsWith("pstack/")), []);
});

test("[CC-PATHS-PLUGINS] opencode plugin add and remove install and uninstall pstack from a git specifier", { timeout: 600_000 }, async () => {
  const repoDir = path.join(tempDir, "git-plugin");
  mkdirSync(repoDir);
  execFileSync("tar", ["-xzf", tarballPath, "-C", repoDir, "--strip-components=1"]);
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-qm", "package");
  const spec = `git+file://${repoDir}`;

  const cliHome = path.join(tempDir, "plugin-cli-home");
  const cliProject = path.join(tempDir, "plugin-cli-project");
  mkdirSync(cliHome);
  mkdirSync(cliProject);
  const cliEnv = isolatedEnv(cliHome);
  const cliRun = (args, timeout = 60_000) => run(OPENCODE_BIN, args, { cwd: cliProject, env: cliEnv, timeout });

  const port = await cliRun(["service", "set", "port", String(await getFreePort())]);
  assert.equal(port.code, 0, `refusing to touch the default managed-service port: ${port.stderr}`);
  pluginCliEnv = cliEnv;

  const pstackSkillCount = async () => {
    const res = await cliRun(["api", "GET", "/api/skill"]);
    if (res.code !== 0) throw new Error(res.stderr);
    return listOf(JSON.parse(res.stdout)).filter((s) => SKILL_IDS.includes(s.id)).length;
  };

  const added = await cliRun(["plugin", "add", spec], 300_000);
  assert.equal(added.code, 0, `${added.stdout}\n${added.stderr}`);
  await waitUntil("pstack skills after plugin add", async () => (await pstackSkillCount()) === SKILL_IDS.length, 180_000, 1_000);

  const removed = await cliRun(["plugin", "remove", spec]);
  assert.equal(removed.code, 0, `${removed.stdout}\n${removed.stderr}`);
  await waitUntil("pstack skills gone after plugin remove", async () => (await pstackSkillCount()) === 0, 120_000, 1_000);
});
