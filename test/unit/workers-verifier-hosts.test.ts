import {
  after as afterAll,
  before as beforeAll,
  describe,
  test,
} from "node:test";
import { expect } from "expect";
import path from "node:path";
import { release } from "../../plugins/pstack/src/rpc.js";
import {
  registerRunTool,
  type RunHooks,
  type RunInput,
} from "../../plugins/pstack/src/run-state.ts";
import { errorMessage as message, must, text, toResult } from "./strict.ts";
import { toolContext, type ToolExecute } from "./recording-context.ts";
import { addFixtureRemote, remoteWorkerWorld } from "./workers-remote-host.ts";
import {
  type Fixture,
  fixture,
  git,
  spawnInput,
  world,
} from "./workers-world.ts";

const signal = new AbortController().signal;
const isExecute = (value: unknown): value is ToolExecute<RunInput> =>
  typeof value === "function";

const hooks = (extra: Partial<RunHooks> = {}): RunHooks => ({
  opened: () => Promise.resolve(),
  closed: () => Promise.resolve(),
  held: () => Promise.resolve([]),
  recordAutomation: () => Promise.resolve(),
  disarmAutomation: () => Promise.resolve(),
  schedule: () =>
    Promise.resolve({ content: "", metadata: { automationID: "aut_none" } }),
  auditWorkers: () => Promise.resolve({ descendants: [], unreachable: [] }),
  forget: () => undefined,
  ...extra,
});

const CHECK = "npm test";

const shellCheck = (id: string, exit: number, command = CHECK) => ({
  id: `msg_${id}`,
  type: "assistant",
  content: [
    {
      type: "tool",
      id,
      name: "shell",
      state: {
        status: "completed",
        input: { command },
        metadata: { exit, pstackVerifierHead: sha },
      },
    },
  ],
});

let fx: Fixture;
let sha: string;

