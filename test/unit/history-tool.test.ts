import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Schema } from "effect";
import { expect } from "expect";
import { registerHistoryTool } from "../../plugins/pstack/src/history.ts";
import {
  RunStore,
  type WorkerRecord,
} from "../../plugins/pstack/src/run-state.ts";
import type { Workers } from "../../plugins/pstack/src/workers.ts";
import {
  HISTORY_WORKTREE as WORKTREE,
  historyWorker as workerRecord,
} from "./fakes.ts";
import { asCtx, toolContext, toolHarness } from "./recording-context.ts";
import { errorMessage } from "./strict.ts";

interface HistorySession {
  readonly id: string;
  readonly projectID: string;
  readonly directory: string;
  readonly parentID?: string;
  readonly updated?: number;
  readonly busy?: number;
  readonly idle?: number;
}

interface HistoryInput {
  action: "list" | "context" | "worktrees";
  sessionID?: string;
  directory?: string;
  search?: string;
}

interface ListCall {
  readonly project?: string;
  readonly directory?: string;
  readonly archived?: boolean;
  readonly order?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly search?: string;
}

const Inventory = Schema.Struct({
  worktrees: Schema.Unknown,
  sessions: Schema.Unknown,
  workers: Schema.Array(Schema.Unknown),
  lastSessionUpdated: Schema.Unknown,
});
const SessionIDs = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const WorkerIDs = Schema.Struct({
  workers: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const isWorkers = (value: unknown): value is Workers =>
  typeof value === "object" && value !== null && "remoteContext" in value;

const REPO = "/repo";

async function setup(
  options: {
    readonly sessions: readonly HistorySession[];
    readonly pageSize?: number;
    readonly inventory?: readonly string[];
    readonly inventoryAfterRefresh?: readonly string[];
  } = { sessions: [] },
) {
  const harness = toolHarness({
    sessions: options.sessions.map((session) => ({
      id: session.id,
      projectID: session.projectID,
      location: { directory: session.directory },
      ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
    })),
  });
  const store = new RunStore(harness.storage);
  const listCalls: ListCall[] = [];
  const worktreeCalls: string[] = [];
  let inventory = (options.inventory ?? [REPO, WORKTREE]).map((directory) => ({
    directory,
  }));
  const pageSize = options.pageSize ?? 1000;
  const remoteContexts: WorkerRecord[] = [];
  const ctx = asCtx({
    ...harness.ctx,
    session: {
      ...harness.ctx.session,
      list: (input: ListCall, request: { signal: AbortSignal }) => {
        request.signal.throwIfAborted();
        listCalls.push(input);
        const start = input.cursor === undefined ? 0 : Number(input.cursor);
        const page = options.sessions.slice(start, start + pageSize);
        const next = start + pageSize;
        return Promise.resolve({
          data: page.map((session) => ({
            id: session.id,
            title: `title ${session.id}`,
            projectID: session.projectID,
            parentID: session.parentID,
            location: { directory: session.directory },
            time: {
              created: 1,
              updated: session.updated ?? 1,
              busy: session.busy,
              idle: session.idle,
            },
          })),
          cursor: {
            next: next < options.sessions.length ? String(next) : null,
          },
        });
      },
      context: ({ sessionID }: { sessionID: string }) =>
        Promise.resolve([{ type: "user", text: `context of ${sessionID}` }]),
    },
    worktree: {
      refresh: () => {
        worktreeCalls.push("refresh");
        if (options.inventoryAfterRefresh)
          inventory = options.inventoryAfterRefresh.map((directory) => ({
            directory,
          }));
        return Promise.resolve();
      },
      list: () => {
        worktreeCalls.push("list");
        return Promise.resolve(inventory);
      },
    },
  });
  const workers: unknown = {
    remoteContext: (worker: WorkerRecord) => {
      remoteContexts.push(worker);
      return Promise.resolve([{ type: "user", text: `remote ${worker.id}` }]);
    },
  };
  if (!isWorkers(workers)) throw new Error("The fake workers are incomplete.");
  await registerHistoryTool(ctx, store, workers);
  const execute = harness.tool<HistoryInput>();
  return {
    store,
    harness,
    ctx,
    listCalls,
    worktreeCalls,
    remoteContexts,
    run: async (
      sessionID: string,
      input: HistoryInput,
      signal?: AbortSignal,
    ) => {
      const parsed: unknown = JSON.parse(
        (await execute(input, toolContext(sessionID, signal))).content,
      );
      return parsed;
    },
    reject: async (sessionID: string, input: HistoryInput) => {
      const message = await errorMessage(
        execute(input, toolContext(sessionID)),
      );
      if (message === "") throw new Error("Expected the call to be rejected.");
      return message;
    },
  };
}

const caller = { id: "ses_caller", projectID: "proj_1", directory: REPO };

await test("every history call asks permission for the requested directory first", async () => {
  const { run, harness } = await setup({ sessions: [caller] });

  await run("ses_caller", { action: "list" });
  await run("ses_caller", { action: "list", directory: WORKTREE });
  await run("ses_caller", { action: "worktrees" });

  expect(
    harness.permissionCalls.map((call) => [
      call.action,
      call.resources,
      call.save,
    ]),
  ).toEqual([
    ["pstack_history", [REPO], [REPO]],
    ["pstack_history", [WORKTREE], [WORKTREE]],
    ["pstack_history", [REPO], [REPO]],
  ]);
});

await test("worktrees reports the inventory and project activity across pages, and stops on cancellation", async ({
  mock,
}) => {
  const { run, store, ctx, listCalls, worktreeCalls } = await setup({
    pageSize: 2,
    sessions: [
      { ...caller, updated: 50 },
      {
        id: "ses_a",
        projectID: "proj_1",
        directory: WORKTREE,
        parentID: "ses_caller",
        updated: 90,
        busy: 5,
        idle: 3,
      },
      {
        id: "ses_b",
        projectID: "proj_1",
        directory: WORKTREE,
        updated: 70,
        busy: 2,
        idle: 4,
      },
      { id: "ses_c", projectID: "proj_1", directory: REPO, updated: 60 },
      { id: "ses_other_project_owner", projectID: "proj_2", directory: "/x" },
    ],
  });
  const listedRun = await store.createRun("ses_caller");
  await store.putWorker(
    workerRecord(listedRun.id, "ses_w_local", "ses_caller"),
  );
  await store.putWorker(
    workerRecord(listedRun.id, "ses_w_remote", "ses_caller", {
      state: "running",
      host: { name: "box", url: "http://box" },
    }),
  );
  const foreignRun = await store.createRun("ses_other_project_owner");
  await store.putWorker(
    workerRecord(foreignRun.id, "ses_w_foreign", "ses_other_project_owner"),
  );
  const goneRun = await store.createRun("ses_deleted_owner");
  await store.putWorker(
    workerRecord(goneRun.id, "ses_w_gone", "ses_deleted_owner"),
  );

  const payload = Schema.decodeUnknownSync(Inventory)(
    await run("ses_caller", { action: "worktrees" }),
  );

  expect(worktreeCalls).toEqual(["refresh", "list"]);
  expect(listCalls).toEqual([
    { project: "proj_1", archived: false, limit: 100 },
    { project: "proj_1", archived: false, limit: 100, cursor: "2" },
    { project: "proj_1", archived: false, limit: 100, cursor: "4" },
  ]);
  expect(payload.worktrees).toEqual([
    { directory: REPO },
    { directory: WORKTREE },
  ]);
  expect(payload.sessions).toEqual([
    {
      id: "ses_caller",
      title: "title ses_caller",
      directory: REPO,
      updated: 50,
      active: false,
    },
    {
      id: "ses_a",
      title: "title ses_a",
      directory: WORKTREE,
      parentID: "ses_caller",
      updated: 90,
      active: true,
    },
    {
      id: "ses_b",
      title: "title ses_b",
      directory: WORKTREE,
      updated: 70,
      active: false,
    },
    {
      id: "ses_c",
      title: "title ses_c",
      directory: REPO,
      updated: 60,
      active: false,
    },
    {
      id: "ses_other_project_owner",
      title: "title ses_other_project_owner",
      directory: "/x",
      updated: 1,
      active: false,
    },
  ]);
  expect(payload.workers).toHaveLength(3);
  expect(payload.workers).toEqual(
    expect.arrayContaining([
      {
        id: "ses_w_remote",
        parentID: "ses_caller",
        directory: WORKTREE,
        state: "running",
        host: "box",
      },
      {
        id: "ses_w_local",
        parentID: "ses_caller",
        directory: WORKTREE,
        state: "idle",
      },
      {
        id: "ses_w_foreign",
        parentID: "ses_other_project_owner",
        directory: WORKTREE,
        state: "idle",
      },
    ]),
  );
  expect(payload.lastSessionUpdated).toEqual({
    [REPO]: 60,
    [WORKTREE]: 90,
    "/x": 1,
  });

  const controller = new AbortController();
  const list = ctx.session.list.bind(ctx.session);
  mock.method(ctx.session, "list", (...args: Parameters<typeof list>) => {
    const page = list(...args);
    controller.abort();
    return page;
  });
  await expect(
    run("ses_caller", { action: "worktrees" }, controller.signal),
  ).rejects.toHaveProperty("name", "AbortError");
  expect(listCalls).toHaveLength(4);
});

await test("worktrees counts a run whose owner is in the project but not in the session list, and ignores runs of other projects", async () => {
  const { run, store, harness } = await setup({ sessions: [caller] });
  harness.sessions.set("ses_unlisted_owner", {
    id: "ses_unlisted_owner",
    projectID: "proj_1",
    location: { directory: "/archived" },
  });
  harness.sessions.set("ses_foreign_owner", {
    id: "ses_foreign_owner",
    projectID: "proj_2",
    location: { directory: "/foreign" },
  });
  const unlisted = await store.createRun("ses_unlisted_owner");
  await store.putWorker(
    workerRecord(unlisted.id, "ses_w_unlisted", "ses_unlisted_owner"),
  );
  const foreign = await store.createRun("ses_foreign_owner");
  await store.putWorker(
    workerRecord(foreign.id, "ses_w_foreign", "ses_foreign_owner"),
  );

  const payload = Schema.decodeUnknownSync(WorkerIDs)(
    await run("ses_caller", { action: "worktrees" }),
  );

  expect(payload.workers.map((worker) => worker.id)).toEqual([
    "ses_w_unlisted",
  ]);
});

await test("list returns the project's sessions in the caller's directory, newest first, filtered by title when asked", async () => {
  const { run, listCalls } = await setup({
    sessions: [
      caller,
      { id: "ses_same", projectID: "proj_1", directory: REPO },
      { id: "ses_elsewhere", projectID: "proj_1", directory: WORKTREE },
      { id: "ses_foreign", projectID: "proj_2", directory: REPO },
    ],
  });

  const all = Schema.decodeUnknownSync(SessionIDs)(
    await run("ses_caller", { action: "list" }),
  );
  const searched = Schema.decodeUnknownSync(SessionIDs)(
    await run("ses_caller", { action: "list", search: "same" }),
  );
  await run("ses_caller", { action: "list", search: "" });

  expect(all.data.map((session) => session.id)).toEqual([
    "ses_caller",
    "ses_same",
  ]);
  expect(searched.data.map((session) => session.id)).toEqual([
    "ses_caller",
    "ses_same",
  ]);
  expect(listCalls).toEqual([
    {
      project: "proj_1",
      directory: REPO,
      order: "desc",
      limit: 50,
    },
    {
      project: "proj_1",
      directory: REPO,
      order: "desc",
      limit: 50,
      search: "same",
    },
    {
      project: "proj_1",
      directory: REPO,
      order: "desc",
      limit: 50,
    },
  ]);
});

await test("list through a symlink alias of the caller's directory queries and returns the registered directory", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "pstack-alias-")),
  );
  try {
    const alias = path.join(root, "alias");
    await symlink(root, alias, "dir");
    const { run, listCalls } = await setup({
      sessions: [
        { id: "ses_caller", projectID: "proj_1", directory: root },
        { id: "ses_target", projectID: "proj_1", directory: root },
      ],
    });

    const viaAlias = Schema.decodeUnknownSync(SessionIDs)(
      await run("ses_caller", { action: "list", directory: alias }),
    );

    expect(listCalls.map((call) => call.directory)).toEqual([root]);
    expect(viaAlias.data.map((session) => session.id)).toEqual([
      "ses_caller",
      "ses_target",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("list of another checkout needs a recorded worktree of the project, refreshing the inventory once before giving up", async () => {
  const { run, reject, listCalls, worktreeCalls } = await setup({
    inventory: [REPO],
    inventoryAfterRefresh: [REPO, WORKTREE],
    sessions: [
      caller,
      { id: "ses_wt", projectID: "proj_1", directory: WORKTREE },
      { id: "ses_foreign", projectID: "proj_2", directory: WORKTREE },
    ],
  });

  const listed = Schema.decodeUnknownSync(SessionIDs)(
    await run("ses_caller", { action: "list", directory: WORKTREE }),
  );

  expect(listed.data.map((session) => session.id)).toEqual(["ses_wt"]);
  expect(worktreeCalls).toEqual(["list", "refresh", "list"]);
  expect(listCalls).toEqual([
    {
      project: "proj_1",
      directory: WORKTREE,
      order: "desc",
      limit: 50,
    },
  ]);
  expect(
    Schema.decodeUnknownSync(SessionIDs)(
      await run("ses_caller", { action: "list", directory: WORKTREE }),
    ),
  ).toEqual(listed);
  expect(
    await reject("ses_caller", {
      action: "list",
      directory: "/not/a/checkout",
    }),
  ).toBe("The directory is not a recorded checkout of the calling project.");
  expect(worktreeCalls.slice(-3)).toEqual(["list", "refresh", "list"]);
});

await test("context of a host worker needs its parent, or an owner in the same project, and the right directory", async () => {
  const { run, reject, store, harness, remoteContexts } = await setup({
    sessions: [caller],
  });
  harness.sessions.set("ses_same_owner", {
    id: "ses_same_owner",
    projectID: "proj_1",
    location: { directory: "/o" },
  });
  harness.sessions.set("ses_foreign_owner", {
    id: "ses_foreign_owner",
    projectID: "proj_2",
    location: { directory: "/o" },
  });
  const host = { name: "box", url: "http://box" };
  const ownRun = await store.createRun("ses_caller");
  const sameRun = await store.createRun("ses_same_owner");
  const foreignRun = await store.createRun("ses_foreign_owner");
  await store.putWorker(
    workerRecord(ownRun.id, "ses_own", "ses_caller", { host }),
  );
  await store.putWorker(
    workerRecord(sameRun.id, "ses_teammate", "ses_same_owner", { host }),
  );
  await store.putWorker(
    workerRecord(foreignRun.id, "ses_foreign", "ses_foreign_owner", { host }),
  );

  expect(
    await run("ses_caller", { action: "context", sessionID: "ses_own" }),
  ).toEqual([{ type: "user", text: "remote ses_own" }]);
  expect(
    await run("ses_caller", {
      action: "context",
      sessionID: "ses_teammate",
    }),
  ).toEqual([{ type: "user", text: "remote ses_teammate" }]);
  expect(
    await run("ses_caller", {
      action: "context",
      sessionID: "ses_own",
      directory: WORKTREE,
    }),
  ).toEqual([{ type: "user", text: "remote ses_own" }]);
  expect(remoteContexts.map((worker) => worker.id)).toEqual([
    "ses_own",
    "ses_teammate",
    "ses_own",
  ]);
  expect(
    await reject("ses_caller", {
      action: "context",
      sessionID: "ses_foreign",
    }),
  ).toBe("The host session was not recorded by this project.");
  expect(
    await reject("ses_caller", {
      action: "context",
      sessionID: "ses_own",
      directory: REPO,
    }),
  ).toBe("The host worker is at a different directory.");
  expect(remoteContexts).toHaveLength(3);
});

await test("context reads a session that is a child of the caller, a recorded worker, or a project session in the requested directory", async () => {
  const { run, store } = await setup({
    inventory: [REPO, WORKTREE],
    sessions: [
      caller,
      {
        id: "ses_child",
        projectID: "proj_1",
        directory: "/anywhere",
        parentID: "ses_caller",
      },
      { id: "ses_peer", projectID: "proj_1", directory: REPO },
      { id: "ses_wt_peer", projectID: "proj_1", directory: WORKTREE },
      { id: "ses_own_worker", projectID: "proj_2", directory: "/far" },
      { id: "ses_team_worker", projectID: "proj_1", directory: "/far" },
      { id: "ses_mate", projectID: "proj_1", directory: "/mate" },
    ],
  });
  const ownRun = await store.createRun("ses_caller");
  await store.putMode("ses_caller", { mode: null, runID: ownRun.id });
  await store.putWorker(
    workerRecord(ownRun.id, "ses_own_worker", "ses_elsewhere"),
  );
  const mateRun = await store.createRun("ses_mate");
  await store.putWorker(
    workerRecord(mateRun.id, "ses_team_worker", "ses_mate"),
  );

  for (const sessionID of [
    "ses_child",
    "ses_peer",
    "ses_own_worker",
    "ses_team_worker",
  ])
    expect(await run("ses_caller", { action: "context", sessionID })).toEqual([
      { type: "user", text: `context of ${sessionID}` },
    ]);
  expect(
    await run("ses_caller", {
      action: "context",
      sessionID: "ses_wt_peer",
      directory: WORKTREE,
    }),
  ).toEqual([{ type: "user", text: "context of ses_wt_peer" }]);
});

await test("context refuses sessions outside the project, the directory and the recorded workers", async () => {
  const { reject, store } = await setup({
    sessions: [
      caller,
      { id: "ses_foreign", projectID: "proj_2", directory: REPO },
      { id: "ses_wt_peer", projectID: "proj_1", directory: WORKTREE },
      { id: "ses_foreign_worker", projectID: "proj_2", directory: REPO },
      { id: "ses_stranger_owner", projectID: "proj_2", directory: "/o" },
    ],
  });
  const strangerRun = await store.createRun("ses_stranger_owner");
  await store.putWorker(
    workerRecord(strangerRun.id, "ses_foreign_worker", "ses_stranger_owner"),
  );
  const outside =
    "The session is outside the calling project's requested directory and recorded workers.";

  for (const sessionID of ["ses_foreign", "ses_wt_peer", "ses_foreign_worker"])
    expect(await reject("ses_caller", { action: "context", sessionID })).toBe(
      outside,
    );
  expect(
    await reject("ses_caller", { action: "context", sessionID: "ses_gone" }),
  ).toBe("Session not found: ses_gone");
});

await test("context needs a session ID", async () => {
  const { reject } = await setup({ sessions: [caller] });

  expect(await reject("ses_caller", { action: "context" })).toBe(
    "context needs a sessionID.",
  );
  expect(await reject("ses_caller", { action: "context", sessionID: "" })).toBe(
    "context needs a sessionID.",
  );
});
