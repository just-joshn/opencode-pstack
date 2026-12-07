import {
  after as afterAll,
  before as beforeAll,
  describe,
  test,
} from "node:test";
import { expect } from "expect";
import path from "node:path";
import { PACKAGE_ROOT } from "../paths.ts";
import {
  type Fixture,
  fixture,
  git,
  makeRepo,
  spawnInput,
  world,
  type WorldOptions,
} from "./workers-world.ts";
import {
  addFixtureRemote,
  BOX,
  type HostScript,
  PARENT_MODEL,
  remoteHost,
  remoteWorkerWorld,
  useRemoteHosts,
} from "./workers-remote-host.ts";
import {
  errorMessage as message,
  must,
  text,
  toResult,
  until,
} from "./strict.ts";

let fx: Fixture;
let sha: string;

await describe("remote host workers", async () => {
  beforeAll(async () => {
    fx = await fixture();
    sha = await addFixtureRemote(fx);
  });
  afterAll(async () => {
    await fx.dispose();
  });

  function hostWorld(
    script: Partial<HostScript> = {},
    options: WorldOptions = {},
  ) {
    const t = remoteWorkerWorld(fx, { sha, ...script }, options, 500);
    return {
      ...t,
      spawn: (extra: Record<string, unknown> = {}) =>
        t.workers.spawn(
          spawnInput({ host: "box", ref: "main", sha, ...extra }),
          t.w.context,
        ),
    };
  }

  await test("a remote worker is verified, placed on the host with the caller's model choice, and briefed with the host's own worker rules", async () => {
    const t = hostWorld({
      workerRules: "/srv/pkg/skills/poteto-mode/worker.md",
    });
    try {
      const rules = path.join(PACKAGE_ROOT, "skills", "poteto-mode");
      const result = await toResult(
        t.spawn({
          host: "auto",
          name: "remote-wt",
          prompt: `Read ${rules}/worker.md before anything else.\nUse ${rules}/other.md too`,
          agent: "general",
        }),
      );
      const sessionID = text(result.metadata["sessionID"]);
      expect(result.metadata).toMatchObject({
        status: "running",
        host: "box",
        hostVersion: "2.4.3",
        directory: t.host.directory,
        sha,
        model: "anthropic/claude-opus-5-5#high",
      });
      expect(String(result.metadata["branch"])).toBe(
        `pstack/${sessionID.slice(4)}`,
      );
      expect(result.content).toContain(
        `The worker is running on host box (OpenCode 2.4.3) in ${t.host.directory} at ${sha}`,
      );
      expect(t.host.prompts).toEqual([
        {
          sessionID,
          text: `Read /srv/pkg/skills/poteto-mode/worker.md before anything else.\nYou are a subagent spawned by another session.\nUse /srv/pkg/skills/poteto-mode/other.md too`,
        },
      ]);
      expect(t.host.sessions.get(sessionID)).toMatchObject({
        agent: "general",
        location: { directory: t.host.directory },
        metadata: {
          pstack: {
            parentID: "ses_parent",
            readOnly: false,
            directory: t.host.directory,
            remote: true,
            depth: 1,
          },
        },
      });
      expect(
        t.host.commands.some((c) =>
          c.startsWith("git switch --quiet -c 'pstack/"),
        ),
      ).toBe(true);
      expect(
        t.host.commands.some((c) =>
          c.includes(
            `git fetch --quiet --no-tags --no-write-fetch-head --refmap= -- 'origin' 'refs/heads/main:refs/pstack/placements/`,
          ),
        ),
      ).toBe(true);
      expect(
        t.host.commands.filter((c) => c.includes("update-ref -d")),
      ).toHaveLength(1);
      expect(t.host.sessions.size).toBe(1);
      const record = await t.w.store.workerForSession(sessionID);
      expect(record).toMatchObject({
        placement: "host",
        linked: false,
        host: { name: "box", url: "https://box.invalid" },
        state: "running",
        directory: t.host.directory,
        projectID: "prj_remote",
        ref: "refs/heads/main",
        sha,
        createdWorktree: true,
      });
      expect(t.host.state.streams).toBe(1);
    } finally {
      t.done();
    }
  });

  await test("a read-only remote worker stays on the detached HEAD the host gave it, and keeps the branch a host reports", async () => {
    const readOnly = hostWorld();
    try {
      await readOnly.spawn({ readOnly: true });
      expect(
        readOnly.host.commands.some((c) => c.startsWith("git switch")),
      ).toBe(false);
      expect(
        must([...readOnly.host.sessions.values()][0]).metadata,
      ).toMatchObject({
        pstack: { readOnly: true },
      });
    } finally {
      readOnly.done();
    }
    const branched = hostWorld({ branch: "feature" });
    try {
      const result = await toResult(branched.spawn());
      expect(result.metadata["branch"]).toBe("feature");
      expect(
        branched.host.commands.some((c) => c.startsWith("git switch")),
      ).toBe(false);
    } finally {
      branched.done();
    }
  });

  await test("a host catalog that is still loading is polled until it lists a model", async () => {
    const t = hostWorld({
      models: [
        {
          providerID: "anthropic",
          id: "claude-opus-5-5",
          name: "opus",
          type: "chat",
          capabilities: { tools: true },
          variants: [],
          enabled: true,
        },
      ],
    });
    t.host.state.loadingPolls = 1;
    try {
      const result = await toResult(
        t.spawn({
          model: "anthropic/claude-opus-5-5",
        }),
      );
      expect(result.metadata["model"]).toBe("anthropic/claude-opus-5-5");
      expect(t.host.calls.filter((c) => c === "model.list")).toHaveLength(2);
    } finally {
      t.done();
    }
  });

  await test("the host's own agent model is used when the spawn names no role or model, and the caller's model when the agent has none", async () => {
    const agentModel = {
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "high",
    };
    const carried = hostWorld({ agentModel });
    try {
      const result = await toResult(carried.spawn());
      expect(result.metadata["model"]).toBe("anthropic/claude-opus-5-5#high");
    } finally {
      carried.done();
    }
    const inherited = hostWorld(
      {},
      {
        parentModel: {
          providerID: "anthropic",
          id: "claude-opus-5-5",
          variant: "low",
        },
      },
    );
    try {
      const result = await toResult(inherited.spawn());
      expect(result.metadata["model"]).toBe("anthropic/claude-opus-5-5#low");
    } finally {
      inherited.done();
    }
  });

  await test("a remote placement needs a configured host, a pushed ref and the full expected SHA", async () => {
    const none = world(fx);
    expect(
      await message(
        none
          .workers()
          .spawn(spawnInput({ host: "box", ref: "main", sha }), none.context),
      ),
    ).toContain("No remote OpenCode host is configured");

    const t = hostWorld();
    try {
      expect(await message(t.spawn({ host: "nope" }))).toContain(
        "No host named nope. Configured: box.",
      );
      for (const extra of [
        { ref: undefined },
        { ref: "" },
        { sha: undefined },
        { sha: "abc123" },
        { sha: "" },
      ])
        expect(await message(t.spawn(extra))).toContain(
          "needs a pushed ref and the full expected commit SHA",
        );
      expect(await message(t.spawn({ ref: "bad..name" }))).toContain(
        "not a valid Git ref",
      );
      expect(t.host.calls).toEqual([]);
    } finally {
      t.done();
    }
  });

  await test("the push remote comes from the branch, then the default, then the only remote, and anything else blocks the placement", async () => {
    const repo = await makeRepo(fx.root, "push-remote");
    const head = await git(repo, "rev-parse", "HEAD");
    const host = remoteHost({
      sha: head,
      fetchRemotes: "up\thttps://example.invalid/org/up (fetch)\n",
    });
    const w = world(fx, {
      hosts: [BOX],
      project: repo,
      parentModel: PARENT_MODEL,
    });
    const spy = useRemoteHosts({ [BOX.url]: host });
    const workers = w.workers({ watchTimeout: 500 });
    const run = (extra: Record<string, unknown> = {}) =>
      workers.spawn(
        spawnInput({ host: "box", ref: "main", sha: head, ...extra }),
        w.context,
      );
    try {
      expect(await message(run())).toContain(
        "Configure a Git push remote for the requested ref",
      );
      await git(repo, "remote", "add", "up", "git@example.invalid:org/up.git");
      expect(await message(run())).toBeDefined();
      const first = await toResult(run());
      expect(first.metadata["host"]).toBe("box");

      await git(
        repo,
        "remote",
        "add",
        "second",
        "https://example.invalid/org/second",
      );
      expect(await message(run())).toContain(
        "Configure a Git push remote for the requested ref",
      );

      await git(repo, "config", "remote.pushDefault", "up");
      expect(await message(run())).toBe("");
      await git(repo, "config", "branch.main.pushRemote", "second");
      expect(await message(run())).toContain("no fetch remote matching");

      await git(repo, "config", "branch.main.pushRemote", ".");
      expect(await message(run())).toContain("Configure a Git push remote");
      await git(repo, "config", "branch.main.pushRemote", "ghost");
      expect(await message(run())).toContain(
        "Could not resolve the configured Git push remote",
      );
      await git(repo, "config", "--unset", "branch.main.pushRemote");
      await git(repo, "config", "--unset", "remote.pushDefault");
      await git(repo, "config", "branch.main.remote", "up");
      expect(await message(run())).toBe("");
      expect(await message(run({ ref: "refs/heads/main" }))).toBe("");
    } finally {
      workers.dispose();
      spy.mock.restore();
    }
  });

  await test("a remote's identity is compared across URL forms, so ssh, https, file and path remotes of one repository match", async () => {
    const repo = await makeRepo(fx.root, "url-forms");
    const head = await git(repo, "rev-parse", "HEAD");
    const forms = [
      ["git@Example.invalid:org/repo.git", "https://example.invalid/org/repo/"],
      ["ssh://git@example.invalid/org/repo.git", "example.invalid:org/repo"],
      [`file://${repo}.git`, repo],
      [repo, `file://${repo}`],
      ["HTTPS://EXAMPLE.invalid/org/repo.git", "git@example.invalid:org/repo"],
    ] as const;
    for (const [push, fetchURL] of forms) {
      await git(repo, "remote", "remove", "origin").catch(() => undefined);
      await git(repo, "remote", "add", "origin", push);
      const host = remoteHost({
        sha: head,
        fetchRemotes: `origin\t${fetchURL} (fetch)\n`,
      });
      const w = world(fx, {
        hosts: [BOX],
        project: repo,
        parentModel: PARENT_MODEL,
      });
      const spy = useRemoteHosts({ [BOX.url]: host });
      const workers = w.workers({ watchTimeout: 500 });
      try {
        const error = await message(
          workers.spawn(
            spawnInput({ host: "box", ref: "main", sha: head }),
            w.context,
          ),
        );
        expect({ push, fetchURL, error }).toEqual({
          push,
          fetchURL,
          error: "",
        });
      } finally {
        workers.dispose();
        spy.mock.restore();
      }
    }
    const mismatch = remoteHost({
      sha: head,
      fetchRemotes:
        "origin\thttps://example.invalid/org/other.git (fetch)\nnoise line\n",
    });
    const w = world(fx, {
      hosts: [BOX],
      project: repo,
      parentModel: PARENT_MODEL,
    });
    const spy = useRemoteHosts({ [BOX.url]: mismatch });
    try {
      expect(
        await message(
          w
            .workers()
            .spawn(
              spawnInput({ host: "box", ref: "main", sha: head }),
              w.context,
            ),
        ),
      ).toContain("no fetch remote matching the caller's push repository");
    } finally {
      spy.mock.restore();
    }
  });

  const failures: [string, Partial<HostScript>, string[], string][] = [
    [
      "a host on another OpenCode version",
      { version: "9.9.9" },
      [],
      "the host must run the same OpenCode version",
    ],
    [
      "a host that cannot confirm the checkout",
      {},
      ["shell:git rev-parse"],
      "remote Git verification failed",
    ],
    [
      "a host loading a different pstack release",
      {},
      ["identity-mismatch"],
      "must load the same pstack version",
    ],
    [
      "a fetch that lands on another commit",
      { fetchedSha: "b".repeat(40) },
      [],
      "is at " + "b".repeat(40),
    ],
    [
      "a worktree whose HEAD moved",
      { headSha: "c".repeat(40) },
      [],
      "the worker's HEAD is " + "c".repeat(40),
    ],
    [
      "a primary agent on the host",
      { agentMode: "primary" },
      [],
      "general cannot run as a subagent",
    ],
    [
      "a host with no usable model",
      {
        models: [
          {
            providerID: "x",
            id: "y",
            name: "y",
            type: "chat",
            capabilities: { tools: true },
            variants: [],
            enabled: true,
          },
        ],
      },
      [],
      "no confirmed worker model and variant at the host location",
    ],
    [
      "a host that forgets the model it was given",
      {},
      ["forget-model"],
      "did not retain the worker's verified location and model",
    ],
  ];
  for (const [title, script, fail, expected] of failures)
    await test(`${title} fails the placement, removes the worker and everything it made on the host`, async () => {
      const t = hostWorld({
        agentModel: {
          providerID: "anthropic",
          id: "claude-opus-5-5",
          variant: "high",
        },
        ...script,
      });
      try {
        t.host.fail(...fail);
        const error = await message(t.spawn());
        expect(error).toContain(
          `BLOCKED: Host box could not start the worker: `,
        );
        expect(error).toContain(expected);
        const [record] = await t.w.store.listWorkers(
          must(await t.w.store.runForSession(t.w.ctx, "ses_parent")).id,
        );
        if (t.host.calls.includes("worktree.create"))
          expect(record).toMatchObject({
            state: "removed",
            reason: "the host could not start it",
          });
        else expect(record).toBeUndefined();
        expect(t.host.prompts).toEqual([]);
        expect([...t.host.sessions.keys()]).toEqual([]);
        if (t.host.calls.includes("worktree.create"))
          expect(t.host.calls).toContain("worktree.remove");
      } finally {
        t.done();
      }
    });

  await test("a remote worker is recorded under its own checkout name before the host is asked to create it", async () => {
    const t = hostWorld();
    try {
      const run = await t.w.store.ensureRun("ses_parent");
      const { create } = t.host.client.worktree;
      let recorded: unknown[] = [];
      t.host.client.worktree.create = async (input) => {
        recorded = await t.w.store.listWorkers(run.id);
        return create(input);
      };
      const result = await toResult(t.spawn({ name: "Remote WT" }));
      const sessionID = text(result.metadata["sessionID"]);
      expect(recorded).toMatchObject([
        {
          id: sessionID,
          state: "pending",
          projectID: "prj_remote",
          createdWorktree: true,
          host: { name: "box" },
        },
      ]);
      expect(recorded[0]).not.toHaveProperty("directory");
      expect(t.host.state.worktreeRequests).toMatchObject([
        {
          name: `remote-wt-${sessionID.slice(-14).toLowerCase()}`,
          branch: sha,
        },
      ]);
    } finally {
      t.done();
    }
  });

  await test("a host that created the checkout but never replied still has it removed by the worker's name", async () => {
    const t = hostWorld();
    try {
      t.host.fail("worktree.reply-lost");
      expect(await message(t.spawn())).toContain("reply lost");
      const [record] = await t.w.store.listWorkers(
        must(await t.w.store.runForSession(t.w.ctx, "ses_parent")).id,
      );
      expect(record).toMatchObject({
        state: "removed",
        reason: "the host could not start it",
      });
      expect(t.host.state.worktreesRemoved).toEqual([
        `${t.host.directory}/pstack-${must(record).id.slice(-14).toLowerCase()}`,
      ]);
    } finally {
      t.done();
    }
  });

  await test("a cleanup that also fails is appended to the placement error instead of replacing it", async () => {
    const t = hostWorld({ version: "9.9.9" });
    try {
      t.host.fail("session.remove");
      const error = await message(t.spawn());
      expect(error).toContain("the host must run the same OpenCode version");
      expect(error).toContain("session.remove failed");
    } finally {
      t.done();
    }
    const late = hostWorld({ headSha: "d".repeat(40) });
    try {
      late.host.fail("worktree.remove");
      const error = await message(late.spawn());
      expect(error).toContain("the worker's HEAD is");
      expect(error).toContain("worktree.remove failed");
    } finally {
      late.done();
    }
  });

  await test("a remote spawn the caller cancels, or whose run closes, never briefs the worker", async () => {
    const cancelled = hostWorld();
    try {
      cancelled.w.controller.abort(new Error("caller cancelled"));
      expect(await message(cancelled.spawn())).toContain("caller cancelled");
      expect(cancelled.host.prompts).toEqual([]);
    } finally {
      cancelled.done();
    }

    const closing = hostWorld();
    try {
      closing.host.state.onControl = undefined;
      const run = await closing.w.store.ensureRun("ses_parent");
      await closing.w.store.updateRun(run.id, (current) => ({
        ...current,
        status: "held",
      }));
      expect(await message(closing.spawn())).toContain(`Run ${run.id} is held`);
      expect(closing.host.calls).toEqual([]);
    } finally {
      closing.done();
    }
  });

  await test("a worker's finished rounds on the host reach its parent once, even when the stream repeats them or fails and reconnects", async () => {
    const t = hostWorld();
    try {
      const result = await toResult(t.spawn());
      const sessionID = text(result.metadata["sessionID"]);
      const runID = text(result.metadata["runID"]);
      const event = (type: string, id: string, who = sessionID) => ({
        id,
        created: 1_796_000_000_500,
        type,
        data: { sessionID: who },
      });
      t.host.messages.set(sessionID, [
        { id: "msg_remote_user_1", type: "user" },
        {
          id: "msg_r",
          type: "assistant",
          content: [{ type: "text", text: "remote report" }],
        },
        {
          id: "idle_remote_1",
          type: "idle",
          time: { created: 1_796_000_000_000 },
          outcome: "succeeded",
        },
      ]);
      t.host.push(
        event("session.execution.succeeded", "evt_other", "ses_else"),
      );
      t.host.push(event("session.execution.succeeded", "evt_1"));
      t.host.push(event("session.execution.succeeded", "evt_1_again"));
      await until(
        async () =>
          (await t.w.store.getWorker(runID, sessionID))?.relayed?.includes(
            "idle_remote_1",
          ) === true,
      );
      const relayed = t.w.log.synthetic.filter((entry) =>
        entry.text.includes("remote report"),
      );
      expect(relayed).toHaveLength(1);
      expect(must(relayed[0]).sessionID).toBe("ses_parent");
      expect(must(relayed[0]).text).toContain(
        `<pstack-worker-result session="${sessionID}" host="box" state="idle">`,
      );
      expect(await t.w.store.getWorker(runID, sessionID)).toMatchObject({
        state: "idle",
        relayed: ["idle_remote_1"],
      });
    } finally {
      t.done();
    }
  });
});
