import {
  after as afterAll,
  before as beforeAll,
  describe,
  test,
} from "node:test";
import { expect } from "expect";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { RoleAgents } from "../../plugins/pstack/src/role-agents.ts";
import {
  commitAll,
  CATALOG,
  type Fixture,
  finished,
  fixture,
  git,
  makeRepo,
  spawnInput,
  world,
  type World,
} from "./workers-world.ts";
import {
  asRecord,
  errorMessage as message,
  io,
  must,
  records,
  stub,
  text,
  toResult,
} from "./strict.ts";

let fx: Fixture;

await describe("workers spawn", async () => {
  beforeAll(async () => {
    fx = await fixture();
  });
  afterAll(async () => {
    await fx.dispose();
  });

  const readOnly = (extra: Record<string, unknown> = {}) =>
    spawnInput({ readOnly: true, ...extra });

  await test("a read-only worker starts in a child of the caller with the role's model, denied tools and a recorded run", async () => {
    const w = world(fx, {
      parentModel: { providerID: "openai", id: "gpt-6-terra" },
    });
    const result = await toResult(
      w
        .workers()
        .spawn(
          readOnly({ role: "swarm workers", stuckAfter: "1.5 hours" }),
          w.context,
        ),
    );
    const child = must(w.log.created[0]);
    expect(child).toMatchObject({
      parentID: "ses_parent",
      title: "worker",
      agent: "general",
      model: {
        providerID: "anthropic",
        id: "claude-opus-5-5-fast",
        variant: "high",
      },
      metadata: {
        pstack: { parentID: "ses_parent", readOnly: true },
      },
    });
    const permissions = records(child["permissions"]);
    expect(permissions[0]).toEqual({
      action: "shell",
      resource: "*",
      effect: "ask",
    });
    expect(permissions).toContainEqual({
      action: "question",
      resource: "*",
      effect: "deny",
    });
    expect(
      permissions.filter((rule) => rule["effect"] === "deny").length,
    ).toBeGreaterThan(2);
    expect(w.log.tools).toEqual([
      {
        name: "subagent",
        input: {
          agent: "general",
          description: "worker",
          prompt: expect.stringMatching(
            /^Read .+\/worker\.md before anything else\.\nYou are a subagent spawned by another session\.\ndo the task$/,
          ),
          sessionID: child["id"],
        },
      },
    ]);
    expect(result.metadata).toMatchObject({
      status: "running",
      model: "anthropic/claude-opus-5-5-fast#high",
    });
    expect(result.content).toContain(
      "Model: anthropic/claude-opus-5-5-fast#high (from default: claude-opus-5-5-high-fast)",
    );
    const record = await w.store.workerForSession(text(child["id"]));
    expect(record).toMatchObject({
      placement: "here",
      linked: true,
      readOnly: true,
      role: "swarm workers",
      state: "running",
      stuckAfter: "1.5 hours",
      model: "anthropic/claude-opus-5-5-fast#high",
    });
    expect(record?.deadline).toBeGreaterThan(Date.now());
  });

  await test("a kickoff that already starts with the worker rules line gets it replaced, not doubled", async () => {
    const w = world(fx);
    await w.workers().spawn(
      readOnly({
        prompt:
          "Read /somewhere/else/worker.md before anything else.\nthe real task",
      }),
      w.context,
    );
    const prompt = text(must(w.log.tools[0]).input["prompt"]).split("\n");
    expect(prompt).toHaveLength(3);
    expect(prompt[2]).toBe("the real task");
    expect(prompt[0]).not.toContain("/somewhere/else");
  });

  await test("a spawn is refused for a held caller, a closed owner run, a foreign run and an unusable stuckAfter", async () => {
    const held = world(fx, {
      callerMetadata: {
        pstack: {
          parentID: "ses_boss",
          runID: "run_boss",
          remote: true,
          held: true,
        },
      },
    });
    await held.store.putWorkerHold("ses_parent", true);
    expect(
      await message(held.workers().spawn(readOnly(), held.context)),
    ).toContain("The worker is held");

    const w = world(fx);
    for (const stuckAfter of ["soon", "0 minutes", "40 fortnights", "1e9 days"])
      expect(
        await message(w.workers().spawn(readOnly({ stuckAfter }), w.context)),
      ).toContain("stuckAfter must be a positive duration");
    expect(w.log.created).toEqual([]);

    const run = await w.store.ensureRun("ses_parent");
    expect(
      await message(
        w.workers().spawn(readOnly({ run: "run_other" }), w.context),
      ),
    ).toContain("is not part of pstack run run_other");
    expect(
      await message(
        w
          .workers()
          .spawn(readOnly({ run: "run_other", sessionID: "ses_x" }), w.context),
      ),
    ).toContain("ses_x is not a worker of the current session");

    await w.store.updateRun(run.id, (current) => ({
      ...current,
      status: "paused",
    }));
    expect(await message(w.workers().spawn(readOnly(), w.context))).toContain(
      `Run ${run.id} is paused`,
    );
    expect(w.log.created).toEqual([]);

    await w.store.updateRun(run.id, (current) => ({
      ...current,
      status: "complete",
    }));
    const result = await toResult(w.workers().spawn(readOnly(), w.context));
    expect(result.metadata["runID"]).not.toBe(run.id);
  });

  await test("a nested spawn from a mirrored host run is bounded by the subagent depth, and joins the owner's run", async () => {
    const marker = {
      pstack: {
        parentID: "ses_owner",
        ownerID: "ses_owner",
        runID: "run_remote_1",
        remote: true,
        depth: 1,
      },
    };
    const shallow = world(fx, { callerMetadata: marker, subagentDepth: 1 });
    expect(
      await message(shallow.workers().spawn(readOnly(), shallow.context)),
    ).toContain("Subagent depth limit reached (1)");
    expect(shallow.log.created).toEqual([]);

    const deep = world(fx, { callerMetadata: marker, subagentDepth: 2 });
    const result = await toResult(
      deep.workers().spawn(readOnly(), deep.context),
    );
    expect(result.metadata["runID"]).toBe("run_remote_1");
    expect(await deep.store.getRun("run_remote_1")).toMatchObject({
      mirrored: true,
      sessionID: "ses_owner",
    });
  });

  await test("only one placement can be requested, and a follow-up never takes one", async () => {
    const w = world(fx);
    for (const extra of [
      { host: "box", worktree: true },
      { directory: "/x", worktree: true },
      { host: "box", directory: "/x" },
    ])
      expect(
        await message(w.workers().spawn(spawnInput(extra), w.context)),
      ).toContain("Choose one placement");
    expect(
      await message(
        w
          .workers()
          .spawn(spawnInput({ sessionID: "ses_a", worktree: true }), w.context),
      ),
    ).toContain("Omit host, directory and worktree with sessionID");
    expect(
      await message(
        w.workers().spawn(spawnInput({ sessionID: "ses_unknown" }), w.context),
      ),
    ).toContain("ses_unknown is not a worker of the current session");
  });

  await test("a model that was already rejected is excluded from the run, and the fallback never repeats it", async () => {
    const w = world(fx);
    const rejected = "anthropic/claude-opus-5-5-fast#high";
    const result = await toResult(
      w
        .workers()
        .spawn(
          readOnly({ role: "swarm workers", exclude: [rejected] }),
          w.context,
        ),
    );
    expect(result.metadata["model"]).not.toBe(rejected);
    expect(result.metadata["model"]).toContain("anthropic/");
    const run = await w.store.runForSession(w.ctx, "ses_parent");
    expect(run?.rejectedModels).toContain(rejected);
    expect(must(w.log.created[0])["model"]).not.toEqual({
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "high",
    });

    const again = await message(
      w.workers().spawn(readOnly({ model: rejected }), w.context),
    );
    expect(again).toContain("was already rejected in this run");
  });

  await test("a primary agent cannot be started as a worker, and a failed native start removes the child it created", async () => {
    const primary = world(fx);
    expect(
      await message(
        primary.workers().spawn(readOnly({ agent: "build" }), primary.context),
      ),
    ).toContain("build cannot run as a subagent");
    expect(primary.log.created).toEqual([]);

    const w = world(fx);
    const refusal = new Error("subagent refused");
    w.hooks.toolCall = () => Effect.fail(refusal);
    await expect(
      w.workers().spawn(readOnly(), w.context),
    ).rejects.toBeDefined();
    const child = text(must(w.log.created[0])["id"]);
    expect(w.log.removed).toEqual([child]);
    expect(await w.store.workerForSession(child)).toMatchObject({
      state: "removed",
      reason: "the native subagent could not start",
    });
  });

  await test("the arena judge is read-only and must come from a vendor other than the caller's", async () => {
    const same = world(fx, {
      parentModel: {
        providerID: "anthropic",
        id: "claude-opus-5-5",
        variant: "high",
      },
    });
    expect(
      await message(
        same
          .workers()
          .spawn(
            spawnInput({ role: "arena cross-judge pool", seat: 1 }),
            same.context,
          ),
      ),
    ).toContain("different model vendor");

    const unknown = world(fx);
    expect(
      await message(
        unknown
          .workers()
          .spawn(
            spawnInput({ role: "arena cross-judge pool", seat: 1 }),
            unknown.context,
          ),
      ),
    ).toContain("different model vendor");

    const other = world(fx, {
      parentModel: {
        providerID: "anthropic",
        id: "claude-opus-5-5",
        variant: "high",
      },
    });
    const result = await toResult(
      other
        .workers()
        .spawn(
          spawnInput({ role: "arena cross-judge pool", seat: 2 }),
          other.context,
        ),
    );
    expect(result.metadata["model"]).toBe("google/gemini-4-neon#xhigh");
    expect(
      await other.store.workerForSession(
        text(must(other.log.created[0])["id"]),
      ),
    ).toMatchObject({
      readOnly: true,
      role: "arena cross-judge pool",
      seat: 2,
    });
    expect(must(other.log.created[0])["permissions"]).toContainEqual({
      action: "question",
      resource: "*",
      effect: "deny",
    });
    expect(
      asRecord(asRecord(must(other.log.created[0])["metadata"])["pstack"])[
        "readOnly"
      ],
    ).toBe(true);
  });

  await test("a worker that inherits the parent's model fails when that model is missing at the worker's location", async () => {
    const parentModel = {
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "high",
    };
    const available = world(fx, { parentModel });
    const ok = await toResult(
      available
        .workers()
        .spawn(readOnly({ model: "inherit-parent" }), available.context),
    );
    expect(ok.content).toContain(
      "no fixed model, so the child inherits the parent's model",
    );
    expect(must(available.log.created[0])["model"]).toEqual(parentModel);

    const missingModel = world(fx, {
      parentModel: { providerID: "anthropic", id: "claude-gone" },
      catalog: CATALOG,
    });
    expect(
      await message(
        missingModel
          .workers()
          .spawn(readOnly({ model: "inherit-parent" }), missingModel.context),
      ),
    ).toContain("is not available at the worker's location");

    const missingVariant = world(fx, {
      parentModel: {
        providerID: "anthropic",
        id: "claude-opus-5-5",
        variant: "turbo",
      },
    });
    expect(
      await message(
        missingVariant
          .workers()
          .spawn(readOnly({ model: "inherit-parent" }), missingVariant.context),
      ),
    ).toContain("is not available at the worker's location");
  });

  await test("a resolution error that is not about the model reaches the caller unchanged", async () => {
    const w = world(fx);
    const failure = new Error("catalog backend down");
    Object.assign(w.ctx.model, {
      list: io(() => {
        throw failure;
      }),
    });
    await expect(w.workers().spawn(readOnly(), w.context)).rejects.toBe(
      failure,
    );
  });

  const stubRoleAgents = (
    variants: Record<string, unknown>,
    refreshed?: () => void,
  ) =>
    stub<RoleAgents>(
      {
        get: (id: string) => variants[id],
        refresh: io(() => {
          refreshed?.();
        }),
      },
      ["get", "refresh"],
    );

  await test("a role worker runs as the role's native agent variant when that variant carries the resolved model", async () => {
    const model = {
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "high",
    };
    const w = world(fx, {
      agents: {
        "general-swarm-workers": {
          id: "general-swarm-workers",
          mode: "subagent",
          hidden: true,
          model,
        },
      },
    });
    const roleAgents = stubRoleAgents({ "general-swarm-workers": { model } });
    const result = await toResult(
      w
        .workers({ roleAgents })
        .spawn(readOnly({ role: "swarm workers" }), w.context),
    );
    expect(w.log.created[0]).toMatchObject({ agent: "general-swarm-workers" });
    expect(must(w.log.created[0])["model"]).toBeUndefined();
    expect(must(w.log.tools[0]).input["agent"]).toBe("general-swarm-workers");
    expect(result.metadata["model"]).toBe(
      "anthropic/claude-opus-5-5-fast#high",
    );
    const record = await w.store.workerForSession(
      text(must(w.log.created[0])["id"]),
    );
    expect(record?.agent).toBe("general");
  });

  await test("a stale role variant is refreshed once, and a variant that still lacks the model fails the spawn", async () => {
    const model = {
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "high",
    };
    let refreshes = 0;
    const variants: Record<string, unknown> = {};
    const w = world(fx, {
      agents: {
        "general-swarm-workers": {
          id: "general-swarm-workers",
          mode: "subagent",
          model,
        },
      },
    });
    const stale = stubRoleAgents(variants, () => {
      refreshes++;
      variants["general-swarm-workers"] = { model };
    });
    await w
      .workers({ roleAgents: stale })
      .spawn(readOnly({ role: "swarm workers" }), w.context);
    expect(refreshes).toBe(1);
    expect(w.log.created[0]).toMatchObject({ agent: "general-swarm-workers" });

    const broken = world(fx);
    const never = stubRoleAgents({}, () => {
      refreshes++;
    });
    expect(
      await message(
        broken
          .workers({ roleAgents: never })
          .spawn(readOnly({ role: "swarm workers" }), broken.context),
      ),
    ).toContain(
      "general-swarm-workers agent does not carry anthropic/claude-opus-5-5-fast#high",
    );
    expect(refreshes).toBe(2);
    expect(broken.log.created).toEqual([]);
  });

  await test("a base agent that cannot be read fails the spawn instead of skipping the profile check", async () => {
    const model = {
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "high",
    };
    const w = world(fx, {
      agents: {
        "general-swarm-workers": {
          id: "general-swarm-workers",
          mode: "subagent",
          hidden: true,
          model,
        },
      },
    });
    delete w.agents["general"];
    const roleAgents = stubRoleAgents({ "general-swarm-workers": { model } });
    expect(
      await message(
        w
          .workers({ roleAgents })
          .spawn(readOnly({ role: "swarm workers" }), w.context),
      ),
    ).toContain("Agent not found: general");
    expect(w.log.created).toEqual([]);
  });

  await test("a Git that cannot run is reported as such, not as a missing checkout", async () => {
    const w = world(fx);
    const savedPath = process.env["PATH"];
    process.env["PATH"] = "";
    let failure;
    try {
      failure = await message(w.workers().spawn(spawnInput(), w.context));
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
    expect(failure).toContain("ENOENT");
    expect(failure).not.toContain("needs a Git checkout");
    expect(w.log.created).toEqual([]);
  });

  await test("a base agent configured beyond the bundled profile keeps its rules, and the role's model goes on the session", async () => {
    const model = {
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "high",
    };
    const w = world(fx, {
      agents: {
        general: {
          id: "general",
          mode: "subagent",
          prompt: "operator override",
          permission: { b: 1, a: [{ y: 1 }] },
        },
        "general-swarm-workers": {
          id: "general-swarm-workers",
          mode: "subagent",
          hidden: true,
          model,
          prompt: "bundled",
          permission: { a: [{ y: 1 }], b: 1 },
        },
      },
    });
    const roleAgents = stubRoleAgents({ "general-swarm-workers": { model } });
    const result = await toResult(
      w
        .workers({ roleAgents })
        .spawn(readOnly({ role: "swarm workers" }), w.context),
    );
    expect(w.log.created[0]).toMatchObject({ agent: "general", model });
    expect(result.content).toContain(
      "general is configured beyond the bundled profile, so the role's model is set on the session",
    );

    const same = world(fx, {
      agents: {
        general: {
          id: "general",
          mode: "subagent",
          permission: { b: 1, a: [{ y: 1, x: 2 }] },
        },
        "general-swarm-workers": {
          id: "general-swarm-workers",
          mode: "subagent",
          hidden: true,
          model,
          description: "other",
          name: "n",
          permission: { a: [{ x: 2, y: 1 }], b: 1 },
        },
      },
    });
    await same
      .workers({ roleAgents })
      .spawn(readOnly({ role: "swarm workers" }), same.context);
    expect(same.log.created[0]).toMatchObject({
      agent: "general-swarm-workers",
    });
  });

  await test("panel seats, job levels and an explicit model each choose their own agent", async () => {
    const model = {
      providerID: "google",
      id: "gemini-4-neon",
      variant: "xhigh",
    };
    const w = world(fx, {
      agents: {
        "poteto-agent-arena-runners-3": { id: "x", mode: "subagent", model },
        "general-bug-fix-high": {
          id: "y",
          mode: "subagent",
          model: {
            providerID: "anthropic",
            id: "claude-opus-5-5-fast",
            variant: "high",
          },
        },
      },
    });
    const roleAgents = stubRoleAgents({
      "poteto-agent-arena-runners-3": { model },
      "general-bug-fix-high": {
        model: {
          providerID: "anthropic",
          id: "claude-opus-5-5-fast",
          variant: "high",
        },
      },
    });
    await w
      .workers({ roleAgents })
      .spawn(
        readOnly({ agent: "poteto-agent", role: "arena runners", seat: 3 }),
        w.context,
      );
    expect(w.log.created[0]).toMatchObject({
      agent: "poteto-agent-arena-runners-3",
    });
    await w
      .workers({ roleAgents })
      .spawn(readOnly({ role: "bug-fix", effort: "high" }), w.context);
    expect(w.log.created[1]).toMatchObject({ agent: "general-bug-fix-high" });

    const named = await toResult(
      w
        .workers({ roleAgents })
        .spawn(
          readOnly({ role: "bug-fix", model: "google/gemini-4-neon#low" }),
          w.context,
        ),
    );
    expect(w.log.created[2]).toMatchObject({
      agent: "general",
      model: { providerID: "google", id: "gemini-4-neon", variant: "low" },
    });
    expect(named.content).toContain(
      "(from explicit: google/gemini-4-neon#low)",
    );

    await w
      .workers({ roleAgents })
      .spawn(readOnly({ agent: "explore", role: "bug-fix" }), w.context)
      .catch(() => undefined);
  });

  await test("a follow-up reaches the same native child, records the model it runs on and restores state when the tool refuses", async () => {
    const w = world(fx, {
      parentModel: { providerID: "openai", id: "gpt-6-terra" },
    });
    const first = await toResult(
      w.workers().spawn(readOnly({ role: "swarm workers" }), w.context),
    );
    const childID = text(first.metadata["sessionID"]);
    await w.store.updateWorker(
      must(await w.store.workerForSession(childID)).runID,
      childID,
      (worker) => ({ ...worker, state: "idle" }),
    );
    Object.assign(must(w.sessions.get(childID)), {
      model: { providerID: "google", id: "gemini-4-neon", variant: "high" },
    });

    const second = await toResult(
      w.workers().spawn(
        spawnInput({
          sessionID: childID,
          prompt: "next step",
          description: "again",
        }),
        w.context,
      ),
    );
    expect(w.log.tools.at(-1)).toEqual({
      name: "subagent",
      input: {
        agent: "general",
        description: "again",
        prompt: "next step",
        sessionID: childID,
      },
    });
    expect(second.metadata).toMatchObject({
      runID: first.metadata["runID"],
      model: "google/gemini-4-neon#high",
    });
    expect(await w.store.workerForSession(childID)).toMatchObject({
      state: "running",
      model: "google/gemini-4-neon#high",
    });

    w.hooks.toolCall = () => Effect.fail(new Error("no more steps"));
    await w.store.updateWorker(
      text(first.metadata["runID"]),
      childID,
      (worker) => ({ ...worker, state: "idle" }),
    );
    await expect(
      w.workers().spawn(spawnInput({ sessionID: childID }), w.context),
    ).rejects.toBeDefined();
    expect((await w.store.workerForSession(childID))?.state).toBe("idle");
  });

  await test("a follow-up to a worker that was removed or lost is refused, and one to another session's worker too", async () => {
    const w = world(fx);
    const first = await toResult(w.workers().spawn(readOnly(), w.context));
    const childID = text(first.metadata["sessionID"]);
    const runID = text(first.metadata["runID"]);
    for (const state of ["removed", "lost"] as const) {
      await w.store.updateWorker(runID, childID, (worker) => ({
        ...worker,
        state,
      }));
      expect(
        await message(
          w.workers().spawn(spawnInput({ sessionID: childID }), w.context),
        ),
      ).toContain(`is ${state}. Start a fresh one`);
    }
    await w.store.updateWorker(runID, childID, (worker) => ({
      ...worker,
      parentID: "ses_someone_else",
    }));
    expect(
      await message(
        w.workers().spawn(spawnInput({ sessionID: childID }), w.context),
      ),
    ).toContain("is not a worker of the current session");
  });

  await test("a follow-up refuses a child whose model was rejected, even when the child only inherits it from its agent", async () => {
    const w = world(fx, {
      agents: {
        general: {
          id: "general",
          mode: "subagent",
          model: {
            providerID: "anthropic",
            id: "claude-opus-5-5",
            variant: "high",
          },
        },
      },
    });
    const first = await toResult(w.workers().spawn(readOnly(), w.context));
    const childID = text(first.metadata["sessionID"]);
    const rejected = "anthropic/claude-opus-5-5#high";
    expect(
      await message(
        w
          .workers()
          .spawn(
            spawnInput({ sessionID: childID, exclude: [rejected] }),
            w.context,
          ),
      ),
    ).toContain("was already rejected in this run");

    const located = await w.store.updateWorker(
      text(first.metadata["runID"]),
      childID,
      (worker) => ({ ...worker, directory: fx.project }),
    );
    expect(located?.directory).toBe(fx.project);
    expect(
      await message(
        w
          .workers()
          .spawn(
            spawnInput({ sessionID: childID, exclude: [rejected] }),
            w.context,
          ),
      ),
    ).toContain("was already rejected in this run");

    const parentModel = world(fx, {
      parentModel: { providerID: "openai", id: "gpt-6-terra" },
    });
    const created = await toResult(
      parentModel.workers().spawn(readOnly(), parentModel.context),
    );
    const parentChild = text(created.metadata["sessionID"]);
    expect(
      await message(
        parentModel.workers().spawn(
          spawnInput({
            sessionID: parentChild,
            exclude: ["openai/gpt-6-terra#default"],
          }),
          parentModel.context,
        ),
      ),
    ).toContain("was already rejected in this run");
    expect(parentModel.log.tools).toHaveLength(1);
  });

  await test("a worker started under a retired per-role agent name is switched back to its base agent before it continues", async () => {
    const w = world(fx);
    const first = await toResult(
      w.workers().spawn(readOnly({ role: "swarm workers" }), w.context),
    );
    const childID = text(first.metadata["sessionID"]);
    Object.assign(must(w.sessions.get(childID)), {
      agent: "pstack-general-swarm-workers-1",
    });
    await w.store.updateWorker(
      text(first.metadata["runID"]),
      childID,
      (worker) => ({ ...worker, seat: 1 }),
    );
    await w
      .workers()
      .spawn(spawnInput({ sessionID: childID, prompt: "more" }), w.context);
    expect(w.log.switched).toEqual([{ sessionID: childID, agent: "general" }]);
    expect(
      w.log.permissions.some(
        (entry) =>
          entry.action === "subagent" && entry.resources[0] === "general",
      ),
    ).toBe(true);
    expect(must(w.log.tools.at(-1)).input["agent"]).toBe("general");

    Object.assign(must(w.sessions.get(childID)), { agent: "poteto-agent" });
    await w
      .workers()
      .spawn(spawnInput({ sessionID: childID, prompt: "again" }), w.context);
    expect(must(w.log.tools.at(-1)).input["agent"]).toBe("poteto-agent");
    expect(
      w.log.permissions.filter((entry) => entry.action === "subagent"),
    ).toHaveLength(2);
  });

  await test("a spawn that finds its child already failed on a rejected model records the rejection for the run", async () => {
    const w = world(fx);
    w.hooks.toolCall = (name, input) => {
      const sessionID = text(input["sessionID"]);
      w.sessions.set(sessionID, {
        id: sessionID,
        projectID: "prj",
        parentID: "ses_parent",
        location: { directory: fx.project },
        model: {
          providerID: "anthropic",
          id: "claude-opus-5-5-fast",
          variant: "high",
        },
      });
      w.transcripts[sessionID] = [
        { id: "msg_u", type: "user" },
        ...finished("", "idle_1", "failed", {
          type: "ModelNotFoundError",
          message: "no such model",
        }),
      ];
      return Effect.succeed({
        content: [{ type: "text", text: name }],
        metadata: { sessionID, status: "running" },
      });
    };
    const result = await toResult(
      w.workers().spawn(readOnly({ role: "swarm workers" }), w.context),
    );
    const run = await w.store.runForSession(w.ctx, "ses_parent");
    expect(run?.rejectedModels).toEqual([
      "anthropic/claude-opus-5-5-fast#high",
    ]);
    expect(
      await w.store.workerForSession(text(result.metadata["sessionID"])),
    ).toMatchObject({ state: "failed" });

    const stranded = world(fx);
    stranded.hooks.toolCall = (name, input) => {
      const sessionID = text(input["sessionID"]);
      stranded.sessions.set(sessionID, {
        id: sessionID,
        projectID: "prj",
        parentID: "ses_parent",
        location: { directory: fx.project },
      });
      stranded.transcripts[sessionID] = [
        { id: "msg_u", type: "user" },
        ...finished("", "idle_1", "failed", { type: "ModelNotFoundError" }),
      ];
      return Effect.succeed({
        content: [{ type: "text", text: name }],
        metadata: { sessionID, status: "running" },
      });
    };
    const bad = await toResult(
      stranded
        .workers()
        .spawn(
          readOnly({ model: "anthropic/claude-opus-5-5#low" }),
          stranded.context,
        ),
    );
    expect(bad.metadata["sessionID"]).toBeDefined();
    expect(
      (await stranded.store.runForSession(stranded.ctx, "ses_parent"))
        ?.rejectedModels,
    ).toEqual(["anthropic/claude-opus-5-5#low"]);
  });

  await test("the spawn tool is registered under the pstack namespace and runs spawn", async () => {
    const w = world(fx);
    await w.workers().registerTool();
    const namespace = w.log.tools.find((entry) => entry.name === "namespace");
    expect(namespace?.input).toMatchObject({ name: "pstack" });
    const tool = must(w.registered[0]);
    expect(tool).toMatchObject({
      name: "spawn",
      options: { namespace: "pstack", codemode: false },
    });
    expect(tool.description).toContain(
      "DO NOT sleep, poll, or duplicate its work.",
    );
    const result = await toResult(tool.execute(readOnly(), w.context));
    expect(result.metadata["status"]).toBe("running");
  });

  await test("a caller outside a Git checkout cannot start a writable worker", async () => {
    const bare = await realpath(
      await mkdtemp(path.join(tmpdir(), "oc-pstack-bare-")),
    );
    try {
      const w = world(fx, { project: bare });
      expect(
        await message(
          w.workers().spawn(spawnInput({ worktree: true }), w.context),
        ),
      ).toContain("A writable worker needs a Git checkout");
      expect(w.log.created).toEqual([]);
      expect(w.log.worktreesCreated).toEqual([]);
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  await test("a prepared checkout must be an independent checkout of the same repository at the requested commit", async () => {
    const w = world(fx);
    expect(
      await message(
        w.workers().spawn(spawnInput({ directory: fx.project }), w.context),
      ),
    ).toContain("is the caller's own checkout");

    const stranger = await makeRepo(fx.root, "stranger");
    expect(
      await message(
        w.workers().spawn(spawnInput({ directory: stranger }), w.context),
      ),
    ).toContain("is not a checkout of this repository");

    const prepared = path.join(fx.root, "prepared");
    await git(fx.project, "worktree", "add", "-q", "-b", "prepared", prepared);
    const head = await git(prepared, "rev-parse", "HEAD");
    await writeFile(path.join(prepared, "change.txt"), "x\n");
    const next = await commitAll(prepared, "next");
    expect(next).not.toBe(head);

    expect(
      await message(
        w
          .workers()
          .spawn(spawnInput({ directory: prepared, ref: head }), w.context),
      ),
    ).toContain(`is at ${next}, not ${head}`);
    expect(
      await message(
        w
          .workers()
          .spawn(
            spawnInput({ directory: prepared, ref: "no-such-ref" }),
            w.context,
          ),
      ),
    ).toContain("does not resolve to a commit");
    expect(
      await message(
        w
          .workers()
          .spawn(spawnInput({ directory: prepared, sha: head }), w.context),
      ),
    ).toContain(`is at ${next}, expected ${head}`);
    expect(w.log.worktreesRemoved).toEqual([]);
    expect(w.log.created).toEqual([]);

    const result = await toResult(
      w
        .workers()
        .spawn(
          spawnInput({ directory: prepared, ref: "prepared", sha: next }),
          w.context,
        ),
    );
    expect(result.metadata).toMatchObject({
      directory: prepared,
      sha: next,
      branch: "prepared",
    });
    expect(result.content).toContain(`Placement: ${prepared} at ${next}`);
    expect(result.content).not.toContain("(new native worktree)");
    expect(
      await w.store.workerForSession(text(must(w.log.created[0])["id"])),
    ).toMatchObject({
      placement: "directory",
      createdWorktree: false,
      ref: "prepared",
      branch: "prepared",
    });
    expect(w.log.worktreesRemoved).toEqual([]);
  });

  await test("a new worktree starts at a tag or SHA, and a read-only one stays on a detached HEAD", async () => {
    const w = world(fx);
    const sha = await git(fx.project, "rev-parse", "HEAD");
    await git(fx.project, "tag", "release-1");
    const tagged = await toResult(
      w
        .workers()
        .spawn(
          spawnInput({ worktree: true, ref: "release-1", name: "tagged" }),
          w.context,
        ),
    );
    expect(w.log.worktreesCreated[0]).toMatchObject({
      branch: sha,
      name: `tagged-${text(tagged.metadata["sessionID"]).slice(-14).toLowerCase()}`,
    });
    expect(tagged.metadata["sha"]).toBe(sha);
    expect(String(tagged.metadata["branch"])).toMatch(/^pstack\//);
    expect(tagged.content).toContain("(new native worktree)");

    const detached = await toResult(
      w
        .workers()
        .spawn(
          spawnInput({ worktree: true, ref: sha, readOnly: true }),
          w.context,
        ),
    );
    expect(detached.metadata["branch"]).toBe("");
    expect(
      await w.store.workerForSession(text(must(w.log.created[1])["id"])),
    ).toMatchObject({ readOnly: true, createdWorktree: true });
  });

  await test("a created worktree is recorded under the worker's own name before it is requested", async () => {
    const w = world(fx);
    const run = await w.store.ensureRun("ses_parent");
    const create = w.ctx.worktree.create;
    let recorded: unknown[] = [];
    Object.assign(w.ctx.worktree, {
      create: async (input: Parameters<typeof create>[0]) => {
        recorded = await w.store.listWorkers(run.id);
        return create(input);
      },
    });
    const spawned = await toResult(
      w.workers().spawn(spawnInput({ worktree: true }), w.context),
    );
    const id = text(spawned.metadata["sessionID"]);
    expect(recorded).toMatchObject([
      {
        id,
        state: "pending",
        projectID: "prj",
        createdWorktree: true,
        placement: "worktree",
      },
    ]);
    expect(recorded[0]).not.toHaveProperty("directory");
    expect(w.log.worktreesCreated).toMatchObject([
      { name: `pstack-${id.slice(-14).toLowerCase()}` },
    ]);
    expect(await w.store.getWorker(run.id, id)).toMatchObject({
      createdWorktree: true,
      directory: await realpath(
        path.join(fx.root, `pstack-${id.slice(-14).toLowerCase()}`),
      ),
    });
  });

  await test("a worktree request that fails after the host created the checkout still removes it", async () => {
    const w = world(fx);
    const run = await w.store.ensureRun("ses_parent");
    const create = w.ctx.worktree.create;
    Object.assign(w.ctx.worktree, {
      create: async (input: Parameters<typeof create>[0]) => {
        await create(input);
        throw new Error("reply lost");
      },
    });
    expect(
      await message(
        w.workers().spawn(spawnInput({ worktree: true }), w.context),
      ),
    ).toContain("reply lost");
    const [worker] = await w.store.listWorkers(run.id);
    expect(worker).toMatchObject({
      state: "removed",
      reason: "its checkout could not be created",
    });
    expect(w.log.worktreesRemoved).toEqual([
      path.join(fx.root, `pstack-${must(worker).id.slice(-14).toLowerCase()}`),
    ]);
  });

  await test("a placement that stops after the checkout exists closes the worker that owned it", async () => {
    const w = world(fx);
    const run = await w.store.ensureRun("ses_parent");
    expect(
      await message(
        w
          .workers()
          .spawn(spawnInput({ worktree: true, agent: "build" }), w.context),
      ),
    ).toContain("build cannot run as a subagent");
    expect(w.log.worktreesRemoved).toHaveLength(1);
    expect(await w.store.listWorkers(run.id)).toMatchObject([
      { state: "removed", createdWorktree: true },
    ]);
  });

  await test("an arena runner's sanitized output directory must be a temporary directory outside any checkout", async () => {
    const w = world(fx, {
      agents: {
        "general-arena-runners-1": {
          id: "general-arena-runners-1",
          mode: "subagent",
          model: {
            providerID: "anthropic",
            id: "claude-fable-5-2",
            variant: "high",
          },
        },
      },
    });
    const arena = (extra: Record<string, unknown>) =>
      spawnInput({ role: "arena runners", ...extra });
    const outside = await mkdtemp(path.join(tmpdir(), "oc-pstack-output-"));
    const elsewhere = "/usr";
    const file = path.join(outside, "a-file");
    await writeFile(file, "x");
    try {
      const rule = "Choose a separate sanitized output directory";
      expect(
        await message(
          w.workers().spawn(arena({ directory: elsewhere }), w.context),
        ),
      ).toContain(rule);
      expect(
        await message(w.workers().spawn(arena({ directory: file }), w.context)),
      ).toContain(rule);
      expect(
        await message(
          w.workers().spawn(arena({ directory: tmpdir() }), w.context),
        ),
      ).toContain(rule);
      expect(w.log.created).toEqual([]);

      const result = await toResult(
        w.workers().spawn(arena({ directory: outside }), w.context),
      );
      const canonicalOutside = await realpath(outside);
      expect(result.metadata).toMatchObject({
        independent: true,
        directory: canonicalOutside,
      });
      expect(result.metadata["sha"]).toBeUndefined();
      expect(result.content).toContain(
        "because it has a separate temporary output directory",
      );
      expect(w.log.permissions).toContainEqual({
        action: "external_directory",
        resources: [`${canonicalOutside}/*`],
      });
      expect(w.log.moved).toEqual([]);
      expect(w.log.created[0]).toMatchObject({
        location: { directory: canonicalOutside },
      });
      expect(must(w.log.created[0])["parentID"]).toBeUndefined();
      expect(w.log.prompted).toHaveLength(1);
      expect(
        await w.store.workerForSession(text(must(w.log.created[0])["id"])),
      ).toMatchObject({
        placement: "independent",
        linked: false,
        directory: canonicalOutside,
      });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  await test("a sanitized output directory the user denied is never used, and a directory inside a checkout falls back to checkout rules", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "oc-pstack-output-"));
    try {
      const denied = world(fx);
      denied.failures.permission.add("external_directory");
      expect(
        await message(
          denied
            .workers()
            .spawn(
              spawnInput({ role: "arena runners", directory: outside }),
              denied.context,
            ),
        ),
      ).toContain("permission denied: external_directory");
      expect(denied.log.created).toEqual([]);

      const w = world(fx);
      expect(
        await message(
          w
            .workers()
            .spawn(
              spawnInput({ role: "arena runners", directory: fx.project }),
              w.context,
            ),
        ),
      ).toContain("is the caller's own checkout");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  await test("a subagent permission the user denies stops a placement before any checkout is made", async () => {
    const w = world(fx);
    w.failures.permission.add("subagent");
    expect(
      await message(
        w.workers().spawn(spawnInput({ worktree: true }), w.context),
      ),
    ).toContain("permission denied: subagent");
    expect(w.log.worktreesCreated).toEqual([]);
  });

  await test("a placement that cannot honor the agent or model removes the worktree it made", async () => {
    const primary = world(fx);
    expect(
      await message(
        primary
          .workers()
          .spawn(
            spawnInput({ worktree: true, agent: "build" }),
            primary.context,
          ),
      ),
    ).toContain("build cannot run as a subagent");
    expect(primary.log.worktreesRemoved).toHaveLength(1);

    const carried = world(fx, {
      agents: {
        general: {
          id: "general",
          mode: "subagent",
          model: { providerID: "nowhere", id: "ghost" },
        },
      },
    });
    expect(
      await message(
        carried
          .workers()
          .spawn(spawnInput({ worktree: true }), carried.context),
      ),
    ).toContain(
      "Model nowhere/ghost is not available at the worker's location",
    );
    expect(carried.log.worktreesRemoved).toHaveLength(1);

    const excluded = world(fx, {
      agents: {
        general: {
          id: "general",
          mode: "subagent",
          model: {
            providerID: "anthropic",
            id: "claude-opus-5-5",
            variant: "high",
          },
        },
      },
    });
    expect(
      await message(
        excluded.workers().spawn(
          spawnInput({
            worktree: true,
            exclude: ["anthropic/claude-opus-5-5#high"],
          }),
          excluded.context,
        ),
      ),
    ).toContain("was already rejected");
    expect(excluded.log.worktreesRemoved).toHaveLength(1);
  });

  await test("a role variant at the placed location must carry the resolved model, or the base agent takes it on the session", async () => {
    const model = {
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "high",
    };
    const matching = world(fx, {
      agents: { "general-swarm-workers": { id: "v", mode: "subagent", model } },
    });
    await matching
      .workers()
      .spawn(
        spawnInput({ worktree: true, role: "swarm workers" }),
        matching.context,
      );
    expect(matching.log.created[0]).toMatchObject({
      agent: "general-swarm-workers",
    });
    expect(must(matching.log.created[0])["model"]).toBeUndefined();

    const wrong = world(fx, {
      agents: {
        "general-swarm-workers": {
          id: "v",
          mode: "subagent",
          model: { providerID: "google", id: "gemini-4-neon", variant: "low" },
        },
      },
    });
    expect(
      await message(
        wrong
          .workers()
          .spawn(
            spawnInput({ worktree: true, role: "swarm workers" }),
            wrong.context,
          ),
      ),
    ).toContain(
      "does not carry anthropic/claude-opus-5-5-fast#high. Load the same role file there",
    );
    expect(wrong.log.worktreesRemoved).toHaveLength(1);

    const inheriting = world(fx, {
      parentModel: { providerID: "openai", id: "gpt-6-terra" },
      agents: { "general-swarm-workers": { id: "v", mode: "subagent", model } },
    });
    await inheriting.workers().spawn(
      spawnInput({
        worktree: true,
        role: "swarm workers",
        model: "inherit-parent",
      }),
      inheriting.context,
    );
    expect(inheriting.log.created[0]).toMatchObject({ agent: "general" });

    const configured = world(fx, {
      agents: {
        general: { id: "general", mode: "subagent", prompt: "operator rules" },
        "general-swarm-workers": {
          id: "v",
          mode: "subagent",
          model,
          prompt: "bundled",
        },
      },
    });
    const result = await toResult(
      configured
        .workers()
        .spawn(
          spawnInput({ worktree: true, role: "swarm workers" }),
          configured.context,
        ),
    );
    expect(configured.log.created[0]).toMatchObject({
      agent: "general",
      model,
    });
    expect(result.content).toContain(
      "is configured beyond the bundled profile at",
    );
  });

  await test("a cancelled spawn stops before it creates anything", async () => {
    const w = world(fx);
    w.controller.abort(new Error("caller gave up"));
    await expect(w.workers().spawn(readOnly(), w.context)).rejects.toThrow(
      "caller gave up",
    );
    expect(w.log.created).toEqual([]);
  });
});

export type { World };
