import {
  after as afterAll,
  before as beforeAll,
  beforeEach,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import {
  access,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { renderRoleFile } from "../../plugins/pstack/src/models.ts";
import {
  at,
  call,
  enablePersistentMode,
  eventually,
  promptAndReadToolCalls,
  promptAndWait,
  promptAnswering,
  pstackStatus,
  resultText,
  run,
  type Server,
  settle,
  startServer,
  toolCalls,
  waitForPersistentModeEntries,
} from "./harness.ts";

let server: Server;
let roleFile: string;
let legacyRoleFile: string;

function required<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null)
    throw new Error(`expected ${what}`);
  return value;
}

await describe("tools", async () => {
  beforeAll(
    async () => {
      server = await startServer({});
      roleFile = path.join(
        required(server.env["XDG_CONFIG_HOME"], "XDG_CONFIG_HOME"),
        "opencode",
        "pstack",
        "models.json",
      );
      legacyRoleFile = path.resolve(
        path.dirname(roleFile),
        "..",
        "pstack-models.md",
      );
    },
    { timeout: 120_000 },
  );

  beforeEach(async () => {
    await Promise.all([
      rm(roleFile, { force: true }),
      rm(legacyRoleFile, { force: true }),
    ]);
  });

  afterAll(async () => {
    await server.stop();
  });

  const newSession = (title: string) =>
    server.client.session.create({ ...at(server), title });
  const exists = (file: string) =>
    access(file).then(
      () => true,
      () => false,
    );

  await test(
    "pstack_run records a run's lifecycle and refuses transitions the run cannot take",
    { timeout: 60_000 },
    async () => {
      const session = await newSession("lifecycle");
      const steps: {
        input: Record<string, unknown>;
        error?: string;
        output?: string[];
      }[] = [
        {
          input: {
            action: "start",
            goal: "fix the parser",
            playbook: "playbooks/bug-fix.md",
            predicate: "the repro test passes",
          },
        },
        {
          input: {
            action: "update",
            phase: "red",
            checkpoint: "abc123",
            trail: ".pstack/trail.tsv",
          },
        },
        {
          input: { action: "start" },
          error: "is still active in this session",
        },
        {
          input: { action: "complete" },
          error: "complete needs the predicate evidence in reason",
        },
        { input: { action: "pause", reason: "waiting on CI" } },
        {
          input: { action: "wake", idle: true },
          error: "Resume it before arming its continuation",
        },
        { input: { action: "resume" } },
        {
          input: { action: "block" },
          error: "block needs the dead end in reason",
        },
        {
          input: { action: "block", reason: "the upstream API is down" },
          output: ["(blocked: the upstream API is down)"],
        },
        { input: { action: "resume", reason: "the API is back" } },
        {
          input: {
            action: "verdict",
            patch: "p1",
            head: "h1",
            verifier: session.id,
            result: "PASS",
            evidence: "self",
          },
          error: "A session cannot record itself as an independent verifier",
        },
        {
          input: {
            action: "verdict",
            patch: "p1",
            head: "h1",
            verifier: "ses_independent",
            result: "PASS",
            evidence: "ran the repro",
          },
          error: "ses_independent is not a recorded worker of this run",
        },
        {
          input: { action: "complete", reason: "the repro passes at abc123" },
        },
        { input: { action: "resume" }, error: "cannot resume" },
        {
          input: { action: "status" },
          output: [
            "(complete: the repro passes at abc123)",
            "goal: fix the parser",
            "playbook: playbooks/bug-fix.md",
            "predicate: the repro test passes",
            "phase: red",
            "checkpoint: abc123",
            "trail: .pstack/trail.tsv",
            "verdicts: none",
          ],
        },
        { input: { action: "start", goal: "second run" } },
        { input: { action: "stop", reason: "the operator stopped it" } },
        {
          input: { action: "status" },
          output: ["(stopped: the operator stopped it)"],
        },
      ];
      await promptAndWait(
        server,
        session.id,
        [
          ...steps.map(({ input }) => call("pstack_run", input)),
          "REPLY recorded",
        ].join("\n"),
      );
      const calls = await toolCalls(server, session.id, "pstack_run");
      expect(calls).toHaveLength(steps.length);
      for (const [index, step] of steps.entries()) {
        const part = required(calls[index], `lifecycle call ${String(index)}`);
        expect(part.state.status).toBe(
          step.error === undefined ? "completed" : "error",
        );
        if (step.error !== undefined)
          expect(resultText(part)).toContain(step.error);
        for (const line of step.output ?? [])
          expect(resultText(part)).toContain(line);
      }
      const rpc = await pstackStatus(server, session.id);
      expect(rpc.run).toMatchObject({
        status: "stopped",
        goal: "second run",
        reason: "the operator stopped it",
      });
      expect(rpc.run?.id).not.toBe(
        required(calls[0], "first start call").state.metadata?.["runID"],
      );
    },
  );

  await test(
    "a run that requires verification completes only on a verifier's own receipt for the expected head",
    { timeout: 120_000 },
    async () => {
      const owner = await newSession("verification required");
      const head = await run(
        "git",
        ["rev-parse", "HEAD"],
        server.project,
        server.env,
      );
      const stale = "b".repeat(40);
      const patch = "0123456789abcdef0123";
      const ownerCall = async (input: Record<string, unknown>) => {
        await promptAndWait(server, owner.id, call("pstack_run", input));
        return required(
          (await toolCalls(server, owner.id, "pstack_run")).at(-1),
          "owner call",
        );
      };
      const spawnWorker = async (
        description: string,
        prompt: string,
        verifier = false,
      ) => {
        await promptAndWait(
          server,
          owner.id,
          call("pstack_spawn", {
            agent: "general",
            worktree: true,
            description,
            prompt,
            ...(verifier ? { verifier, sha: head } : {}),
          }),
        );
        const spawn = required(
          (await toolCalls(server, owner.id, "pstack_spawn")).at(-1),
          "spawn call",
        );
        const id = String(spawn.state.metadata?.["sessionID"]);
        await settle(server, [owner.id, id]);
        return id;
      };
      const verdict = (extra: Record<string, unknown>) => ({
        action: "verdict",
        patch,
        result: "PASS",
        evidence: "ran the suite, 42 of 42 passed",
        ...extra,
      });
      const refusal = async () => {
        const part = await ownerCall({
          action: "complete",
          reason: "all checks passed",
        });
        expect(part.state.status).toBe("error");
        return resultText(part);
      };

      const started = await ownerCall({
        action: "start",
        goal: "ship the parser fix",
        verify: { head, check: "git rev-parse HEAD" },
      });
      expect(started.state.status).toBe("completed");

      expect(await refusal()).toContain(
        `requires a passing verdict recorded by an independent verifier at ${head}`,
      );

      const ghost = await spawnWorker("ghost", "REPLY standing by");
      const manual = await ownerCall(
        verdict({ head, verifier: ghost, evidence: "the worker said so" }),
      );
      expect(manual.state.status).toBe("completed");
      expect(await refusal()).toContain("requires a passing verdict");
      await promptAndWait(server, ghost, call("pstack_run", verdict({ head })));
      const undesignated = required(
        (await toolCalls(server, ghost, "pstack_run"))[0],
        "undesignated worker",
      );
      expect(resultText(undesignated)).toContain("not spawned as a verifier");

      const staleVerifier = await spawnWorker(
        "stale verifier",
        [call("pstack_run", verdict({ head: stale })), "REPLY recorded"].join(
          "\n",
        ),
        true,
      );
      const dbg = required(
        (await toolCalls(server, staleVerifier, "pstack_run"))[0],
        "stale verifier call",
      );
      expect(dbg.state.status).toBe("error");
      expect(resultText(dbg)).toContain("full head of its verified checkout");
      expect(await refusal()).toContain("requires a passing verdict");

      const forged = await spawnWorker(
        "forger",
        [
          call("pstack_run", verdict({ head, verifier: ghost })),
          "REPLY recorded",
        ].join("\n"),
        true,
      );
      const forgery = required(
        (await toolCalls(server, forged, "pstack_run"))[0],
        "forger call",
      );
      expect(forgery.state.status).toBe("error");
      expect(resultText(forgery)).toContain(
        "A verifier records its own verdict",
      );
      expect(await refusal()).toContain("requires a passing verdict");

      const dirty = await spawnWorker(
        "dirty verifier",
        [
          call("shell", { command: "echo changed > README.md" }),
          call("shell", { command: "git rev-parse HEAD" }),
        ].join("\n"),
        true,
      );
      const dirtyCheck = required(
        (await toolCalls(server, dirty, "shell")).at(-1),
        "rejected dirty checkout",
      );
      expect(dirtyCheck.state.status).toBe("error");
      expect(resultText(dirtyCheck)).toContain("clean tracked files");

      const verifier = await spawnWorker(
        "independent verifier",
        [
          call("shell", { command: "git rev-parse HEAD" }),
          call(
            "pstack_run",
            verdict({
              head,
              evidence: "the check passed",
            }),
          ),
          "REPLY recorded",
        ].join("\n"),
        true,
      );
      const check = required(
        (await toolCalls(server, verifier, "shell"))[0],
        "checked-out head",
      );
      expect(resultText(check)).toContain(head);
      const assertion = required(
        (await toolCalls(server, verifier, "pstack_run"))[0],
        "unsupported verifier assertion",
      );
      expect(resultText(assertion)).toContain(
        "must cite a finished shell check from its own session",
      );
      await promptAndWait(
        server,
        verifier,
        call("pstack_run", verdict({ head, evidence: check.id })),
      );
      expect(
        required(
          (await toolCalls(server, verifier, "pstack_run")).at(-1),
          "verifier call",
        ).state.status,
      ).toBe("completed");

      const done = await ownerCall({
        action: "complete",
        reason: "verified at the expected head",
      });
      expect(done.state.status).toBe("completed");
      const status = await pstackStatus(server, owner.id);
      expect(status.run).toMatchObject({
        status: "complete",
        reason: "verified at the expected head",
      });
      expect(status.verdicts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            verifier,
            head,
            result: "PASS",
            origin: "verifier",
          }),
        ]),
      );
    },
  );

  await test(
    "pstack_models detect lists the chat models and reports no missing OpenCode feature",
    { timeout: 60_000 },
    async () => {
      const session = await newSession("detect");
      const [detect] = await promptAndReadToolCalls(
        server,
        session.id,
        "pstack_models",
        { action: "detect" },
      );
      expect(detect?.state.status).toBe("completed");
      expect(detect?.state.metadata?.["models"]).toEqual(
        expect.arrayContaining(["scripted/test", "scripted/tiered"]),
      );
      expect(detect?.state.metadata?.["missing"]).toEqual([]);
      const text = resultText(required(detect, "detect call"));
      expect(text).toContain("Every OpenCode feature pstack calls is on.");
      expect(text).toContain(
        "- scripted/tiered variants: low, medium, high, xhigh, max",
      );
      expect(text).toContain("- scripted/test variants: low, medium, high");
    },
  );

  await test(
    "pstack_models read flags a role file an older setup wrote, and its retired roles",
    { timeout: 60_000 },
    async () => {
      await writeFile(
        legacyRoleFile,
        "bug-fix: scripted/tiered#medium\nhardest tasks: claude-opus-4-7-thinking-max\n",
      );
      const session = await newSession("read old");
      await promptAndWait(
        server,
        session.id,
        call("pstack_models", { action: "read" }),
      );
      const text = resultText(
        required(
          (await toolCalls(server, session.id, "pstack_models"))[0],
          "read call",
        ),
      );
      expect(text).toContain("Defaults revision is missing, not 3");
      expect(text).toContain(
        `Legacy Markdown role file; setup writes the confirmed choices to ${roleFile}.`,
      );
      expect(text).toContain(
        "Retired roles setup drops: hardest tasks: claude-opus-4-7-thinking-max",
      );
      expect(text).toContain(
        "bug-fix: scripted/tiered#medium → scripted/tiered#medium",
      );
      expect(text).toMatch(
        /perf-issue: claude-opus-5-5-xhigh-fast \(skill default\) → .*this server has no claude-opus-5-5 model/,
      );
    },
  );

  await test(
    "pstack_models write refuses unconfirmed values and leaves the file alone",
    { timeout: 60_000 },
    async () => {
      await mkdir(path.dirname(roleFile), { recursive: true });
      const before =
        '{"defaults":3,"roles":{"bug-fix":"scripted/tiered#medium"}}';
      await writeFile(roleFile, before);
      const session = await newSession("write invalid");
      await promptAndWait(
        server,
        session.id,
        call("pstack_models", {
          action: "write",
          budget: "large",
          roles: {
            "feature, refactoring": "scripted/tiered#max",
            "bug-fix": "claude-opus-5-5-xhigh-fast",
            hillclimb: "scripted/missing#high",
            "swarm workers": "scripted/tiered",
            "hardest tasks": "scripted/test",
          },
        }),
      );
      const [write] = await toolCalls(server, session.id, "pstack_models");
      expect(write?.state.status).toBe("error");
      const text = resultText(required(write, "write call"));
      for (const expected of [
        "The role file was not written",
        "feature, refactoring scripted/tiered#max is above the xhigh ceiling",
        "bug-fix claude-opus-5-5-xhigh-fast is a slug, not a detected provider/model#variant reference",
        "hillclimb scripted/missing#high is not an available chat model on this server",
        "swarm workers scripted/tiered needs a variant",
        "hardest tasks is not a pstack role",
        "perf-issue has no value",
      ])
        expect(text).toContain(expected);
      expect(await readFile(roleFile, "utf8")).toBe(before);
    },
  );

  await test(
    "pstack_models write replaces the role file, retargets poteto-agent and refreshes sessions in pstack mode",
    { timeout: 90_000 },
    async () => {
      const roles: Record<string, string[]> = {
        "feature, refactoring": ["scripted/tiered#high"],
        "bug-fix": ["scripted/tiered#high"],
        "perf-issue": ["scripted/tiered#xhigh"],
        hillclimb: ["scripted/tiered#xhigh"],
        "judgment and prose": ["scripted/tiered#medium"],
        "arena runners": [
          "scripted/tiered#xhigh",
          "inherit-parent",
          "scripted/test#low",
        ],
        "arena cross-judge pool": ["scripted/tiered#high", "auto"],
        "swarm workers": ["scripted/tiered#medium"],
        "interrogate reviewers": [
          "scripted/tiered#high",
          "inherit-parent",
          "scripted/test#medium",
        ],
      };
      const persistent = await newSession("persistent");
      await enablePersistentMode(server, persistent.id);
      await waitForPersistentModeEntries(server, persistent.id);

      const session = await newSession("write");
      const asked = await promptAnswering(
        server,
        session.id,
        call("pstack_models", {
          action: "write",
          budget: "medium",
          roles: Object.fromEntries(
            Object.entries(roles).map(([role, values]) => [
              role,
              values.join(", "),
            ]),
          ),
        }),
        () => "once",
      );
      expect(asked.filter((request) => request.action !== "edit")).toEqual([]);
      const [write] = await toolCalls(server, session.id, "pstack_models");
      expect(write?.state.status).toBe("completed");
      expect(await readFile(roleFile, "utf8")).toBe(
        renderRoleFile("medium", roles),
      );

      const poteto = await eventually(async () => {
        const agent = (await server.client.agent.list(at(server))).data.find(
          (entry) => entry.id === "poteto-agent",
        );
        return agent?.model ? agent : undefined;
      });
      expect(poteto.model).toMatchObject({
        providerID: "scripted",
        id: "tiered",
        variant: "high",
      });

      const entry = await eventually(async () => {
        const list =
          await server.client.experimental.session.instructions.entry.list({
            sessionID: persistent.id,
          });
        const value = list.find((item) => item.key === "pstack-models")?.value;
        const models = typeof value === "string" ? value : "";
        return models.includes("bug-fix: scripted/tiered#high")
          ? models
          : undefined;
      });
      expect(entry).toContain("budget medium");

      await promptAndWait(
        server,
        session.id,
        call("pstack_models", { action: "read" }),
      );
      const read = resultText(
        required(
          (await toolCalls(server, session.id, "pstack_models")).at(-1),
          "read call",
        ),
      );
      expect(read).toContain(
        "bug-fix: scripted/tiered#high → scripted/tiered#high",
      );
      expect(read).toContain(
        "arena runners: scripted/tiered#xhigh, inherit-parent, scripted/test#low → scripted/tiered#xhigh | ",
      );
      expect(read).toContain(" | scripted/test#low");
      expect(read).not.toContain("older setup");
    },
  );

  await test(
    "pstack_models write checks the role file's directory against external_directory before its edit rule",
    { timeout: 60_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "outside the project",
        permissions: [
          { action: "external_directory", resource: "*", effect: "ask" },
        ],
      });
      const roles = Object.fromEntries(
        [
          "feature, refactoring",
          "bug-fix",
          "perf-issue",
          "hillclimb",
          "judgment and prose",
          "arena runners",
          "arena cross-judge pool",
          "swarm workers",
          "interrogate reviewers",
        ].map((role) => [role, "scripted/tiered#high"]),
      );
      const asked = await promptAnswering(
        server,
        session.id,
        call("pstack_models", { action: "write", budget: "large", roles }),
        () => "reject",
      );
      // OpenCode's file tools canonicalize an outside path and ask for its directory before the edit itself.
      const directory = await realpath(
        required(server.env["XDG_CONFIG_HOME"], "XDG_CONFIG_HOME"),
      );
      expect(
        asked.map(({ action, resources }) => ({ action, resources })),
      ).toEqual([
        {
          action: "external_directory",
          resources: [`${path.join(directory, "opencode", "pstack")}/*`],
        },
      ]);
      expect(await exists(roleFile)).toBe(false);
    },
  );

  await test(
    "a held run's workers make zero writes while its owner is unrestricted",
    { timeout: 120_000 },
    async () => {
      const owner = await newSession("hold owner");
      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_run", { action: "start", goal: "hold test" }),
          call("pstack_spawn", {
            agent: "general",
            description: "hold test worker",
            prompt: "REPLY worker ready",
          }),
        ].join("\n"),
      );
      const spawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn"))[0],
        "spawn call",
      );
      expect(spawn.state.status).toBe("completed");
      const worker = String(spawn.state.metadata?.["sessionID"]);
      const directory = String(spawn.state.metadata?.["directory"]);
      await settle(server, [owner.id, worker]);

      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", {
          action: "hold",
          reason: "operator says stop writing",
        }),
      );
      await settle(server, [owner.id, worker]);
      const notice = (
        await server.client.session.context({ sessionID: worker })
      ).find(
        (message) =>
          message.type === "synthetic" &&
          message.text.includes("Make zero writes from now on"),
      );
      expect(notice).toBeDefined();

      const followUp = (prompt: string) =>
        call("pstack_spawn", {
          agent: "general",
          description: "hold test worker",
          sessionID: worker,
          prompt,
        });
      await promptAndWait(
        server,
        owner.id,
        [
          followUp(
            [
              call("write", { path: "held.txt", content: "x" }),
              "REPLY tried while held",
            ].join("\n"),
          ),
          call("write", { path: "owner.txt", content: "owner" }),
        ].join("\n"),
      );
      await settle(server, [owner.id, worker]);
      const heldSpawn = required(
        (await toolCalls(server, owner.id, "pstack_spawn")).at(-1),
        "held spawn call",
      );
      expect(heldSpawn.state.status).toBe("error");
      expect(resultText(heldSpawn)).toContain("no workers can start or resume");
      await promptAndWait(
        server,
        worker,
        [
          call("write", { path: "held.txt", content: "x" }),
          call("execute", {
            code: 'return await tools.automation.create({ name: "sneaky", trigger: { type: "at", at: "in 1 hour" }, action: { type: "prompt", prompt: "hi" } })',
          }),
        ].join("\n"),
      );
      const heldWrite = required(
        (await toolCalls(server, worker, "write")).at(-1),
        "held write call",
      );
      expect(heldWrite.state.status).toBe("error");
      expect(resultText(heldWrite)).toContain(
        "zero writes until the operator releases it",
      );
      expect(
        await server.client.experimental.automation.list({ sessionID: worker }),
      ).toEqual([]);
      expect(await exists(path.join(directory, "held.txt"))).toBe(false);
      expect(
        (await toolCalls(server, owner.id, "write")).at(-1)?.state.status,
      ).toBe("completed");
      expect(await exists(path.join(server.project, "owner.txt"))).toBe(true);

      const denied = await promptAnswering(
        server,
        owner.id,
        call("pstack_run", { action: "release" }),
        () => "reject",
      );
      expect(denied.map((request) => request.action)).toEqual([
        "pstack_release",
      ]);
      expect((await pstackStatus(server, owner.id)).run?.status).toBe("held");
      const approved = await promptAnswering(
        server,
        owner.id,
        [
          call("pstack_run", { action: "release" }),
          call("pstack_run", { action: "resume" }),
        ].join("\n"),
        () => "once",
      );
      expect(approved.map((request) => request.action)).toEqual([
        "pstack_release",
      ]);
      await promptAndWait(
        server,
        owner.id,
        followUp(
          [
            call("write", { path: "released.txt", content: "y" }),
            "REPLY after release",
          ].join("\n"),
        ),
      );
      await settle(server, [owner.id, worker]);
      expect(
        (await toolCalls(server, worker, "write")).at(-1)?.state.status,
      ).toBe("completed");
      expect(await exists(path.join(directory, "released.txt"))).toBe(true);
      expect(
        await server.client.permission.list({ sessionID: worker }),
      ).toEqual([]);
    },
  );
});
