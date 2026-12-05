import {
  after as afterAll,
  before as beforeAll,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import {
  at,
  call,
  promptAndReadToolCalls,
  promptAndWait,
  pstackStatus,
  resultText,
  type Server,
  startServer,
  toolCalls,
} from "./harness.ts";

let server: Server;

await describe("features", async () => {
  beforeAll(
    async () => {
      server = await startServer({
        experimental: { todo: false },
        config: { automations: false },
      });
    },
    { timeout: 120_000 },
  );

  afterAll(async () => {
    await server.stop();
  });

  await test(
    "detect names each missing feature and the setting that turns it on",
    { timeout: 60_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "features",
      });
      const [detect] = await promptAndReadToolCalls(
        server,
        session.id,
        "pstack_models",
        { action: "detect" },
      );
      expect(detect?.state.status).toBe("completed");
      expect(detect?.state.metadata?.["missing"]).toEqual([
        "todowrite",
        "automation_create",
      ]);
      if (detect === undefined)
        throw new Error("pstack_models did not report a tool call");
      const text = resultText(detect);
      expect(text).toContain(
        "- todowrite: set experimental.todo to true in opencode.json(c)",
      );
      expect(text).toContain(
        "- automation_create: automations are off (top-level automations: false)",
      );
      const offered =
        server.model.requests
          .at(-1)
          ?.tools?.map((tool) => tool.function.name) ?? [];
      expect(offered).not.toContain("todowrite");
    },
  );

  await test(
    "setup and poteto mode stop before admission when native todos are off",
    { timeout: 60_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "missing todos",
      });
      for (const name of [
        "setup-pstack",
        "poteto-mode",
        "arena",
        "swarm",
        "figure-it-out",
      ]) {
        await expect(
          server.client.session.command({
            sessionID: session.id,
            name,
            text: "start",
          }),
        ).rejects.toMatchObject({
          message: expect.stringContaining("experimental.todo"),
        });
      }
      expect((await pstackStatus(server, session.id)).run).toBeNull();
      expect(
        await server.client.session.context({ sessionID: session.id }),
      ).toEqual([]);
    },
  );

  await test(
    "disabled automations and missing required hosts fail without side effects",
    { timeout: 60_000 },
    async () => {
      const session = await server.client.session.create({
        ...at(server),
        title: "missing runtime dependencies",
      });
      await promptAndWait(
        server,
        session.id,
        [
          call("pstack_run", {
            action: "start",
            predicate: "the fixture says done",
          }),
          call("pstack_run", {
            action: "schedule",
            trigger: { type: "every", every: "1 hour" },
            purpose: "required heartbeat",
          }),
          call("pstack_spawn", {
            agent: "general",
            description: "required remote worker",
            host: "auto",
            ref: "main",
            sha: "a".repeat(40),
            prompt: "REPLY must-not-start",
          }),
        ].join("\n"),
      );
      const schedule = (await toolCalls(server, session.id, "pstack_run")).at(
        -1,
      );
      expect(schedule?.state.status).toBe("error");
      const [spawn] = await toolCalls(server, session.id, "pstack_spawn");
      if (spawn === undefined)
        throw new Error("pstack_spawn did not report a tool call");
      expect(resultText(spawn)).toContain(
        "BLOCKED: No remote OpenCode host is configured",
      );
      const status = await pstackStatus(server, session.id);
      expect(status.automations).toEqual([]);
      expect(status.workers).toEqual([]);
    },
  );
});
