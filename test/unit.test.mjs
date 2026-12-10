import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import plugin from "../src/index.ts";
import { extractLeadingMentions } from "../src/mentions.ts";
import { compilePermissionRule, deniedTools, evaluatePermissionRules, isPathOutsideRoot } from "../src/permissions.ts";
import { loadBundledAgents, loadBundledSkills } from "../src/profiles.ts";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const UPSTREAM = process.env.CURSOR_PLUGINS_DIR ?? "/tmp/cursor-plugins-upstream";
const bundledRules = async () =>
  new Map((await loadBundledAgents(pathToFileURL(join(ROOT, "agents/")))).map((a) => [a.name, a.permissions.map(compilePermissionRule)]));

test("[RT-READONLY, RT-WORKER-NO-QUESTION] deniedTools strips every tool an agent's generated rules deny outright", async () => {
  const rules = await bundledRules();
  const tools = [
    "read", "glob", "grep", "skill", "edit", "write", "shell", "subagent", "question", "todowrite", "webfetch",
    "websearch", "execute", "worktree_create", "worktree_list", "worktree_remove", "opencode_session_move",
    "opencode_session_rename", "some_plugin_tool",
  ];
  const keep = (agent) => tools.filter((t) => !deniedTools(rules.get(agent), tools).includes(t));
  assert.deepEqual(keep("pstack/comment-sicko"), ["read", "glob", "grep", "skill"]);
  assert.deepEqual(deniedTools(rules.get("pstack/poteto-agent"), tools), ["question"]);
});

test("[RT-READONLY] the evaluate hook falls back to the session's agent when the event names none", async () => {
  const hooks = {};
  const noop = async () => {};
  const ctx = {
    skill: { transform: async (fn) => fn({ get: () => undefined, add: noop }), list: async () => ({ data: [] }) },
    agent: { transform: async (fn) => fn({ get: () => undefined, update: (_id, f) => f({ permissions: [] }) }) },
    command: { list: async () => ({ data: [] }), transform: async (fn) => fn({ add: noop }) },
    permission: { hook: async (name, fn) => { hooks[name] = fn; } },
    session: {
      hook: async (name, fn) => { hooks[name] = fn; },
      get: async () => ({ agent: "pstack/comment-sicko", location: { directory: ROOT } }),
    },
  };
  await plugin.setup(ctx);
  const event = { sessionID: "ses_x", action: "edit", resources: ["src/index.ts"], effect: "allow" };
  await hooks.evaluate(event);
  assert.equal(event.effect, "deny");
  assert.match(event.message, /pstack\/comment-sicko denies edit/);
});

const REQUIRED_ROOTS = [
  "pstack/agents",
  "pstack/docs/guide",
  "pstack/LICENSE",
  "cursor-team-kit/LICENSE",
  "cursor-team-kit/skills/control-cli",
  "cursor-team-kit/skills/control-ui",
  "cursor-team-kit/skills/deslop",
];

test("[ST-GENERATED] the generator exits 1 naming each missing required upstream input", { skip: !existsSync(join(UPSTREAM, "pstack")) && `no upstream checkout at ${UPSTREAM}` }, () => {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "pstack-upstream-")));
  try {
    for (const dir of ["pstack", "cursor-team-kit"]) cpSync(join(UPSTREAM, dir), join(copy, dir), { recursive: true });
    for (const rel of REQUIRED_ROOTS) {
      const target = join(copy, rel);
      renameSync(target, `${target}.hidden`);
      try {
        const res = spawnSync(process.execPath, [join(ROOT, "scripts/generate-opencode-pstack.mjs"), "--check", copy], { encoding: "utf8" });
        assert.equal(res.status, 1, `${rel}: ${res.stdout}${res.stderr}`);
        assert.ok(res.stderr.includes(`FAIL missing required upstream input ${target}`), `${rel}: ${res.stderr}`);
      } finally {
        renameSync(`${target}.hidden`, target);
      }
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test("[RT-MENTIONS] extractLeadingMentions captures leading run and stops at prose or paths", () => {
  assert.deepEqual(
    extractLeadingMentions("  @poteto-mode @tdd, fix the retry bug @unslop"),
    [
      { id: "poteto-mode", start: 2 },
      { id: "tdd", start: 15 },
    ],
  );
  assert.deepEqual(extractLeadingMentions("@src/index.ts review"), []);
  assert.deepEqual(extractLeadingMentions("check @poteto-mode later"), []);
});

test("[RT-READONLY, RT-SECRETS] evaluatePermissionRules applies last-matching-rule semantics and bare shell commands", () => {
  const rules = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "shell", resource: "git status *", effect: "allow" },
  ].map(compilePermissionRule);

  assert.equal(evaluatePermissionRules(rules, "read", "src/app.ts"), "allow");
  assert.equal(evaluatePermissionRules(rules, "read", ".env"), "deny");
  assert.equal(evaluatePermissionRules(rules, "read", ".env.example"), "allow");
  assert.equal(evaluatePermissionRules(rules, "edit", "src/app.ts"), "deny");
  assert.equal(evaluatePermissionRules(rules, "shell", "git status"), "allow");
  assert.equal(evaluatePermissionRules(rules, "shell", "git status -sb"), "allow");
  assert.equal(evaluatePermissionRules(rules, "shell", "rm -rf /"), "deny");
});

test("[RT-SECRETS] isPathOutsideRoot distinguishes in-project paths from outside targets", () => {
  assert.equal(isPathOutsideRoot("/repo/.env-project", "/repo/.env-project/src/index.ts"), false);
  assert.equal(isPathOutsideRoot("/repo/.env-project", "/etc/passwd"), true);
  assert.equal(isPathOutsideRoot("/repo/proj", "/repo/proj-other/file.ts"), true);
});

test("[RT-SKILLS, RT-AUTOINVOKE, RT-AGENTS] loadBundledSkills and loadBundledAgents skip malformed files and keep valid ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pstack-unit-"));
  try {
    const skillsDir = join(dir, "skills");
    mkdirSync(join(skillsDir, "good-skill"), { recursive: true });
    mkdirSync(join(skillsDir, "hidden-skill"), { recursive: true });
    mkdirSync(join(skillsDir, "bad-skill"), { recursive: true });
    writeFileSync(
      join(skillsDir, "good-skill/SKILL.md"),
      "---\nname: good-skill\ndescription: A valid skill\n---\n\nDo good work.\n",
    );
    writeFileSync(
      join(skillsDir, "hidden-skill/SKILL.md"),
      "---\nname: hidden-skill\ndescription: Hidden from autoinvoke\ndisable-model-invocation: true\n---\n\nExplicit only.\n",
    );
    writeFileSync(join(skillsDir, "bad-skill/SKILL.md"), "no frontmatter here");

    const loadedSkills = await loadBundledSkills(pathToFileURL(`${skillsDir}/`));
    assert.equal(loadedSkills.length, 2);
    const byId = new Map(loadedSkills.map((s) => [s.id, s]));
    assert.equal(byId.get("good-skill")?.autoinvoke, true);
    assert.equal(byId.get("hidden-skill")?.autoinvoke, false);

    const agentsDir = join(dir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "ok.md"),
      "---\nname: pstack/ok\ndescription: Valid agent\nmode: subagent\n---\n\nBody.\n",
    );
    writeFileSync(join(agentsDir, "broken.md"), "---\nname: broken\nmode: invalid\n---\n");

    const loadedAgents = await loadBundledAgents(pathToFileURL(`${agentsDir}/`));
    assert.equal(loadedAgents.length, 1);
    assert.equal(loadedAgents[0].name, "pstack/ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
