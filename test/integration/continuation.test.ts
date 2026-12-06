import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  after as afterAll,
  afterEach,
  before as beforeAll,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import { Goal } from "@opencode/schema/goal";
import {
  at,
  call,
  enablePersistentMode,
  eventually,
  promptAndWait,
  pstackStatus,
  resultText,
  type Server,
  settle,
  startServer,
  toolCalls,
  waitForPersistentModeEntries,
} from "./harness.ts";
import { currentTurn, textOf } from "./scripted-model.ts";

let server: Server;

await describe("continuation", async () => {
  beforeAll(
    async () => {
      server = await startServer();
    },
    { timeout: 120_000 },
  );

  afterEach(() => {
    server.model.script = undefined;
  });

  afterAll(async () => {
    await server.stop();
  });

  const newSession = (title: string) =>
    server.client.session.create({ ...at(server), title });

  async function requiredRun(sessionID: string) {
    const run = (await pstackStatus(server, sessionID)).run;
    if (run === null) throw new Error(`session ${sessionID} has no run`);
    return run;
  }

  async function continuations(sessionID: string) {
    return (await server.client.session.context({ sessionID })).filter(
      (message) =>
        message.type === "synthetic" &&
        message.text.startsWith("<pstack-continuation"),
    );
  }

  const arm = (goal: string) =>
    [
      call("pstack_run", {
        action: "start",
        goal,
        predicate: "the fixture says done",
      }),
      call("pstack_run", { action: "wake", idle: true }),
      "REPLY armed",
    ].join("\n");

  await test(
    "an armed run continues once after a round that used tools, then stays quiet when nothing moved",
    { timeout: 90_000 },
    async () => {
      const session = await newSession("quiet");
      await promptAndWait(server, session.id, arm("quiet test"));
      await eventually(async () =>
        (await continuations(session.id)).length > 0 ? true : undefined,
      );
      await settle(server, [session.id]);
      const admitted = await continuations(session.id);
      expect(admitted).toHaveLength(1);
      const first = admitted[0];
      expect(first).toBeDefined();
      if (first === undefined) throw new Error("expected a continuation");
      const run = await requiredRun(session.id);
      expect(first.type === "synthetic" ? first.text : "").toContain(
        `<pstack-continuation run="${run.id}" round="1">`,
      );
      expect(first.type === "synthetic" ? first.text : "").toContain(
        "Goal: quiet test",
      );
      expect(run.wake).toMatchObject({
        idle: true,
        round: 1,
        quiet:
          "the last continuation made no tool call, so this one waits for new input, a report or a heartbeat",
      });

      await promptAndWait(
        server,
        session.id,
        [
          call("pstack_run", { action: "update", phase: "green" }),
          "REPLY moved",
        ].join("\n"),
      );
      await eventually(async () =>
        (await continuations(session.id)).length === 2 ? true : undefined,
      );
      await settle(server, [session.id]);
      expect(await continuations(session.id)).toHaveLength(2);
    },
  );

  await test(
    "continuations keep coming while each round makes progress, and stop when the run records completion",
    { timeout: 90_000 },
    async () => {
      server.model.script = (request) => {
        const turn = currentTurn(request.messages);
        const round = /<pstack-continuation run="[^"]+" round="(\d+)">/.exec(
          turn.text,
        )?.[1];
        if (round === undefined || round === "" || turn.calls > 0)
          return undefined;
        if (round === "1")
          return {
            call: {
              name: "pstack_run",
              input: { action: "update", phase: "round 1" },
            },
          };
        if (round === "2")
          return {
            call: {
              name: "pstack_run",
              input: { action: "update", phase: "round 2" },
            },
          };
        return {
          call: {
            name: "pstack_run",
            input: { action: "complete", reason: "the fixture says done" },
          },
        };
      };
      const session = await newSession("progress");
      await promptAndWait(server, session.id, arm("progress test"));
      await eventually(async () =>
        (await pstackStatus(server, session.id)).run?.status === "complete"
          ? true
          : undefined,
      );
      await settle(server, [session.id]);
      expect(await continuations(session.id)).toHaveLength(3);
      const run = await requiredRun(session.id);
      expect(run).toMatchObject({
        status: "complete",
        reason: "the fixture says done",
        phase: "round 2",
      });
      expect(run.wake.idle).toBe(false);
    },
  );

  await test(
    "the continuation stands down while a native /goal drives the session, and takes over once it is cleared",
    { timeout: 120_000 },
    async () => {
      const objective = "OBJECTIVE-7731 finish the fixture";
      let verdicts = 0;
      server.model.script = (request) => {
        const last = textOf(request.messages.at(-1)?.content);
        if (last.includes('"verdict"'))
          return {
            text: JSON.stringify({
              verdict: "continue",
              reason: `still going ${String(++verdicts)}`,
              next_step: "keep going",
            }),
          };
        const turn = currentTurn(request.messages);
        if (turn.text.includes("OBJECTIVE-7731") && turn.calls === 0)
          return { call: { name: "pstack_run", input: { action: "status" } } };
        return undefined;
      };
      const session = await newSession("goal");
      await promptAndWait(server, session.id, arm("goal test"));
      await eventually(async () =>
        (await continuations(session.id)).length === 1 ? true : undefined,
      );
      await settle(server, [session.id]);

      await server.client.session.command({
        sessionID: session.id,
        name: "goal",
        text: objective,
      });
      const goal = await eventually(async () => {
        const state = await server.client
          .rpc(Goal.Definition)
          .get({ sessionID: session.id });
        return state?.status === "active" && state.rounds >= 2
          ? state
          : undefined;
      });
      expect(goal.objective).toBe(objective);
      const during = await pstackStatus(server, session.id);
      expect(during.run?.wake.quiet).toBe(
        "a native /goal is active in this session, so the pstack continuation stands down",
      );
      expect(await continuations(session.id)).toHaveLength(1);

      await server.client.session.command({
        sessionID: session.id,
        name: "goal",
        text: "clear",
      });
      await settle(server, [session.id]);
      expect(
        await server.client.rpc(Goal.Definition).get({ sessionID: session.id }),
      ).toBeNull();
      await promptAndWait(
        server,
        session.id,
        [call("pstack_run", { action: "status" }), "REPLY nudge"].join("\n"),
      );
      await eventually(async () =>
        (await continuations(session.id)).length >= 2 ? true : undefined,
      );
      await settle(server, [session.id]);
      const rounds = (await continuations(session.id)).map((message) =>
        message.type === "synthetic"
          ? /round="(\d+)"/.exec(message.text)?.[1]
          : undefined,
      );
      expect(rounds[0]).toBe("1");
      expect(rounds.slice(1).every((round) => Number(round) >= 2)).toBe(true);
    },
  );

  await test(
    "a recorded automation is deleted when its run completes, and an unknown one is refused",
    { timeout: 90_000 },
    async () => {
      const session = await newSession("automation");
      await promptAndWait(
        server,
        session.id,
        call("pstack_run", { action: "start", goal: "watch CI" }),
      );
      const heartbeat = await server.client.experimental.automation.create({
        sessionID: session.id,
        name: "ci heartbeat",
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Check CI for the pstack run." },
      });
      await promptAndWait(
        server,
        session.id,
        [
          call("pstack_run", {
            action: "automation",
            automation: heartbeat.id,
            purpose: "hourly CI check",
          }),
          call("pstack_run", {
            action: "automation",
            automation: "aut_doesnotexist0000000000",
            purpose: "ghost",
          }),
          "REPLY recorded",
        ].join("\n"),
      );
      const [recorded, ghost] = await toolCalls(
        server,
        session.id,
        "pstack_run",
      ).then((calls) => calls.slice(-2));
      expect(recorded?.state.status).toBe("completed");
      expect(ghost?.state.status).toBe("error");
      if (ghost === undefined) throw new Error("expected a ghost call");
      expect(resultText(ghost)).toContain(
        "No automation aut_doesnotexist0000000000 owned by this session",
      );
      expect(
        (await pstackStatus(server, session.id)).automations,
      ).toMatchObject([
        { id: heartbeat.id, state: "armed", purpose: "hourly CI check" },
      ]);

      await promptAndWait(
        server,
        session.id,
        call("pstack_run", { action: "complete", reason: "CI is green" }),
      );
      const listed = await server.client.experimental.automation.list({
        sessionID: session.id,
      });
      expect(listed.some((automation) => automation.id === heartbeat.id)).toBe(
        false,
      );
      expect(
        (await pstackStatus(server, session.id)).automations,
      ).toMatchObject([
        { id: heartbeat.id, state: "disarmed", reason: "run complete" },
      ]);
    },
  );

  await test(
    "a scheduled timer wakes only the original run with its current predicate and is deleted on hold",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("scheduled owner");
      const stranger = await newSession("other session");
      const schedule = call("pstack_run", {
        action: "schedule",
        trigger: { type: "at", at: "in 5 seconds" },
        purpose: "timer audit",
        wakePrompt: "REPLY scheduled-wake",
      });
      await promptAndWait(
        server,
        owner.id,
        [
          call("pstack_run", {
            action: "start",
            playbook: "playbooks/autonomous-run.md",
            predicate: "old predicate",
          }),
          schedule,
          schedule,
          call("pstack_run", {
            action: "update",
            predicate: "latest predicate",
          }),
        ].join("\n"),
      );
      const [, created, duplicate] = await toolCalls(
        server,
        owner.id,
        "pstack_run",
      );
      expect(created?.state.status).toBe("completed");
      if (duplicate === undefined) throw new Error("expected a duplicate call");
      expect(resultText(duplicate)).toContain("already has an armed timer");
      const auto = String(created?.state.metadata?.["automationID"]);
      const snapshot = await pstackStatus(server, owner.id);
      expect(snapshot.automations).toMatchObject([
        { id: auto, state: "armed" },
      ]);
      expect(
        await server.client.experimental.automation.get({ automationID: auto }),
      ).toMatchObject({ id: auto, status: "active" });
      const run = (await requiredRun(owner.id)).id;
      await promptAndWait(
        server,
        stranger.id,
        call("pstack_run", {
          action: "automation",
          run,
          automation: auto,
          disarm: true,
        }),
      );
      expect(
        (await toolCalls(server, stranger.id, "pstack_run"))[0]?.state.status,
      ).toBe("error");
      const delivered = await eventually(async () =>
        (await server.client.session.context({ sessionID: owner.id })).find(
          (message) =>
            message.type === "user" &&
            message.text.startsWith("<pstack-continuation") &&
            message.text.includes("latest predicate"),
        ),
      );
      expect(delivered.type).toBe("user");
      expect(delivered).toMatchObject({
        metadata: { "pstack-wake": { runID: run, automationID: auto } },
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "hold", reason: "operator stop" }),
      );
      expect((await pstackStatus(server, owner.id)).automations).toMatchObject([
        { id: auto, state: "disarmed" },
      ]);
      expect(
        (
          await server.client.experimental.automation.list({
            sessionID: owner.id,
          })
        ).some((entry) => entry.id === auto),
      ).toBe(false);
    },
  );

  await test(
    "a recorded native timer delivers its original prompt through the run's queue",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("native timer owner");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "start", goal: "watch CI" }),
      );
      const heartbeat = await server.client.experimental.automation.create({
        sessionID: owner.id,
        name: "native timer",
        trigger: { type: "at", at: "in 5 seconds" },
        action: { type: "prompt", prompt: "REPLY native-timer-fired" },
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", {
          action: "automation",
          automation: heartbeat.id,
          purpose: "watch CI",
        }),
      );
      const run = await requiredRun(owner.id);
      const delivered = await eventually(async () =>
        (await server.client.session.context({ sessionID: owner.id })).find(
          (message) =>
            message.type === "user" &&
            message.text === "REPLY native-timer-fired",
        ),
      );
      expect(delivered).toMatchObject({
        metadata: {
          "pstack-wake": { runID: run.id, automationID: heartbeat.id },
        },
      });
    },
  );

  await test(
    "an inbox timer blocks another tick until the admitted tick is cancelled or delivered and settled",
    { timeout: 90_000 },
    async () => {
      const owner = await newSession("timer inbox");
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", { action: "start", goal: "check timer inbox" }),
      );
      const timer = await server.client.experimental.automation.create({
        sessionID: owner.id,
        name: "timer inbox",
        trigger: { type: "at", at: "in 1 hour" },
        action: { type: "prompt", prompt: "REPLY scheduled timer" },
      });
      await promptAndWait(
        server,
        owner.id,
        call("pstack_run", {
          action: "automation",
          automation: timer.id,
          purpose: "inbox test",
        }),
      );
      const tick = (text: string, resume: boolean) =>
        server.client.session.prompt({
          sessionID: owner.id,
          text,
          resume,
          metadata: { automation: { id: timer.id } },
        });
      const first = await tick("REPLY cancelled-tick", false);
      await expect(tick("REPLY duplicate-tick", false)).rejects.toBeDefined();
      expect(
        (await server.client.session.inbox.list({ sessionID: owner.id })).map(
          (message) => message.id,
        ),
      ).toEqual([first.id]);
      await server.client.session.inbox.cancel({
        sessionID: owner.id,
        inboxID: first.id,
      });
      const second = await tick("REPLY delivered-tick", true);
      expect(second.id).not.toBe(first.id);
      await settle(server, [owner.id]);
      await tick("REPLY next-tick", true);
      await settle(server, [owner.id]);
      const history = await server.client.session.context({
        sessionID: owner.id,
      });
      expect(
        history
          .filter((message) => message.type === "user")
          .map((message) => message.text),
      ).toEqual([
        expect.stringContaining("CALL pstack_run"),
        expect.stringContaining("CALL pstack_run"),
        "REPLY delivered-tick",
        "REPLY next-tick",
      ]);
    },
  );

  await test(
    "deleting a session deletes its run's automations, so nothing wakes a session that is gone",
    { timeout: 90_000 },
    async () => {
      const session = await newSession("deleted");
      await promptAndWait(
        server,
        session.id,
        call("pstack_run", { action: "start", goal: "babysit" }),
      );
      const heartbeat = await server.client.experimental.automation.create({
        sessionID: session.id,
        name: "babysit heartbeat",
        trigger: { type: "every", every: "30 minutes" },
        action: { type: "prompt", prompt: "Babysit the PR." },
      });
      await promptAndWait(
        server,
        session.id,
        call("pstack_run", {
          action: "automation",
          automation: heartbeat.id,
          purpose: "babysit",
        }),
      );
      await server.client.session.remove({ sessionID: session.id });
      await eventually(async () => {
        const listed = await server.client.experimental.automation.list({
          directory: server.project,
        });
        return listed.some((automation) => automation.id === heartbeat.id)
          ? undefined
          : true;
      });
    },
  );

  await test(
    "after a restart, persistent mode resumes and automations deleted outside pstack are marked",
    { timeout: 120_000 },
    async () => {
      const persistent = await newSession("restart mode");
      await enablePersistentMode(server, persistent.id);
      await waitForPersistentModeEntries(server, persistent.id);
      await server.client.experimental.session.instructions.entry.put({
        sessionID: persistent.id,
        key: "pstack-mode",
        value: "Legacy inline mode body",
      });
      const session = await newSession("restart");
      await promptAndWait(
        server,
        session.id,
        call("pstack_run", { action: "start", goal: "ship the stack" }),
      );
      const heartbeat = await server.client.experimental.automation.create({
        sessionID: session.id,
        name: "restart heartbeat",
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Check the stack." },
      });
      await promptAndWait(
        server,
        session.id,
        call("pstack_run", {
          action: "automation",
          automation: heartbeat.id,
          purpose: "stack check",
        }),
      );
      await server.client.experimental.automation.delete({
        automationID: heartbeat.id,
      });
      const configHome = server.env["XDG_CONFIG_HOME"];
      if (configHome === undefined)
        throw new Error("the test server has no XDG_CONFIG_HOME");
      const roleFile = path.join(
        configHome,
        "opencode",
        "pstack",
        "models.json",
      );
      await mkdir(path.dirname(roleFile), { recursive: true });
      await writeFile(roleFile, "{ not json");

      server = await server.restart();
      const status = await eventually(async () => {
        const current = await pstackStatus(server, session.id);
        return current.automations[0]?.state === "disarmed"
          ? current
          : undefined;
      });
      await rm(roleFile);
      expect(status.automations[0]).toMatchObject({
        id: heartbeat.id,
        state: "disarmed",
        reason: "it no longer exists",
      });
      expect(status.run?.status).toBe("active");

      expect((await pstackStatus(server, persistent.id)).mode?.mode).toBe(
        "persistent",
      );
      await promptAndWait(server, persistent.id, "REPLY after restart");
      const request = server.model.requests.at(-1);
      if (request === undefined) throw new Error("expected a model request");
      const instructions = request.messages
        .map((message) => textOf(message.content))
        .join("\n");
      expect(instructions).toContain('<context key="pstack-mode">');
      expect(instructions).toContain("load the `poteto-mode` skill by ID");
      expect(instructions).not.toContain("Legacy inline mode body");
    },
  );
});
