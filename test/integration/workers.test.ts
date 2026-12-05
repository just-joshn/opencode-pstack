import {
  after as afterAll,
  before as beforeAll,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderRoleFile } from "../../plugins/pstack/src/model-roles/models.ts";
import {
  at,
  call,
  eventually,
  PACKAGE_ROOT,
  ranOn,
  promptAndWait,
  pstackStatus,
  resultText,
  run,
  type Server,
  settle,
  startServer,
  texts,
  toolCalls,
} from "./harness.ts";
import { currentTurn, scriptedProvider } from "./scripted-model.ts";

const ROLES: Record<string, string[]> = {
  "feature, refactoring": ["scripted/tiered#xhigh"],
  "bug-fix": ["scripted/tiered#high"],
  "perf-issue": ["scripted/tiered#high"],
  hillclimb: ["scripted/tiered#high"],
  "judgment and prose": ["scripted/tiered#medium"],
  "arena runners": ["scripted/tiered#xhigh", "inherit-parent"],
  "arena cross-judge pool": ["scripted/tiered#high", "auto"],
  "swarm workers": ["scripted/tiered#medium"],
  "interrogate reviewers": ["scripted/tiered#high", "inherit-parent"],
};

let host: Server;
let server: Server;

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null)
    throw new Error("expected a value");
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

