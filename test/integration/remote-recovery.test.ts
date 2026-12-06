import { after, before, describe, test } from "node:test";
import path from "node:path";
import { expect } from "expect";
import {
  at,
  call,
  eventually,
  PACKAGE_ROOT,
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

await describe("remote worker recovery", async () => {
  let host: Server;
  let owner: Server;
  let stopHost: (() => Promise<void>) | undefined;
  let stopOwner: (() => Promise<void>) | undefined;
  let head: string;

  before(async () => {
    host = await startServer();
    stopHost = () => host.stop();
    const remote = path.join(host.root, "shared.git");
    await run(
      "git",
      ["init", "--bare", "--initial-branch=main", remote],
      host.project,
      host.env,
    );
    await run(
      "git",
      ["remote", "add", "origin", remote],
      host.project,
      host.env,
    );
    await run("git", ["push", "-u", "origin", "main"], host.project, host.env);
    head = await run("git", ["rev-parse", "HEAD"], host.project, host.env);
    owner = await startServer({
      clone: remote,
      plugin: {
        package: PACKAGE_ROOT,
        options: {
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
    });
    stopOwner = () => owner.stop();
  });

  after(async () => {
    await Promise.all([stopOwner?.(), stopHost?.()]);
  });

  async function remoteWorker(title: string) {
    const { id: ownerID } = await owner.client.session.create({
      ...at(owner),
      title,
    });
    await promptAndWait(
      owner,
      ownerID,
      call("pstack_spawn", {
        agent: "general",
        description: title,
        host: "box",
        ref: "main",
        sha: head,
        model: "scripted/tiered#high",
        prompt: "REPLY first report",
      }),
    );
    const [spawn] = await toolCalls(owner, ownerID, "pstack_spawn");
    if (!spawn) throw new Error("Expected a spawn response.");
    if (spawn.state.status !== "completed") throw new Error(resultText(spawn));
    const workerID = spawn.state.metadata?.["sessionID"];
    if (typeof workerID !== "string")
      throw new Error("Expected a hosted session ID.");
    await settle(host, [workerID]);
    return { ownerID, workerID };
  }

  for (const outage of ["server restart", "location eviction"] as const) {
    await test(`replays a worker result once after ${outage}`, async () => {
      const { ownerID, workerID } = await remoteWorker(outage);
      if (outage === "server restart") {
        await owner.kill();
      } else {
        await owner.client.debug.location.evict(at(owner));
        expect(await owner.client.debug.location.list()).not.toContainEqual(
          expect.objectContaining({ directory: owner.project }),
        );
      }
      const marker = "remote-work-finished-offline";
      await promptAndWait(host, workerID, `REPLY ${marker}`);
      if (outage === "server restart") owner = await owner.restart();
      const read = () =>
        texts(owner, ownerID).then((messages) =>
          messages.filter(
            (message) =>
              message.type !== "assistant" &&
              message.text.includes("<pstack-worker-result") &&
              message.text.includes(marker),
          ),
        );
      await eventually(async () => {
        await pstackStatus(owner, ownerID);
        const reports = await read();
        return reports.length > 0 ? reports : undefined;
      });
      owner = await owner.restart();
      await eventually(() => pstackStatus(owner, ownerID));
      await settle(owner, [ownerID]);
      expect(await read()).toHaveLength(1);
    });
  }

  await test("a verifier on a separate OpenCode server supplies the required verdict after owner restart", async () => {
    const { id: ownerID } = await owner.client.session.create(at(owner));
    const check = "git rev-parse --verify HEAD";
    const runCall = (input: Record<string, unknown>) =>
      promptAndWait(owner, ownerID, call("pstack_run", input));
    await runCall({ action: "start", verify: { head, check, remote: true } });
    const complete = {
      action: "complete",
      reason: "Verifier confirmed the checkout.",
    };
    await promptAndWait(
      owner,
      ownerID,
      call("pstack_spawn", {
        agent: "general",
        description: "Hosted verifier",
        verifier: true,
        host: "box",
        ref: "main",
        sha: head,
        model: "scripted/tiered#high",
        prompt: call("shell", { command: check }),
      }),
    );
    const [spawn] = await toolCalls(owner, ownerID, "pstack_spawn");
    if (spawn?.state.status !== "completed")
      throw new Error(spawn ? resultText(spawn) : "Expected a hosted spawn.");
    const workerID = spawn.state.metadata?.["sessionID"];
    if (typeof workerID !== "string")
      throw new Error("Expected a hosted verifier ID.");
    await settle(host, [workerID]);
    const shell = (await toolCalls(host, workerID, "shell")).findLast(
      (part) => part.state.status === "completed",
    );
    if (!shell) throw new Error("Expected a hosted shell receipt.");
    await runCall(complete);
    expect((await pstackStatus(owner, ownerID)).run?.status).toBe("active");
    await promptAndWait(
      host,
      workerID,
      call("pstack_run", {
        action: "verdict",
        head,
        patch: "fixture patch",
        result: "PASS",
        evidence: shell.id,
      }),
    );
    const verdict = (await toolCalls(host, workerID, "pstack_run")).at(-1);
    expect(verdict && resultText(verdict)).toContain("on this host");
    owner = await owner.restart();
    await runCall(complete);
    expect(
      (await toolCalls(owner, ownerID, "pstack_run")).at(-1)?.state.status,
    ).toBe("completed");
  });

  await test("hold reports an unreachable worker as unconfirmed", async () => {
    const { ownerID, workerID } = await remoteWorker("unreachable during hold");
    await host.kill();
    await promptAndWait(
      owner,
      ownerID,
      call("pstack_run", {
        action: "hold",
        reason: "operator stopped the run",
      }),
    );
    const [hold] = await toolCalls(owner, ownerID, "pstack_run");
    if (!hold) throw new Error("Expected a hold response.");
    const status = await pstackStatus(owner, ownerID);
    expect(status.run?.status).toBe("held");
    expect(resultText(hold)).toContain(
      "Could not confirm the stop for these workers:",
    );
    expect(resultText(hold)).toContain(workerID);
  });
});