await describe("a hosted verifier proves completion to the owner from its own host", async () => {
  beforeAll(async () => {
    fx = await fixture();
    sha = await addFixtureRemote(fx);
  });
  afterAll(async () => {
    await fx.dispose();
  });

  await test("only the host's own receipts for the verified placement, at the head it still holds, complete the run", async () => {
    const hostDirectory = path.join(fx.root, "verifier-worktree");
    await git(
      fx.project,
      "worktree",
      "add",
      "-q",
      "--detach",
      hostDirectory,
      sha,
    );
    const t = remoteWorkerWorld(fx, { sha }, {}, 300);
    const host = world(fx, { project: hostDirectory });
    const hostWorkers = host.workers();
    let tamper: ((reply: unknown) => unknown) | undefined;
    const rpc = t.host.client.rpc();
    Object.assign(rpc, {
      verifierReceipt: async (input: { sessionID: string; runID: string }) => {
        const reply = await hostWorkers.hostedReceipt(
          input.sessionID,
          input.runID,
          signal,
        );
        return tamper ? tamper(reply) : reply;
      },
    });
    t.host.client.rpc = () => rpc;

    await registerRunTool(
      host.ctx,
      host.store,
      hooks({
        hostedVerdict: (input, context) =>
          hostWorkers.recordHostedVerdict(input, context),
      }),
    );
    await registerRunTool(
      t.w.ctx,
      t.w.store,
      hooks({
        hostedVerdicts: (run, abort) => t.workers.hostedVerdicts(run, abort),
      }),
    );
    const tool = (world: typeof host) => {
      const execute: unknown = must(
        world.registered.find((entry) => entry.name === "run"),
      ).execute;
      if (!isExecute(execute)) throw new Error("no run tool");
      return execute;
    };
    const ownerRun = (input: RunInput) =>
      tool(t.w)(input, toolContext("ses_parent"));
    const verifierRun = (id: string, input: RunInput) =>
      tool(host)(input, toolContext(id));

    try {
      const run = await t.w.store.ensureRun("ses_parent");
      await t.w.store.updateRun(run.id, (current) => ({
        ...current,
        verify: { head: sha, check: CHECK, remote: true },
      }));

      // A run that requires a remote verifier never falls back to a local one.
      expect(
        await message(
          t.workers.spawn(
            spawnInput({ verifier: true, sha, worktree: true }),
            t.w.context,
          ),
        ),
      ).toContain("requires its verifier on a separate host");

      // A host that does not speak this release's protocol is refused at placement and leaves nothing behind.
      const identity = rpc.identity;
      rpc.identity = () =>
        Promise.resolve({
          ...release,
          workerProtocol: release.workerProtocol - 1,
          workerRules: "/srv/pkg/skills/poteto-mode/worker.md",
        });
      expect(
        await message(
          t.workers.spawn(
            spawnInput({ host: "box", ref: "main", sha, verifier: true }),
            t.w.context,
          ),
        ),
      ).toContain("same pstack version, upstream revision and worker protocol");
      expect(t.host.sessions.size).toBe(0);
      await toResult(
        t.workers.spawn(
          spawnInput({ host: "box", ref: "main", sha }),
          t.w.context,
        ),
      );
      rpc.identity = identity;

      const spawned = await toResult(
        t.workers.spawn(
          spawnInput({ host: "box", ref: "main", sha, verifier: true }),
          t.w.context,
        ),
      );
      const verifierID = text(spawned.metadata["sessionID"]);
      const placed = must(t.host.sessions.get(verifierID));
      expect(placed.metadata?.["pstack"]).toMatchObject({
        runID: run.id,
        remote: true,
        verifier: { head: sha, check: CHECK },
      });
      expect(await t.w.store.getWorker(run.id, verifierID)).toMatchObject({
        verifier: true,
        host: { name: "box" },
        sha,
      });

      // The host's session, as the host's own plugin sees it.
      host.sessions.set(verifierID, {
        id: verifierID,
        location: { directory: hostDirectory },
        metadata: placed.metadata,
      });
      host.transcripts[verifierID] = [
        shellCheck("check_green", 0),
        shellCheck("check_red", 1),
        shellCheck("check_other", 0, "echo ok"),
      ];
      const verdict = (extra: Partial<RunInput> = {}): RunInput => ({
        action: "verdict",
        patch: "0123456789abcdef0123",
        result: "PASS",
        evidence: "check_green",
        ...extra,
      });
      const refusal = (reason: string) =>
        `Run ${run.id} requires a passing verdict recorded by an independent verifier on a separate host at ${sha}. ${reason}`;
      const complete = () =>
        ownerRun({ action: "complete", reason: "verified" });

      // Nothing is on the host yet, and the owner cannot stand in for it.
      expect(await message(complete())).toContain(
        refusal("None is on file. The owner's own verdict does not count."),
      );
      await ownerRun(verdict({ head: sha, verifier: verifierID }));
      expect(await message(complete())).toContain("holds no current receipt");

      // The verifier cannot claim a check it did not finish, another head, or someone else's seat.
      for (const [extra, reason] of [
        [{ evidence: "check_red" }, "finished shell check"],
        [{ evidence: "never_ran" }, "finished shell check"],
        [{ evidence: "check_other" }, "did not match the required check"],
        [{ head: "f".repeat(40) }, "head of its own worktree"],
        [{ verifier: "ses_other" }, "records its own verdict"],
        [{ run: "run_other" }, "belongs to another run"],
      ] as const)
        expect(
          await message(verifierRun(verifierID, verdict(extra))),
        ).toContain(reason);
      expect(await t.w.store.listVerdicts(run.id)).toMatchObject([
        { sessionID: "ses_parent" },
      ]);

      // A reply that does not describe the verified placement is not accepted.
      await verifierRun(verifierID, verdict());
      tamper = (reply) =>
        JSON.parse(
          JSON.stringify(reply).replace(sha, "e".repeat(sha.length)),
        ) as unknown;
      expect(await message(complete())).toContain(
        "does not match the verified placement",
      );
      tamper = undefined;

      // A receipt stops counting once the host's worktree leaves the verified head.
      await git(
        hostDirectory,
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "drift",
      );
      expect(await message(complete())).toContain("holds no current receipt");
      expect(await message(verifierRun(verifierID, verdict()))).toContain(
        "not the head this verifier was assigned",
      );
      await git(hostDirectory, "reset", "-q", "--hard", sha);

      // Evidence for a command the owner no longer expects is stale.
      await ownerRun({
        action: "update",
        verify: { head: sha, check: "npm run verify", remote: true },
      });
      let queriedOldVerifier = false;
      tamper = (reply) => {
        queriedOldVerifier = true;
        return reply;
      };
      expect(await message(complete())).toContain(refusal("None is on file."));
      expect(queriedOldVerifier).toBe(false);
      tamper = undefined;
      await ownerRun({
        action: "update",
        verify: { head: sha, check: CHECK, remote: true },
      });

      // A later FAIL from the same verifier replaces its earlier PASS.
      await new Promise((resolve) => setTimeout(resolve, 2));
      await verifierRun(
        verifierID,
        verdict({ result: "FAIL", evidence: "check_red" }),
      );
      expect(await message(complete())).toContain(
        `a verifier recorded FAIL at ${sha}`,
      );

      await new Promise((resolve) => setTimeout(resolve, 2));
      await verifierRun(verifierID, verdict());
      expect(
        (await ownerRun({ action: "complete", reason: "verified" })).content,
      ).toContain("(complete: verified)");
    } finally {
      t.done();
      hostWorkers.dispose();
    }
  });
});
