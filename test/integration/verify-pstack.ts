#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  admitPlaybookModel,
  E2E_MODEL,
  playbookModel,
  probeText,
  verifyServerVersion,
  warmLocation,
} from "../e2e/model.ts";
import {
  at,
  call,
  pstackStatus,
  run,
  startServer,
  toolCalls,
  type Server,
} from "./harness.ts";
import { PACKAGE_ROOT, REPO_ROOT } from "../paths.ts";

const skillRoot = path.join(REPO_ROOT, ".opencode/skills/verify-pstack");
const featureRoot = path.join(skillRoot, "features");
const skillID = "verify-pstack";

async function names(directory: string, suffix: string) {
  return (await readdir(path.join(PACKAGE_ROOT, directory)))
    .filter((name) => name.endsWith(suffix))
    .map((name) => name.slice(0, name.length - suffix.length))
    .sort();
}

async function inventory() {
  const skills = (
    await readdir(path.join(PACKAGE_ROOT, "skills"), { withFileTypes: true })
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const commands = await names("commands", ".md");
  const agents = await names("agents", ".md");
  const playbooks = await names("skills/poteto-mode/playbooks", ".md");
  const benny = (
    await readdir(path.join(PACKAGE_ROOT, "automations/benny/skills"), {
      withFileTypes: true,
    })
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const expected = Object.entries({
    skill: skills,
    command: commands,
    agent: agents,
    playbook: playbooks,
    benny,
  })
    .flatMap(([kind, ids]) => ids.map((id) => `${kind}:${id}`))
    .sort();
  const index = await readFile(path.join(featureRoot, "README.md"), "utf8");
  const pages = (await readdir(featureRoot)).filter(
    (name) => name.endsWith(".md") && name !== "README.md",
  );
  const mapped: string[] = [];
  for (const page of pages) {
    assert.ok(
      index.includes(`](${page})`),
      `${page} is missing from the feature index`,
    );
    const markdown = await readFile(path.join(featureRoot, page), "utf8");
    mapped.push(
      ...Array.from(
        markdown.matchAll(
          /^\| `((?:skill|command|agent|playbook|benny):[\w-]+)` +\| /gm,
        ),
        ([, id]) => id ?? "",
      ),
    );
  }
  assert.deepEqual(
    mapped.sort(),
    expected,
    "Feature map must cover each shipped entry exactly once",
  );
  return { skills, commands, agents, playbooks, benny };
}

async function doctor(
  server: Server,
  evidence: string,
  instance: "active" | "disabled" | "live",
) {
  const version = await verifyServerVersion(server);
  await warmLocation(server);
  const location = at(server);
  const { data: plugins } = await server.client.plugin.list(location);
  const { data: commands } = await server.client.command.list(location);
  const plugin = plugins.find((entry) => entry.id === "pstack");
  assert.equal(plugin?.state.status === "active", instance !== "disabled");
  assert.equal(
    commands.some((command) => command.name === "poteto-mode"),
    instance !== "disabled",
  );
  assert.ok(commands.some((command) => command.name === "goal"));
  const { data: skills } = await server.client.skill.list(location);
  const discovered = skills.find((skill) => skill.id === skillID);
  if (instance !== "live") {
    assert.equal(
      discovered?.path,
      path.join(server.project, `.opencode/skills/${skillID}/SKILL.md`),
    );
  }
  await writeFile(
    path.join(evidence, "doctor.json"),
    JSON.stringify(
      {
        version,
        url: server.baseUrl,
        project: server.project,
        plugin: plugin?.state ?? null,
        commands: commands.map((command) => command.name),
        skill: discovered?.path ?? null,
      },
      null,
      2,
    ),
  );
}

async function drive(
  server: Server,
  evidence: string,
  entry: string,
  kind: "skill" | "command",
) {
  const { id: sessionID } = await server.client.session.create({
    ...at(server),
    title: `Verify ${kind}:${entry}`,
  });
  const text = `Verify ${entry}.\nREPLY verified-${entry}`;
  const target = path.join(evidence, `${kind}-${entry}.json`);
  try {
    if (kind === "command") {
      await server.client.session.command({ sessionID, name: entry, text });
    } else {
      await server.client.session.prompt({
        sessionID,
        text,
        skills: [{ id: entry }],
      });
    }
    await server.client.experimental.session.wait({ sessionID });
    const messages = await server.client.session.context({ sessionID });
    const status =
      entry === "poteto-mode" && kind === "command"
        ? await pstackStatus(server, sessionID)
        : undefined;
    await writeFile(
      target,
      JSON.stringify(
        { action: { kind, entry, text }, messages, status },
        null,
        2,
      ),
    );
    const user = messages.find(
      (message) => message.type === "user" && message.text === text,
    );
    assert.ok(
      user?.type === "user" &&
        (user.skills ?? []).some(
          (skill) => skill.id === entry && Boolean(skill.text?.trim()),
        ),
      `${kind}:${entry} did not attach its instructions`,
    );
    assert.ok(
      messages.some((message) => message.type === "assistant") &&
        messages.some(
          (message) =>
            message.type === "idle" && message.outcome === "succeeded",
        ),
      `${kind}:${entry} did not complete a turn`,
    );
    if (status !== undefined)
      assert.ok(status.run, "/poteto-mode did not open a run");
  } finally {
    await server.client.session.remove({ sessionID });
  }
}

async function interactive(server: Server, evidence: string) {
  await admitPlaybookModel(server);
  const provider = await probeText(server, playbookModel());
  await writeFile(
    path.join(evidence, "provider.json"),
    JSON.stringify({ model: E2E_MODEL, ...provider }, null, 2),
  );
  const child = spawn("opencode", [server.project], {
    cwd: server.project,
    env: { ...server.env, TERM: process.env["TERM"] ?? "xterm-256color" },
    stdio: "inherit",
  });
  const stop = () => {
    child.kill("SIGTERM");
  };
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`OpenCode exited ${String(code ?? signal)}`));
      });
    });
  } finally {
    for (const signal of signals) process.off(signal, stop);
    const { data: sessions } = await server.client.session.list({
      directory: server.project,
    });
    for (const session of sessions) {
      const context = await server.client.session.context({
        sessionID: session.id,
      });
      await writeFile(
        path.join(evidence, `${session.id}.json`),
        JSON.stringify(context, null, 2),
      );
    }
    for (const [file, args] of [
      ["status.txt", ["status", "--short"]],
      ["diff.txt", ["diff", "HEAD"]],
      ["commits.txt", ["log", "-10", "--oneline"]],
    ] as const) {
      await writeFile(
        path.join(evidence, file),
        await run("git", [...args], server.project, server.env),
      );
    }
  }
}

