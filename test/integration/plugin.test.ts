import {
  after as afterAll,
  before as beforeAll,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  at,
  call,
  enablePersistentMode,
  eventually,
  PACKAGE_ROOT,
  promptAndReadToolCalls,
  promptAndWait,
  pstackStatus,
  settle,
  type Server,
  startServer,
  toolCalls,
  waitForPersistentModeEntries,
} from "./harness.ts";
import { textOf } from "./scripted-model.ts";

let server: Server;
const PROJECT_WHY =
  "---\nname: why\ndescription: The project's own why skill.\n---\nProject-owned.\n";
const PROJECT_MODE =
  "---\nname: Project mode\ndescription: The project's own mode.\n---\nProject-owned mode instructions.\n";

await describe("plugin", async () => {
  beforeAll(
    async () => {
      server = await startServer({
        projectFiles: {
          ".opencode/skills/why/SKILL.md": PROJECT_WHY,
          "overrides/.opencode/skills/poteto-mode/SKILL.md": PROJECT_MODE,
          "overrides/.opencode/agents/delegate.md": [
            "---",
            "name: poteto-agent",
            "description: Project override of the bundled delegate",
            "mode: subagent",
            "permissions:",
            '  - {action: skill, resource: "tdd", effect: deny}',
            "---",
            "Project-owned delegate instructions.",
          ].join("\n"),
          "restricted/.opencode/opencode.jsonc": JSON.stringify({
            policies: [
              { action: "skill.use", resource: "poteto-mode", effect: "deny" },
            ],
            permissions: [{ action: "skill", resource: "tdd", effect: "deny" }],
          }),
        },
        config: { compaction: { auto: false, keep: { tokens: 0 } } },
      });
      const warm = await server.client.session.create(at(server));
      await promptAndWait(server, warm.id, "REPLY ready");
    },
    { timeout: 120_000 },
  );

  afterAll(async () => {
    await server.stop();
  });

  async function vendoredSkills() {
    return (
      await readdir(path.join(PACKAGE_ROOT, "skills"), { withFileTypes: true })
    )
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  }

  const entries = (sessionID: string) =>
    server.client.experimental.session.instructions.entry.list({ sessionID });

  const entryText = (list: { key: string; value: unknown }[], key: string) => {
    const value = list.find((entry) => entry.key === key)?.value;
    if (typeof value !== "string")
      throw new Error(`Instruction entry ${key} is not text`);
    return value;
  };

  const messageOf = (value: unknown) => {
    if (value instanceof Error) return value.message;
    if (
      typeof value === "object" &&
      value !== null &&
      "message" in value &&
      typeof value.message === "string"
    )
      return value.message;
    return String(value);
  };

  const lastRequestText = () => {
    const request = server.model.requests.at(-1);
    return request
      ? request.messages.map((message) => textOf(message.content)).join("\n")
      : "";
  };

  await test(
    "loads as an active server plugin",
    { timeout: 60_000 },
    async () => {
      const plugin = await eventually(async () =>
        (await server.client.plugin.list(at(server))).data.find(
          (entry) => entry.id === "pstack",
        ),
      );
      expect(plugin.state).toEqual({ status: "active" });
    },
  );

  await test("registers every vendored skill under its real path, hidden where upstream disables model invocation", async () => {
    const skills = (await server.client.skill.list(at(server))).data;
    const byID = new Map(skills.map((skill) => [skill.id, skill]));
    const vendored = await vendoredSkills();
    expect(vendored).not.toHaveLength(0);
    expect(byID.get("create-skill")?.path).toBe(
      path.join(PACKAGE_ROOT, "skills", "create-skill", "SKILL.md"),
    );
    let hidden = 0;
    for (const id of vendored) {
      if (id === "why") continue;
      expect(byID.get(id)?.path).toBe(
        path.join(PACKAGE_ROOT, "skills", id, "SKILL.md"),
      );
      const source = await readFile(
        path.join(PACKAGE_ROOT, "skills", id, "SKILL.md"),
        "utf8",
      );
      const disabled = /^disable-model-invocation:\s*true\s*$/m.test(
        source.split("\n---")[0] ?? "",
      );
      if (disabled) hidden++;
      expect(byID.get(id)?.autoinvoke === false).toBe(disabled);
    }
    expect(hidden).toBeGreaterThan(50);
    expect(byID.get("poteto-mode")?.autoinvoke).toBe(false);
    expect(byID.get("setup-pstack")?.autoinvoke).not.toBe(false);
  });

  await test("the fixture is hermetic: only vendored, built-in and project skills are visible", async () => {
    // Built-in skills live at skill:// paths; any other file on disk would be the user's own, found by walking up.
    const foreign = (await server.client.skill.list(at(server))).data.filter(
      (skill) =>
        !skill.path.startsWith("skill://") &&
        !skill.path.startsWith(`${PACKAGE_ROOT}/skills/`) &&
        !skill.path.startsWith(`${server.project}/`),
    );
    expect(foreign.map((skill) => skill.path)).toEqual([]);
  });

  await test(
    "leaves a skill another source defines in place and reports the collision",
    { timeout: 60_000 },
    async () => {
      const skills = (await server.client.skill.list(at(server))).data;
      expect(skills.find((skill) => skill.id === "why")?.path).toBe(
        path.join(server.project, ".opencode", "skills", "why", "SKILL.md"),
      );
      const session = await server.client.session.create({
        ...at(server),
        title: "collisions",
      });
      const status = await pstackStatus(server, session.id);
      expect(status.collisions).toEqual({
        skills: ["why"],
        agents: [],
        commands: [],
      });
      const [detect] = await promptAndReadToolCalls(
        server,
        session.id,
        "pstack_models",
        { action: "detect" },
      );
      expect(detect?.state.status).toBe("completed");
      expect(detect?.state.content?.[0]?.text).toContain(
        "Skills whose active definition comes from another source: why",
      );
    },
  );

  await test("registers the upstream agents as subagent profiles that never ask the operator", async () => {
    const agents = (await server.client.agent.list(at(server))).data;
    for (const id of ["poteto-agent", "comment-sicko"]) {
      const agent = agents.find((entry) => entry.id === id);
      expect(agent?.mode).toBe("subagent");
      expect(agent?.permissions).toContainEqual({
        action: "question",
        resource: "*",
        effect: "deny",
      });
    }
    const poteto = agents.find((entry) => entry.id === "poteto-agent");
    if (poteto === undefined) throw new Error("poteto-agent is missing");
    expect(poteto.system).toContain(
      "You are operating as poteto-mode's full agent style.",
    );
    expect(poteto.system).toContain(
      "load the `poteto-mode` skill by its ID with the native `skill` tool",
    );
    expect(poteto.model).toBeUndefined();
  });

  await test("adds the commands/ directory's same-session commands, next to the native ones", async () => {
    const names = new Set(
      (await server.client.command.list(at(server))).data.map(
        (command) => command.name,
      ),
    );
    const listed = (await readdir(path.join(PACKAGE_ROOT, "commands"))).map(
      (file) => path.basename(file, ".md"),
    );
    expect(listed).not.toHaveLength(0);
    for (const name of listed) expect(names.has(name)).toBe(true);
    for (const name of ["poteto-mode", "setup-pstack", "deslop"])
      expect(names.has(name)).toBe(true);
    for (const name of [
      "principle-prove-it-works",
      "create-skill",
      "control-ui",
    ])
      expect(names.has(name)).toBe(false);
    expect(names.has("goal")).toBe(true);
  });

  await test("each role, seat and job level has a hidden native agent variant carrying its model", async () => {
    const agents = (await server.client.agent.list(at(server))).data;
    const variant = agents.find((entry) => entry.id === "general-bug-fix");
    expect(variant).toMatchObject({ mode: "subagent", hidden: true });
    for (const id of [
      "poteto-agent-bug-fix-xhigh",
      "general-arena-runners-1",
      "general-swarm-workers",
    ])
      expect(agents.some((entry) => entry.id === id)).toBe(true);
  });

  await test(
    "a skill command admits the arguments with that skill attached",
    { timeout: 60_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "skill command",
      });
      await server.client.session.command({
        sessionID: session.id,
        name: "how",
        text: "REPLY explained",
      });
      await server.client.experimental.session.wait({ sessionID: session.id });
      const text = lastRequestText();
      expect(text).toContain(
        'Explore the codebase to answer "how does X work?" questions.',
      );
      const messages = await server.client.session.context({
        sessionID: session.id,
      });
      expect(
        messages.some(
          (message) =>
            message.type === "user" && message.text === "REPLY explained",
        ),
      ).toBe(true);
    },
  );

  await test(
    "skill commands respect both skill permission and skill-use policy",
    { timeout: 60_000 },
    async () => {
      const directory = path.join(server.project, "restricted");
      const warm = await server.client.session.create(at(server, directory));
      await promptAndWait(server, warm.id, "REPLY ready");
      const session = await server.client.session.create(at(server, directory));
      const registry = await server.client.skill.list(at(server, directory));
      expect(registry.data.some((skill) => skill.id === "poteto-mode")).toBe(
        false,
      );
      expect(registry.data.some((skill) => skill.id === "tdd")).toBe(true);
      for (const [name, text] of [
        ["tdd", "REPLY blocked"],
        ["poteto-mode", "REPLY blocked"],
        ["poteto-mode", "--on"],
      ] as const) {
        await expect(
          server.client.session.command({ sessionID: session.id, name, text }),
        ).rejects.toMatchObject({
          command: name,
        });
      }
      expect(
        await server.client.session.context({ sessionID: session.id }),
      ).toEqual([]);
      expect(await entries(session.id)).toEqual([]);
      expect(await pstackStatus(server, session.id, directory)).toMatchObject({
        mode: null,
        run: null,
      });
    },
  );

  await test(
    "persistent mode attaches the location's registered override to native prompts",
    { timeout: 60_000 },
    async () => {
      const directory = path.join(server.project, "overrides");
      const session = await server.client.session.create(at(server, directory));
      await enablePersistentMode(server, session.id);
      await promptAndWait(server, session.id, "REPLY under the project mode");
      const messages = await server.client.session.context({
        sessionID: session.id,
      });
      const message = messages.find((entry) => entry.type === "user");
      const output = message?.skills?.find(
        (skill) => skill.id === "poteto-mode",
      )?.text;
      expect(output).toContain("Project-owned mode instructions.");
      expect(output).toContain(
        path.join(directory, ".opencode", "skills", "poteto-mode"),
      );
      expect(output).not.toContain("## Non-negotiables");
    },
  );

  await test(
    "role workers use the configured base agent and enforce its skill permissions",
    { timeout: 90_000 },
    async () => {
      const directory = path.join(server.project, "overrides");
      const session = await server.client.session.create(at(server, directory));
      await promptAndWait(
        server,
        session.id,
        call("pstack_spawn", {
          agent: "poteto-agent",
          description: "Verify configured agent rules",
          role: "bug-fix",
          readOnly: true,
          prompt: call("skill", { id: "tdd" }),
        }),
      );
      const [spawn] = await toolCalls(server, session.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      const workerID = String(spawn?.state.metadata?.["sessionID"]);
      await settle(server, [workerID, session.id]);
      const worker = await server.client.session.get({ sessionID: workerID });
      expect(worker.agent).toBe("poteto-agent");
      const { data } = await server.client.agent.get({
        ...at(server, directory),
        agentID: "poteto-agent",
      });
      expect(data.system).toBe("Project-owned delegate instructions.");
      expect(data.permissions).toContainEqual({
        action: "skill",
        resource: "tdd",
        effect: "deny",
      });
      expect(
        (await toolCalls(server, workerID, "skill"))[0]?.state.status,
      ).toBe("error");
    },
  );

  await test(
    "rewriting a mode command retains its attachments without stale mention offsets",
    { timeout: 60_000 },
    async () => {
      const session = await server.client.session.create(at(server));
      const text = "--on REPLY about @README.md and @how";
      const mention = (value: string) => ({
        start: text.indexOf(value),
        end: text.indexOf(value) + value.length,
        text: value,
      });
      await server.client.session.command({
        sessionID: session.id,
        name: "poteto-mode",
        text,
        files: [
          {
            uri: pathToFileURL(path.join(server.project, "README.md")).href,
            mention: mention("@README.md"),
          },
        ],
        skills: [{ id: "how", mention: mention("@how") }],
      });
      await server.client.experimental.session.wait({ sessionID: session.id });
      const message = (
        await server.client.session.context({ sessionID: session.id })
      ).find((entry) => entry.type === "user");
      expect(message?.text).toBe("REPLY about @README.md and @how");
      expect(message?.files).toHaveLength(1);
      expect(message?.skills?.map((skill) => skill.id)).toEqual([
        "how",
        "poteto-mode",
      ]);
      expect(
        [...(message?.files ?? []), ...(message?.skills ?? [])].every(
          (attachment) => attachment.mention === undefined,
        ),
      ).toBe(true);
    },
  );

  await test(
    "/poteto-mode --on and --off manage only that session's instruction entries",
    { timeout: 90_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "mode",
      });
      const other = await server.client.session.create({
        ...at(server),
        title: "other",
      });

      await enablePersistentMode(server, session.id);
      const on = await waitForPersistentModeEntries(server, session.id);
      const mode = entryText(on, "pstack-mode");
      expect(mode).toContain("load the `poteto-mode` skill by ID");
      expect(mode).not.toContain("## Non-negotiables");
      expect(entryText(on, "pstack-models")).toContain(
        "No pstack role file exists",
      );
      expect(await entries(other.id)).toEqual([]);
      expect((await pstackStatus(server, session.id)).mode?.mode).toBe(
        "persistent",
      );

      await promptAndWait(server, session.id, "REPLY under the mode");
      expect(lastRequestText()).toContain("## Non-negotiables");
      await promptAndWait(server, other.id, "REPLY unrelated");
      expect(lastRequestText()).not.toContain("## Non-negotiables");
      expect(lastRequestText()).not.toContain('<context key="pstack-mode">');

      await server.client.session.command({
        sessionID: session.id,
        name: "poteto-mode",
        text: "--off",
      });
      await eventually(async () =>
        (await entries(session.id)).length === 0 ? true : undefined,
      );
      expect((await pstackStatus(server, session.id)).mode).toBeNull();
      // OpenCode keeps the cached prefix and tells the model at its next step that both entries no longer apply.
      await promptAndWait(server, session.id, "REPLY after off");
      const after = lastRequestText();
      expect(after).toContain(
        'The context under "pstack-mode" no longer applies. Disregard it.',
      );
      expect(after).toContain(
        'The context under "pstack-models" no longer applies. Disregard it.',
      );
    },
  );

  await test(
    "/poteto-mode <task> runs one task under the mode and ends with its run",
    { timeout: 90_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "one-shot",
      });
      await server.client.session.command({
        sessionID: session.id,
        name: "poteto-mode",
        text: "REPLY on it",
      });
      await server.client.experimental.session.wait({ sessionID: session.id });
      expect(lastRequestText()).toContain("## Non-negotiables");
      const started = await pstackStatus(server, session.id);
      expect(started.mode?.mode).toBe("one-shot");
      expect(started.run?.status).toBe("active");
      expect((await entries(session.id)).map((entry) => entry.key)).toEqual([
        "pstack-models",
      ]);

      await promptAndWait(server, session.id, "REPLY follow-up");
      expect(lastRequestText()).toContain("## Non-negotiables");

      await promptAndWait(
        server,
        session.id,
        call("pstack_run", {
          action: "complete",
          reason: "predicate met: test evidence",
        }),
      );
      const ended = await pstackStatus(server, session.id);
      expect(ended.run?.status).toBe("complete");
      expect(ended.mode?.mode).toBeNull();
      expect(await entries(session.id)).toEqual([]);
    },
  );

  await test(
    "after compaction drops the skill message, a one-shot run still points the model at its skill",
    { timeout: 90_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "compaction",
      });
      await server.client.session.command({
        sessionID: session.id,
        name: "poteto-mode",
        text: "REPLY before compaction",
      });
      await server.client.experimental.session.wait({ sessionID: session.id });
      const status = await pstackStatus(server, session.id);
      if (status.run === null) throw new Error("the one-shot run is missing");
      const run = status.run;
      await server.client.session.compact({ sessionID: session.id });
      const compaction = await eventually(async () => {
        const found = (
          await server.client.session.context({ sessionID: session.id })
        ).find((message) => message.type === "compaction");
        return found && "status" in found && found.status !== "running"
          ? found
          : undefined;
      });
      expect("status" in compaction ? compaction.status : undefined).toBe(
        "completed",
      );
      await promptAndWait(server, session.id, "REPLY after compaction");
      const text = lastRequestText();
      expect(text).not.toContain("## Non-negotiables");
      expect(text).toContain(
        `Poteto mode run ${run.id} is still in progress in this session, so its instructions still apply.`,
      );
      expect(text).toContain(
        "Load the `poteto-mode` skill by its ID with the skill tool",
      );

      await promptAndWait(
        server,
        session.id,
        call("pstack_run", { action: "complete", reason: "done: test" }),
      );
      await promptAndWait(server, session.id, "REPLY after the run");
      expect(lastRequestText()).not.toContain(
        `Poteto mode run ${run.id} is still in progress`,
      );
    },
  );

  await test("a bare /poteto-mode is refused with its usage", async () => {
    const session = await server.client.session.create({
      ...at(server),
      title: "usage",
    });
    const error = await server.client.session
      .command({ sessionID: session.id, name: "poteto-mode", text: "  " })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(messageOf(error)).toContain("Usage: /poteto-mode <task>");
    expect(await pstackStatus(server, session.id)).toMatchObject({
      mode: null,
      run: null,
    });
  });

  await test(
    "a fork keeps persistent mode but not the source's run",
    { timeout: 90_000 },
    async () => {
      const source = await server.client.session.create({
        ...at(server),
        title: "fork source",
      });
      await server.client.session.command({
        sessionID: source.id,
        name: "poteto-mode",
        text: "--on REPLY working",
      });
      await server.client.experimental.session.wait({ sessionID: source.id });
      const sourceStatus = await pstackStatus(server, source.id);
      expect(sourceStatus.mode?.mode).toBe("persistent");
      const sourceRun = sourceStatus.run;
      if (sourceRun === null) throw new Error("the source run is missing");
      expect(sourceRun.status).toBe("active");

      const fork = await server.client.session.fork({ sessionID: source.id });
      const keys = await eventually(async () => {
        const list = await entries(fork.id);
        return list.some((entry) => entry.key === "pstack-mode")
          ? list.map((entry) => entry.key).toSorted()
          : undefined;
      });
      expect(keys).toEqual(["pstack-mode", "pstack-models"]);
      const forked = await pstackStatus(server, fork.id);
      expect(forked.mode?.mode).toBe("persistent");
      expect(forked.mode?.runID).toBeUndefined();
      expect(forked.run).toBeNull();
      expect((await pstackStatus(server, source.id)).run?.id).toBe(
        sourceRun.id,
      );
    },
  );

  await test(
    "a fork of a one-shot session carries neither the mode nor the run",
    { timeout: 90_000 },
    async () => {
      const source = await server.client.session.create({
        ...at(server),
        title: "one-shot fork source",
      });
      await server.client.session.command({
        sessionID: source.id,
        name: "poteto-mode",
        text: "REPLY working",
      });
      await server.client.experimental.session.wait({ sessionID: source.id });
      const fork = await server.client.session.fork({ sessionID: source.id });
      await eventually(async () =>
        (await entries(fork.id)).length === 0 ? true : undefined,
      );
      expect(await pstackStatus(server, fork.id)).toMatchObject({
        mode: null,
        run: null,
      });
    },
  );

  await test("the plugin logged no setup failure", () => {
    expect(server.logs()).not.toMatch(
      /pstack: (reconciliation|event subscription|event handling) failed/,
    );
    expect(server.logs()).not.toMatch(/level=ERROR[^\n]*pstack/);
  });
});