await describe("workers", async () => {
  beforeAll(
    async () => {
      host = await startServer({
        plugin: { package: PACKAGE_ROOT, options: { subagent_depth: 2 } },
      });
      const sharedRepo = path.join(host.root, "shared.git");
      await run(
        "git",
        ["init", "--quiet", "--bare", "--initial-branch=main", sharedRepo],
        host.project,
        host.env,
      );
      await run(
        "git",
        ["remote", "add", "host-source", sharedRepo],
        host.project,
        host.env,
      );
      await run(
        "git",
        ["push", "--quiet", "-u", "host-source", "main"],
        host.project,
        host.env,
      );
      server = await startServer({
        clone: sharedRepo,
        plugin: {
          package: PACKAGE_ROOT,
          options: {
            subagent_depth: 1,
            hosts: [
              {
                name: "box",
                url: host.baseUrl,
                directory: host.project,
                headers: {
                  authorization: `Basic ${btoa(`opencode:${host.password}`)}`,
                },
              },
            ],
          },
        },
        env: (root) => ({ TMPDIR: root }),
        homeFiles: {
          ".config/opencode/pstack/models.json": renderRoleFile("large", ROLES),
        },
      });
      await git(server.project, "remote", "rename", "origin", "publish");
      await git(
        server.project,
        "remote",
        "add",
        "other",
        path.join(server.root, "other.git"),
      );
      const config: unknown = JSON.parse(
        await readFile(server.configFile, "utf8"),
      );
      if (!isRecord(config)) throw new Error("The config is not an object.");
      const providers = isRecord(config["providers"])
        ? config["providers"]
        : {};
      const scripted = isRecord(providers["scripted"])
        ? providers["scripted"]
        : {};
      const models = isRecord(scripted["models"]) ? scripted["models"] : {};
      models["claude-fable-5-2"] = models["tiered"];
      models["claude-opus-5-5"] = models["tiered"];
      models["gemini-4-neon"] = models["tiered"];
      await writeFile(
        server.configFile,
        JSON.stringify({
          ...config,
          providers: { ...providers, scripted: { ...scripted, models } },
        }),
      );
    },
    { timeout: 180_000 },
  );

  afterAll(async () => {
    await server.stop();
    await host.stop();
  });

  const newSession = (title: string) =>
    server.client.session.create({ ...at(server), title });

  await test("a fresh worker starts a new run in the session that completed the previous one", async () => {
    const owner = await newSession("fresh run after completion");
    await promptAndWait(
      server,
      owner.id,
      call("pstack_run", { action: "start", goal: "old task" }),
    );
    const old = required((await pstackStatus(server, owner.id)).run);
    await promptAndWait(
      server,
      owner.id,
      call("pstack_run", { action: "complete", reason: "old task done" }),
    );
    await promptAndWait(
      server,
      owner.id,
      call("pstack_spawn", {
        agent: "general",
        readOnly: true,
        description: "new worker",
        prompt: "REPLY new worker finished",
      }),
    );
    const spawn = required(
      (await toolCalls(server, owner.id, "pstack_spawn"))[0],
    );
    expect(spawn.state.status).toBe("completed");
    const current = await pstackStatus(server, owner.id);
    expect(current.run?.id).not.toBe(old.id);
    expect(current.run?.status).toBe("active");
    expect(current.workers).toMatchObject([{ description: "new worker" }]);
  });

  const exists = (file: string) =>
    access(file).then(
      () => true,
      () => false,
    );
  const git = (cwd: string, ...args: string[]) =>
    run("git", args, cwd, server.env);

  async function reports(
    target: Server,
    sessionID: string,
    token: string,
    tag: string,
  ) {
    return (await texts(target, sessionID)).filter(
      (message) =>
        message.type !== "assistant" &&
        message.text.includes(tag) &&
        message.text.includes(token),
    );
  }

  await test(
    "a role spawn runs the native subagent on the role's model and reports back exactly once",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("role worker");
      const token = "alpha-report-7f3";
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "role worker",
          role: "bug-fix",
          readOnly: true,
          prompt: `REPLY ${token}`,
        }),
      );
      const spawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn"))[0],
      );
      expect(spawn.state.status).toBe("completed");
      const worker = String(spawn.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, worker]);

      expect(spawn.state.metadata?.["model"]).toBe("scripted/tiered#high");
      expect(resultText(spawn)).toContain(
        "Model: scripted/tiered#high (from role file: scripted/tiered#high)",
      );
      const child = await server.client.session.get({ sessionID: worker });
      expect(child.parentID).toBe(owner.id);
      expect(child.agent).toBe("general-bug-fix");
      expect(child.model).toBeUndefined();
      expect(await ranOn(server, worker)).toBe("scripted/tiered#high");
      const first = (
        await server.client.session.context({ sessionID: worker })
      ).find((message) => message.type === "user");
      expect(first && "text" in first ? first.text : "").toContain(token);
      expect(
        (first && "text" in first ? first.text : "").startsWith(
          `Read ${path.join(PACKAGE_ROOT, "skills", "poteto-mode", "worker.md")} before anything else.\n`,
        ),
      ).toBe(true);

      expect(
        await reports(server, owner.id, token, "<background-result"),
      ).toHaveLength(1);
      const status = await pstackStatus(server, owner.id);
      expect(status.workers.find((entry) => entry.id === worker)).toMatchObject(
        {
          state: "idle",
          placement: "here",
          linked: true,
          model: "scripted/tiered#high",
        },
      );
    },
  );

  await test(
    "a follow-up migrates a legacy seat agent without changing its session or model",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("legacy worker");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "poteto-agent",
          description: "role worker",
          role: "bug-fix",
          readOnly: true,
          prompt: "REPLY original",
        }),
      );
      const [spawn] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      const worker = String(spawn?.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, worker]);
      await server.client.session.switchAgent({
        sessionID: worker,
        agent: "pstack-poteto-agent-bug-fix-1",
      });
      await server.client.session.switchModel({
        sessionID: worker,
        model: { providerID: "scripted", id: "tiered", variant: "high" },
      });

      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "poteto-agent",
          sessionID: worker,
          description: "follow up",
          prompt: "REPLY resumed",
        }),
      );
      await settle(server, [owner.id, worker]);
      const result = (await toolCalls(server, owner.id, "pstack_spawn")).at(-1);
      expect(result?.state.metadata).toMatchObject({
        sessionID: worker,
        model: "scripted/tiered#high",
      });
      const session = await server.client.session.get({ sessionID: worker });
      expect(session.agent).toBe("poteto-agent");
      expect(await ranOn(server, worker)).toBe("scripted/tiered#high");
      expect(
        await reports(server, owner.id, "resumed", "<background-result"),
      ).toHaveLength(1);
    },
  );

  await test(
    "a worktree spawn places the linked child before its first prompt, closed to the parent checkout",
    { timeout: 120_000 },
    async () => {
      const owner = await newSession("placed");
      const token = "placed-report-91c";
      const brief = [
        call("shell", {
          command: "pwd && git rev-parse HEAD && git symbolic-ref --short HEAD",
        }),
        call("write", {
          path: path.join(server.project, "escape.txt"),
          content: "no",
        }),
        call("write", { path: "own.txt", content: "yes" }),
        `REPLY ${token}`,
      ].join("\n");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "placed worker",
          role: "bug-fix",
          name: "placed-check",
          prompt: brief,
        }),
      );
      const spawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn"))[0],
      );
      expect(spawn.state.status).toBe("completed");
      const worker = String(spawn.state.metadata?.["sessionID"]);
      const directory = String(spawn.state.metadata?.["directory"]);
      const sha = String(spawn.state.metadata?.["sha"]);
      await settle(server, [owner.id, worker]);

      expect(directory).not.toBe(server.project);
      expect(sha).toBe(await git(server.project, "rev-parse", "HEAD"));
      const child = await server.client.session.get({ sessionID: worker });
      expect(child.parentID).toBe(owner.id);
      expect(child.agent).toBe("general-bug-fix");
      expect(await realpath(child.location.directory)).toBe(directory);

      const [shell, escape, own] = await toolCalls(server, worker);
      expect(shell?.name).toBe("shell");
      const shellText = resultText(required(shell));
      expect(shellText).toContain(sha);
      expect(shellText).toContain(path.basename(directory));
      const branch = required(shellText.trim().split("\n").at(-1)).trim();
      expect(branch).toBe(await git(directory, "branch", "--show-current"));
      expect(branch).toMatch(/^pstack\//);
      expect(branch).not.toBe(
        await git(server.project, "branch", "--show-current"),
      );
      expect(escape?.state.status).toBe("error");
      expect(resultText(required(escape))).toContain(
        "can edit only its own checkout",
      );
      expect(await exists(path.join(server.project, "escape.txt"))).toBe(false);
      expect(own?.state.status).toBe("completed");
      expect(await exists(path.join(directory, "own.txt"))).toBe(true);
      expect(await git(server.project, "status", "--porcelain")).toBe("");

      expect(
        await reports(server, owner.id, token, "<background-result"),
      ).toHaveLength(1);
      expect(
        (await texts(server, owner.id)).filter(
          (message) =>
            message.type !== "assistant" &&
            message.text.includes("<background-result"),
        ),
      ).toHaveLength(1);
      const status = await pstackStatus(server, owner.id);
      expect(status.workers.find((entry) => entry.id === worker)).toMatchObject(
        {
          state: "idle",
          placement: "worktree",
          linked: true,
          directory,
          sha,
          branch,
        },
      );

      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_history", { action: "context", sessionID: worker }),
          call("pstack_history", { action: "worktrees" }),
        ].join("\n"),
      );
      const [transcript, inventory] = await toolCalls(
        server,
        owner.id,
        "pstack_history",
      );
      expect(resultText(required(transcript))).toContain(token);
      expect(resultText(required(inventory))).toContain(directory);
      const inventoryFile = path.join(server.root, "worktrees.json");
      await writeFile(inventoryFile, resultText(required(inventory)));
      const script = path.join(
        PACKAGE_ROOT,
        "skills",
        "poteto-mode",
        "scripts",
        "worktree-audit.sh",
      );
      const audit = await run(
        "bash",
        [script, "-b", "main", "--sessions-json", inventoryFile],
        server.project,
        server.env,
      );
      const row = audit
        .split("\n")
        .find((line) => line.endsWith(`\t${directory}`));
      expect(row).toContain("\tscratch:1\t");
      expect(row).toContain("\tverify-recent-chat\t");
      await promptAndWait(
        server,
        worker,
        call("shell", { command: "pwd", workdir: server.project }),
      );
      const wrongDirectory = required(
        (await toolCalls(server, worker, "shell")).at(-1),
      );
      expect(wrongDirectory.state.status).toBe("error");
      expect(resultText(wrongDirectory)).toContain(
        "must start its shell in its own checkout",
      );
    },
  );

  await test(
    "a placed worker uses the destination agent's model and permissions on its first turn",
    { timeout: 90_000 },
    async () => {
      const directory = path.join(server.root, "destination-agent");
      await git(
        server.project,
        "worktree",
        "add",
        "-q",
        "-b",
        "destination-agent",
        directory,
      );
      const agents = path.join(directory, ".opencode", "agents");
      await mkdir(agents, { recursive: true });
      const model = {
        providerID: "scripted",
        id: "destination",
        variant: "xhigh",
      };
      const tiered = scriptedProvider(server.model.baseURL).scripted.models
        .tiered;
      await writeFile(
        path.join(directory, ".opencode", "opencode.jsonc"),
        JSON.stringify({
          providers: { scripted: { models: { [model.id]: tiered } } },
        }),
      );
      await writeFile(
        path.join(agents, "general.md"),
        [
          "---",
          "mode: subagent",
          "model: scripted/destination#xhigh",
          "permissions:",
          '  - {action: skill, resource: "tdd", effect: deny}',
          "---",
          "The destination's own instructions.",
        ].join("\n"),
      );

      const owner = await newSession("destination agent");
      await server.client.session.switchModel({
        sessionID: owner.id,
        model: { providerID: "scripted", id: "tiered", variant: "medium" },
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "verify destination agent",
          directory,
          readOnly: true,
          prompt: call("skill", { id: "tdd" }),
        }),
      );
      const [spawn] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      const worker = String(spawn?.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, worker]);
      const session = await server.client.session.get({ sessionID: worker });
      expect(session.agent).toBe("general");
      expect(await ranOn(server, worker)).toBe("scripted/destination#xhigh");
      expect((await toolCalls(server, worker, "skill"))[0]?.state.status).toBe(
        "error",
      );
    },
  );

  await test(
    "a directory spawn checks the prepared checkout and its ref before anything starts",
    { timeout: 120_000 },
    async () => {
      const prepared = path.join(
        path.dirname(server.project),
        "prepared checkout",
      );
      await git(
        server.project,
        "worktree",
        "add",
        "-q",
        "-b",
        "prepared",
        prepared,
      );
      const unrelated = path.join(path.dirname(server.project), "unrelated");
      await mkdir(unrelated, { recursive: true });
      await git(unrelated, "init", "-q");
      await git(unrelated, "commit", "-q", "--allow-empty", "-m", "other");

      const owner = await newSession("directory");
      const model = { providerID: "scripted", id: "tiered", variant: "medium" };
      await server.client.session.switchModel({ sessionID: owner.id, model });
      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_spawn", {
            agent: "general",
            description: "prepared",
            directory: prepared,
            ref: "main",
            prompt: "REPLY prepared-report",
          }),
          call("pstack_spawn", {
            agent: "general",
            description: "bad ref",
            directory: prepared,
            ref: "no-such-ref",
            prompt: "REPLY never",
          }),
          call("pstack_spawn", {
            agent: "general",
            description: "unrelated",
            directory: unrelated,
            prompt: "REPLY never",
          }),
          call("pstack_spawn", {
            agent: "general",
            description: "two places",
            directory: prepared,
            worktree: true,
            prompt: "REPLY never",
          }),
        ].join("\n"),
      );
      const [ok, badRef, foreign, both] = await toolCalls(
        server,
        owner.id,
        "pstack_spawn",
      );
      expect(ok?.state.status).toBe("completed");
      expect(ok?.state.metadata?.["directory"]).toBe(await realpath(prepared));
      expect(ok?.state.metadata?.["sha"]).toBe(
        await git(server.project, "rev-parse", "main"),
      );
      expect(badRef?.state.status).toBe("error");
      expect(resultText(required(badRef))).toContain(
        "no-such-ref does not resolve to a commit",
      );
      expect(foreign?.state.status).toBe("error");
      expect(resultText(required(foreign))).toContain(
        "is not a checkout of this repository",
      );
      expect(both?.state.status).toBe("error");
      expect(resultText(required(both))).toContain("Choose one placement");
      await settle(server, [
        owner.id,
        String(required(ok).state.metadata?.["sessionID"]),
      ]);
      expect(
        await ranOn(server, String(required(ok).state.metadata?.["sessionID"])),
      ).toBe("scripted/tiered#medium");
      const status = await pstackStatus(server, owner.id);
      expect(status.workers.map((entry) => entry.placement)).toEqual([
        "directory",
      ]);

      const foreignSession = await server.client.session.create({
        ...at(server, unrelated),
        title: "other repository",
      });
      await promptAndWait(
        server,
        foreignSession.id,
        "REPLY unrelated-private-transcript",
      );
      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_history", { action: "list", directory: unrelated }),
          call("pstack_history", {
            action: "context",
            sessionID: foreignSession.id,
          }),
        ].join("\n"),
      );
      const reads = await toolCalls(server, owner.id, "pstack_history");
      expect(reads.map((entry) => entry.state.status)).toEqual([
        "error",
        "error",
      ]);
      expect(resultText(required(reads[1]))).not.toContain(
        "unrelated-private-transcript",
      );
    },
  );

  await test(
    "a failed worker round is recorded as failed",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("failing worker");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "failing worker",
          prompt: "SCRIPTED-ERROR",
        }),
      );
      const spawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn"))[0],
      );
      const worker = String(spawn.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, worker]);
      const status = await pstackStatus(server, owner.id);
      expect(status.workers.find((entry) => entry.id === worker)?.state).toBe(
        "failed",
      );
    },
  );

  await test(
    "the worker records a provider's model error code and refuses to inherit that model on retry",
    { timeout: 60_000 },
    async () => {
      const owner = await newSession("model rejection");
      await server.client.session.switchModel({
        sessionID: owner.id,
        model: { providerID: "scripted", id: "test" },
      });
      server.model.script = (request) =>
        request.tools !== undefined &&
        request.tools.length > 0 &&
        currentTurn(request.messages).text.startsWith("Read ") &&
        currentTurn(request.messages).text.includes(
          "pstack-model-error-fixture",
        )
          ? {
              status: 400,
              code: "model_not_found",
              message: "opaque rejection",
            }
          : undefined;
      try {
        await promptAndWait(
          server,
          owner.id,
          call("pstack_spawn", {
            agent: "general",
            readOnly: true,
            model: "scripted/test",
            description: "first attempt",
            prompt: "pstack-model-error-fixture",
          }),
        );
        await eventually(async () => {
          const { run } = await pstackStatus(server, owner.id);
          return Array.isArray(run?.["rejectedModels"]) &&
            run["rejectedModels"].includes("scripted/test#default")
            ? true
            : undefined;
        });
        await promptAndWait(
          server,
          owner.id,
          call("pstack_spawn", {
            agent: "general",
            readOnly: true,
            description: "inherited retry",
            prompt: "REPLY retried",
          }),
        );
        const retry = required(
          (await toolCalls(server, owner.id, "pstack_spawn")).at(-1),
        );
        expect(retry.state.status).toBe("error");
        expect(resultText(retry)).toContain("already rejected");

        const workerID = required(
          (await pstackStatus(server, owner.id)).workers[0],
        ).id;
        const followUp = call("pstack_spawn", {
          agent: "general",
          sessionID: workerID,
          description: "follow-up",
          prompt: "REPLY follow-up completed",
        });
        await promptAndWait(server, owner.id, followUp);
        expect(
          (await toolCalls(server, owner.id, "pstack_spawn")).at(-1)?.state
            .status,
        ).toBe("error");
        await server.client.session.switchModel({
          sessionID: workerID,
          model: { providerID: "scripted", id: "tiered", variant: "medium" },
        });
        await promptAndWait(server, owner.id, followUp);
        expect(
          (await toolCalls(server, owner.id, "pstack_spawn")).at(-1)?.state
            .status,
        ).toBe("completed");
        expect((await pstackStatus(server, owner.id)).workers[0]?.model).toBe(
          "scripted/tiered#medium",
        );
      } finally {
        server.model.script = undefined;
      }
    },
  );

  await test(
    "Arena can give a candidate a separate temporary output directory outside Git",
    { timeout: 90_000 },
    async () => {
      const location = path.join(server.root, "brief");
      const output = path.join(server.root, "proposal");
      await Promise.all([mkdir(location), mkdir(output)]);
      const owner = await server.client.session.create({
        ...at(server, location),
        title: "write a proposal",
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "write one proposal",
          role: "arena runners",
          seat: 1,
          directory: output,
          prompt: `${call("write", { path: "proposal.md", content: "One concise design." })}\nREPLY proposal-ready`,
        }),
      );
      const [spawn] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      expect(spawn?.state.metadata).toMatchObject({
        independent: true,
        directory: output,
      });
      const child = String(spawn?.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, child]);
      expect(await readFile(path.join(output, "proposal.md"), "utf8")).toBe(
        "One concise design.",
      );
      expect(await exists(path.join(location, "proposal.md"))).toBe(false);
    },
  );

  await test(
    "a cancelled worker is recorded as interrupted, and a deleted one as removed",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("cancel");
      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_spawn", {
            agent: "general",
            description: "long worker",
            prompt: `${call("shell", { command: "sleep 30" })}\nREPLY never`,
          }),
          call("pstack_spawn", {
            agent: "general",
            description: "doomed worker",
            prompt: "REPLY doomed",
          }),
        ].join("\n"),
      );
      const [long, doomed] = await toolCalls(server, owner.id, "pstack_spawn");
      const longID = String(required(long).state.metadata?.["sessionID"]);
      const doomedID = String(required(doomed).state.metadata?.["sessionID"]);
      await eventually(async () =>
        (await toolCalls(server, longID, "shell")).some(
          (part) => part.state.status === "running",
        )
          ? true
          : undefined,
      );
      await server.client.session.interrupt({ sessionID: longID });
      await settle(server, [owner.id, longID, doomedID]);
      await server.client.session.remove({ sessionID: doomedID });
      const status = await eventually(async () => {
        const current = await pstackStatus(server, owner.id);
        return current.workers.find((entry) => entry.id === doomedID)?.state ===
          "removed"
          ? current
          : undefined;
      });
      expect(status.workers.find((entry) => entry.id === longID)?.state).toBe(
        "interrupted",
      );
    },
  );

  await test(
    "a remote host worker uses the same repository under different remote names and relays reports once",
    { timeout: 120_000 },
    async () => {
      const owner = await newSession("remote");
      const token = "remote-report-c4e";
      const sha = await git(server.project, "rev-parse", "publish/main");
      const remoteSpawn = {
        agent: "general",
        description: "remote worker",
        role: "bug-fix",
        host: "auto",
        ref: "main",
        sha,
        prompt: `REPLY ${token}`,
      };
      await promptAndWait(server, owner.id, call("pstack_spawn", remoteSpawn));
      const spawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn"))[0],
      );
      expect(spawn.state.status).toBe("completed");
      const worker = String(spawn.state.metadata?.["sessionID"]);
      expect(spawn.state.metadata?.["host"]).toBe("box");

      const remote = await host.client.session.get({ sessionID: worker });
      const directory = await realpath(remote.location.directory);
      expect(directory).not.toBe(host.project);
      expect(await git(directory, "rev-parse", "HEAD")).toBe(sha);
      expect(await git(host.project, "branch", "--show-current")).toBe("main");
      const branch = await git(directory, "branch", "--show-current");
      expect(branch).toMatch(/^pstack\//);
      expect(
        (await pstackStatus(server, owner.id)).workers.find(
          (entry) => entry.id === worker,
        ),
      ).toMatchObject({
        ref: "refs/heads/main",
        sha,
        directory,
        branch,
      });
      expect(remote.model).toMatchObject({
        providerID: "scripted",
        id: "tiered",
        variant: "high",
      });
      await expect(
        server.client.session.get({ sessionID: worker }),
      ).rejects.toBeDefined();

      await eventually(async () =>
        (await reports(server, owner.id, token, "<pstack-worker-result"))
          .length > 0
          ? true
          : undefined,
      );
      await settle(server, [owner.id]);
      await settle(host, [worker]);
      const relayed = await reports(
        server,
        owner.id,
        token,
        "<pstack-worker-result",
      );
      expect(relayed).toHaveLength(1);
      expect(required(relayed[0]).text).toContain(
        `<pstack-worker-result session="${worker}" host="box" state="idle">`,
      );

      const second = "remote-second-d1";
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "remote worker",
          sessionID: worker,
          prompt: `REPLY ${second}`,
        }),
      );
      await eventually(async () =>
        (await reports(server, owner.id, second, "<pstack-worker-result"))
          .length > 0
          ? true
          : undefined,
      );
      await settle(server, [owner.id]);
      expect(
        await reports(server, owner.id, second, "<pstack-worker-result"),
      ).toHaveLength(1);
      expect(
        await reports(server, owner.id, token, "<pstack-worker-result"),
      ).toHaveLength(1);

      const runID = required((await pstackStatus(server, owner.id)).run).id;
      const receipt = "refs/heads/main already published at verified SHA";
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "remote progress",
          sessionID: worker,
          prompt: `${call("pstack_run", { action: "update", run: runID, checkpoint: sha, receipt })}\nREPLY remote-progress`,
        }),
      );
      await eventually(async () =>
        (
          await reports(
            server,
            owner.id,
            "remote-progress",
            "<pstack-worker-result",
          )
        ).length > 0
          ? true
          : undefined,
      );
      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_run", { action: "status" }),
          call("pstack_history", { action: "context", sessionID: worker }),
        ].join("\n"),
      );
      expect(
        (await pstackStatus(server, owner.id)).workers.find(
          (entry) => entry.id === worker,
        ),
      ).toMatchObject({
        checkpoint: sha,
        receipts: [receipt],
      });
      expect(
        resultText(
          required((await toolCalls(server, owner.id, "pstack_history"))[0]),
        ),
      ).toContain("remote-progress");
      const stranger = await newSession("stranger");
      await promptAndWait(
        server,
        stranger.id,
        call("pstack_spawn", {
          agent: "general",
          description: "hijack",
          sessionID: worker,
          run: runID,
          prompt: "REPLY hijacked",
        }),
      );
      const hijack = required(
        (await toolCalls(server, stranger.id, "pstack_spawn"))[0],
      );
      expect(hijack.state.status).toBe("error");
      expect(resultText(hijack)).toContain(
        `Session ${worker} is not a worker of the current session.`,
      );

      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "nowhere",
          host: "nope",
          prompt: "REPLY never",
        }),
      );
      const unknown = required(
        (await toolCalls(server, owner.id, "pstack_spawn")).at(-1),
      );
      expect(resultText(unknown)).toContain(
        "No host named nope. Configured: box.",
      );

      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", { ...remoteSpawn, sha: "a".repeat(40) }),
      );
      const stale = required(
        (await toolCalls(server, owner.id, "pstack_spawn")).at(-1),
      );
      expect(resultText(stale)).toContain(
        `refs/heads/main is at ${sha}, expected ${"a".repeat(40)}`,
      );
      await git(server.project, "config", "remote.pushDefault", "other");
      try {
        await promptAndWait(
          server,
          owner.id,
          call("pstack_spawn", remoteSpawn),
        );
        const mismatch = required(
          (await toolCalls(server, owner.id, "pstack_spawn")).at(-1),
        );
        expect(mismatch.state.status).toBe("error");
        expect(resultText(mismatch)).toContain(
          "no fetch remote matching the caller's push repository",
        );
      } finally {
        await git(server.project, "config", "--unset", "remote.pushDefault");
      }
      expect((await pstackStatus(server, owner.id)).workers).toHaveLength(1);
    },
  );

  await test(
    "a remote owner's nested worker stays in the root run and cannot write after its hold",
    { timeout: 120_000 },
    async () => {
      const owner = await newSession("remote nesting");
      const sha = await git(server.project, "rev-parse", "publish/main");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "start", goal: "test remote stop" }),
      );
      const runID = required((await pstackStatus(server, owner.id)).run).id;
      const nested = call("pstack_spawn", {
        agent: "general",
        description: "nested test worker",
        run: runID,
        prompt: "REPLY leaf-ready",
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "poteto-agent",
          description: "remote checkout owner",
          role: "bug-fix",
          host: "box",
          ref: "main",
          sha,
          prompt: `${nested}\nREPLY remote-nesting-done`,
        }),
      );
      const [spawn] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      const worker = String(spawn?.state.metadata?.["sessionID"]);
      await eventually(async () =>
        (
          await reports(
            server,
            owner.id,
            "remote-nesting-done",
            "<pstack-worker-result",
          )
        ).length > 0
          ? true
          : undefined,
      );
      const [leaf] = await toolCalls(host, worker, "pstack_spawn");
      expect(leaf?.state.status).toBe("completed");
      const child = String(leaf?.state.metadata?.["sessionID"]);
      const checkout = String(leaf?.state.metadata?.["directory"]);
      await settle(host, [worker, child]);
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "status" }),
      );
      expect(
        resultText(
          required((await toolCalls(server, owner.id, "pstack_run")).at(-1)),
        ),
      ).toContain(`${child} general "nested test worker"`);

      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "hold", reason: "operator hold" }),
      );
      expect(
        resultText(
          required((await toolCalls(server, owner.id, "pstack_run")).at(-1)),
        ),
      ).not.toContain("Could not confirm");
      for (const id of [worker, child]) {
        await promptAndWait(
          host,
          id,
          [
            call("pstack_run", {
              action: "start",
              goal: "must not create a new run",
            }),
            call("write", { path: "must-not-write.txt", content: "held" }),
          ].join("\n"),
        );
        expect(
          resultText(
            required((await toolCalls(host, id, "pstack_run")).at(-1)),
          ),
        ).toContain("The parent owns this run");
        expect(
          resultText(required((await toolCalls(host, id, "write")).at(-1))),
        ).toContain("zero writes");
      }
      expect(await exists(path.join(checkout, "must-not-write.txt"))).toBe(
        false,
      );
    },
  );

  await test(
    "completing a run holds idle remote workers and nested descendants without prompting them",
    { timeout: 120_000 },
    async () => {
      const owner = await newSession("remote complete");
      const sha = await git(server.project, "rev-parse", "publish/main");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "start", goal: "test remote complete" }),
      );
      const runID = required((await pstackStatus(server, owner.id)).run).id;
      const nested = call("pstack_spawn", {
        agent: "general",
        description: "nested complete worker",
        run: runID,
        prompt: "REPLY leaf-complete-ready",
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "poteto-agent",
          description: "remote complete owner",
          role: "bug-fix",
          host: "box",
          ref: "main",
          sha,
          prompt: `${nested}\nREPLY remote-complete-done`,
        }),
      );
      const [spawn] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      const worker = String(spawn?.state.metadata?.["sessionID"]);
      await eventually(async () =>
        (
          await reports(
            server,
            owner.id,
            "remote-complete-done",
            "<pstack-worker-result",
          )
        ).length > 0
          ? true
          : undefined,
      );
      const [leaf] = await toolCalls(host, worker, "pstack_spawn");
      expect(leaf?.state.status).toBe("completed");
      const child = String(leaf?.state.metadata?.["sessionID"]);
      const checkout = String(leaf?.state.metadata?.["directory"]);
      await settle(host, [worker, child]);

      const beforeWorkerCount = (
        await host.client.session.context({ sessionID: worker })
      ).length;
      const beforeChildCount = (
        await host.client.session.context({ sessionID: child })
      ).length;

      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "complete", reason: "predicate met" }),
      );
      expect(
        resultText(
          required((await toolCalls(server, owner.id, "pstack_run")).at(-1)),
        ),
      ).not.toContain("Could not confirm");
      await settle(host, [worker, child]);

      expect(
        (await host.client.session.context({ sessionID: worker })).length,
      ).toBe(beforeWorkerCount);
      expect(
        (await host.client.session.context({ sessionID: child })).length,
      ).toBe(beforeChildCount);

      for (const id of [worker, child]) {
        await promptAndWait(
          host,
          id,
          call("write", {
            path: "must-not-write-complete.txt",
            content: "held",
          }),
        );
        expect(
          resultText(required((await toolCalls(host, id, "write")).at(-1))),
        ).toContain("zero writes");
      }
      expect(
        await exists(path.join(checkout, "must-not-write-complete.txt")),
      ).toBe(false);
    },
  );

  await test(
    "read-only workers can read but cannot write, run shell, or delegate",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("judge");
      const prompt = [
        call("read", { path: "README.md" }),
        call("write", { path: "judge.txt", content: "no" }),
        call("shell", { command: "touch judge.txt" }),
        call("subagent", {
          agent: "general",
          description: "must not spawn",
          prompt: "REPLY bad",
        }),
        "REPLY judged",
      ].join("\n");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "read-only judge",
          readOnly: true,
          prompt,
        }),
      );
      const [spawn] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(spawn?.state.status).toBe("completed");
      const id = String(spawn?.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, id]);
      const calls = await toolCalls(server, id);
      expect(calls.map((entry) => [entry.name, entry.state.status])).toEqual([
        ["read", "completed"],
        ["write", "error"],
        ["shell", "error"],
        ["subagent", "error"],
      ]);
      expect(await exists(path.join(server.project, "judge.txt"))).toBe(false);
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "general",
          description: "ineligible judge",
          role: "arena cross-judge pool",
          seat: 1,
          prompt,
        }),
      );
      expect(
        resultText(
          required((await toolCalls(server, owner.id, "pstack_spawn")).at(-1)),
        ),
      ).toContain("confirmed different model vendor");
    },
  );

  await test(
    "arena rejects same-vendor Fable/Opus and admits a judge from another known vendor",
    { timeout: 90_000 },
    async () => {
      const owner = await server.client.session.create({
        ...at(server),
        title: "vendor independence",
        model: {
          providerID: "scripted",
          id: "claude-fable-5-2",
          variant: "high",
        },
      });
      const judge = (model: string) =>
        call("pstack_spawn", {
          agent: "explore",
          description: "arena judge",
          role: "arena cross-judge pool",
          model,
          prompt: "REPLY independent",
        });
      await promptAndWait(
        server,
        owner.id,
        [
          judge("scripted/claude-opus-5-5#high"),
          judge("scripted/gemini-4-neon#high"),
        ].join("\n"),
      );
      const [same, other] = await toolCalls(server, owner.id, "pstack_spawn");
      expect(same?.state.status).toBe("error");
      expect(resultText(required(same))).toContain(
        "confirmed different model vendor",
      );
      expect(other?.state.status).toBe("completed");
      const worker = String(other?.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, worker]);
      expect((await pstackStatus(server, owner.id)).workers).toMatchObject([
        { id: worker, readOnly: true, model: "scripted/gemini-4-neon#high" },
      ]);
    },
  );

  await test(
    "an unlinked worker past the configured depth is refused before anything starts",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("depth");
      const nested = call("pstack_spawn", {
        agent: "general",
        description: "too deep",
        host: "box",
        prompt: "REPLY never",
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_spawn", {
          agent: "poteto-agent",
          description: "nesting worker",
          prompt: `${nested}\nREPLY nested-done`,
        }),
      );
      const spawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn"))[0],
      );
      expect(spawn.state.status).toBe("completed");
      const worker = String(spawn.state.metadata?.["sessionID"]);
      await settle(server, [owner.id, worker]);
      const refused = required(
        (await toolCalls(server, worker, "pstack_spawn"))[0],
      );
      expect(refused.state.status).toBe("error");
      expect(resultText(refused)).toContain("Subagent depth limit reached (1)");
      expect(
        (await host.client.session.list({ directory: host.project })).data.some(
          (session) => session.title === "too deep",
        ),
      ).toBe(false);
    },
  );
});