const [action, selection, extra] = process.argv.slice(2);
const shipped = await inventory();
if (action === "inventory" && selection === undefined) {
  console.log(JSON.stringify(shipped, null, 2));
} else {
  assert.ok(
    extra === undefined &&
      ((action === "doctor" &&
        (selection === undefined || selection === "disabled")) ||
        (action === "admission" &&
          (selection === undefined ||
            shipped.skills.includes(selection) ||
            selection === skillID)) ||
        (action === "session" &&
          selection !== undefined &&
          process.stdin.isTTY)),
    "Usage: verify-pstack.ts inventory | doctor [disabled] | admission [skill-id] | session <local-git-fixture> (TTY required)",
  );
  const evidenceRoot = path.join(REPO_ROOT, ".tmp/verify-pstack");
  await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
  const evidence = await mkdtemp(path.join(evidenceRoot, `${action}-`));
  console.log(`Evidence: ${evidence}`);
  const live = action === "session";
  const clone =
    live && selection !== undefined ? path.resolve(selection) : undefined;
  if (clone !== undefined) await access(path.join(clone, ".git"));
  const disabled = action === "doctor" && selection === "disabled";
  const server = await startServer({
    ...(clone === undefined
      ? {
          projectFiles: {
            [`.opencode/skills/${skillID}/SKILL.md`]: await readFile(
              path.join(skillRoot, "SKILL.md"),
              "utf8",
            ),
          },
        }
      : { clone, service: true, model: E2E_MODEL }),
    ...(disabled ? { config: { plugins: [PACKAGE_ROOT, "-pstack"] } } : {}),
  });
  try {
    await doctor(
      server,
      evidence,
      live ? "live" : disabled ? "disabled" : "active",
    );
    if (action === "admission") {
      const skills =
        selection === undefined ? [...shipped.skills, skillID] : [selection];
      for (const id of skills) await drive(server, evidence, id, "skill");
      for (const id of shipped.commands.filter(
        (id) => selection === undefined || id === selection,
      ))
        await drive(server, evidence, id, "command");
      const { id: sessionID } = await server.client.session.create(at(server));
      await server.client.session.prompt({
        sessionID,
        text: call("skill", { id: skillID }),
      });
      await server.client.experimental.session.wait({ sessionID });
      const calls = await toolCalls(server, sessionID, "skill");
      await writeFile(
        path.join(evidence, "explicit-load.json"),
        JSON.stringify(calls, null, 2),
      );
      assert.equal(calls[0]?.state.status, "completed");
    }
    if (live) await interactive(server, evidence);
  } finally {
    await server.stop();
  }
  await access(path.join(evidence, "doctor.json"));
}
