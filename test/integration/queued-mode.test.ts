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
  eventually,
  pstackStatus,
  type Server,
  startServer,
} from "./harness.ts";

let server: Server;

await describe("a queued /poteto-mode task", async () => {
  beforeAll(
    async () => {
      server = await startServer({
        config: {
          permissions: [{ action: "shell", resource: "*", effect: "ask" }],
        },
      });
    },
    { timeout: 120_000 },
  );

  afterAll(async () => {
    await server.stop();
  });

  const command = (sessionID: string, text: string, queue = false) =>
    server.client.session.command({
      sessionID,
      name: "poteto-mode",
      text,
      ...(queue ? { delivery: "queue" as const } : {}),
    });

  /** A first task whose turn waits on a shell permission, then a second task queued behind it. */
  async function queuedBehindFirstTask(title: string) {
    const { id: sessionID } = await server.client.session.create({
      ...at(server),
      title,
    });
    await command(sessionID, "REPLY first-task-ready");
    await server.client.experimental.session.wait({ sessionID });
    const before = await pstackStatus(server, sessionID);
    if (before.run === null) throw new Error("the first run is missing");
    await server.client.session.prompt({
      sessionID,
      text: call("shell", { command: "echo pstack-first-task" }),
    });
    const pending = await eventually(async () =>
      (await server.client.permission.list({ sessionID })).find(
        (item) => item.action === "shell",
      ),
    );
    await command(sessionID, "REPLY second-task-queued", true);
    const [inboxed] = await server.client.session.inbox.list({ sessionID });
    if (inboxed === undefined) throw new Error("the second task is not queued");
    const releaseFirstTask = () =>
      server.client.permission.reply({
        sessionID,
        requestID: pending.id,
        decision: "once",
      });
    return { sessionID, first: before.run, inboxed, releaseFirstTask };
  }

  const userTexts = async (sessionID: string) =>
    (await server.client.session.context({ sessionID }))
      .filter((item) => item.type === "user")
      .map((item) => item.text);

  await test(
    "holds the active run while OpenCode keeps the task in its inbox",
    { timeout: 90_000 },
    async () => {
      const { sessionID, first } = await queuedBehindFirstTask("held");

      const held = await pstackStatus(server, sessionID);
      expect(held.run?.id).toBe(first.id);
      expect(held.run?.status).toBe("active");
      expect(held.mode).toMatchObject({ mode: "one-shot", runID: first.id });
      expect(held.queued).toHaveLength(1);
      expect(held.queued[0]).toMatchObject({
        status: "queued",
        inboxID: expect.any(String),
      });
      expect(held.verifierFailures).toEqual([]);
      expect(await userTexts(sessionID)).not.toContain(
        "REPLY second-task-queued",
      );
      expect(
        await server.client.session.inbox.list({ sessionID }),
      ).toHaveLength(1);
    },
  );

  await test(
    "keeps the active run when the queued task is cancelled",
    { timeout: 90_000 },
    async () => {
      const { sessionID, first, inboxed, releaseFirstTask } =
        await queuedBehindFirstTask("cancelled");

      await server.client.session.inbox.cancel({
        sessionID,
        inboxID: inboxed.id,
      });
      await releaseFirstTask();
      await server.client.experimental.session.wait({ sessionID });

      const after = await pstackStatus(server, sessionID);
      expect(after.run?.id).toBe(first.id);
      expect(after.run?.status).toBe("active");
      expect(after.mode).toMatchObject({ mode: "one-shot", runID: first.id });
      expect(await userTexts(sessionID)).not.toContain(
        "REPLY second-task-queued",
      );
    },
  );

  await test(
    "replaces the active run once OpenCode delivers the task",
    { timeout: 90_000 },
    async () => {
      const { sessionID, first, releaseFirstTask } =
        await queuedBehindFirstTask("delivered");

      await releaseFirstTask();
      const delivered = await eventually(async () => {
        const status = await pstackStatus(server, sessionID);
        return status.run?.id === first.id ? undefined : status;
      });
      await server.client.experimental.session.wait({ sessionID });

      expect(delivered.run?.status).toBe("active");
      expect(delivered.mode).toMatchObject({
        mode: "one-shot",
        runID: delivered.run?.id,
      });
      expect(await userTexts(sessionID)).toContain("REPLY second-task-queued");
      const settled = await pstackStatus(server, sessionID);
      expect(settled.run?.id).toBe(delivered.run?.id);
    },
  );

  await test(
    "on an idle session the queued task starts its run at once",
    { timeout: 90_000 },
    async () => {
      const { id: sessionID } = await server.client.session.create({
        ...at(server),
        title: "idle",
      });
      await command(sessionID, "REPLY idle-queue", true);
      await server.client.experimental.session.wait({ sessionID });

      const status = await pstackStatus(server, sessionID);
      expect(status.run?.status).toBe("active");
      expect(status.mode).toMatchObject({
        mode: "one-shot",
        runID: status.run?.id,
      });
      expect(await userTexts(sessionID)).toContain("REPLY idle-queue");
    },
  );

  await test(
    "a restart keeps the active run, and a later cancel still keeps it",
    { timeout: 120_000 },
    async () => {
      const { sessionID, first, inboxed } =
        await queuedBehindFirstTask("restarted");

      server = await server.restart();

      const probe = await eventually(async () => {
        try {
          return {
            status: await pstackStatus(server, sessionID),
            inbox: await server.client.session.inbox.list({ sessionID }),
          };
        } catch {
          return undefined;
        }
      });
      expect(probe.status.run?.id).toBe(first.id);
      expect(probe.status.mode).toMatchObject({ runID: first.id });
      expect(probe.inbox.map((item) => item.id)).toEqual([inboxed.id]);

      await server.client.session.inbox.cancel({
        sessionID,
        inboxID: inboxed.id,
      });
      const cancelled = await pstackStatus(server, sessionID);
      expect(cancelled.run?.id).toBe(first.id);
      expect(cancelled.run?.status).toBe("active");
    },
  );

  await test("the plugin logged no event handling failure", () => {
    expect(server.logs()).not.toMatch(
      /pstack: (reconciliation|event subscription|event handling) failed/,
    );
  });
});
