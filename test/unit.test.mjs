import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { extractLeadingMentions } from "../src/mentions.ts";
import { compilePermissionRule, evaluatePermissionRules, isPathOutsideRoot } from "../src/permissions.ts";
import { loadBundledAgents, loadBundledSkills } from "../src/profiles.ts";

test("extractLeadingMentions captures leading run and stops at prose or paths", () => {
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

test("evaluatePermissionRules applies last-matching-rule semantics and bare shell commands", () => {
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

test("isPathOutsideRoot distinguishes in-project paths from outside targets", () => {
  assert.equal(isPathOutsideRoot("/repo/.env-project", "/repo/.env-project/src/index.ts"), false);
  assert.equal(isPathOutsideRoot("/repo/.env-project", "/etc/passwd"), true);
  assert.equal(isPathOutsideRoot("/repo/proj", "/repo/proj-other/file.ts"), true);
});

test("loadBundledSkills and loadBundledAgents skip malformed files and keep valid ones", async () => {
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
