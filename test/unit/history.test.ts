import { test } from "node:test";
import { expect } from "expect";
import { Agent, Session, SessionMessage, Worktree } from "@opencode/schema";
import {
  CallID,
  Error as ToolError,
  type ToolContext,
  type ToolEditor,
} from "@opencode/plugin/promise/tool";
import { DateTime, Effect } from "effect";
import { registerHistoryTool } from "../../plugins/pstack/src/history.ts";
import { RunStore } from "../../plugins/pstack/src/run-state.ts";
import { Workers } from "../../plugins/pstack/src/workers.ts";
import {
  fakeCtx,
  type FakeSession,
  historyWorker as workerRecord,
  MemoryStorage,
} from "./fakes.ts";

type HistoryExecute = (
  input: {
    action: "list" | "context" | "worktrees";
    sessionID?: string;
    directory?: string;
    search?: string;
  },
  context: ToolContext,
) => Promise<{ content: string }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toolContext = (sessionID: string): ToolContext => ({
  sessionID: Session.ID.make(sessionID),
  agent: Agent.ID.make("general"),
  messageID: SessionMessage.ID.make("msg_1"),
  id: CallID.make("call_1"),
  signal: new AbortController().signal,
  progress: () => Promise.resolve(),
  tool: {
    call: () => Effect.fail(new ToolError({ message: "not used" })),
  },
});

interface SessionRecord {
  readonly id: string;
  readonly projectID: string;
  readonly directory: string;
  readonly parentID?: string;
}

const sessionInfo = (session: SessionRecord): Session.Info =>
  Session.Info.make({
    id: Session.ID.make(session.id),
    projectID: Session.Info.fields.projectID.make(session.projectID),
    ...(session.parentID === undefined
      ? {}
      : { parentID: Session.ID.make(session.parentID) }),
    title: session.id,
    cost: Session.Info.fields.cost.make(0),
    tokens: Session.Info.fields.tokens.make({
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    }),
    time: Session.Info.fields.time.make({
      created: DateTime.makeUnsafe(1),
      updated: DateTime.makeUnsafe(1),
    }),
    location: Session.Info.fields.location.make({
      directory: Session.Info.fields.location.fields.directory.make(
        session.directory,
      ),
    }),
  });

const worktreeInfo = (directory: string): Worktree.Info =>
  Worktree.Info.make({
    directory: Worktree.Info.fields.directory.make(directory),
  });

type RegisteredTool = ReturnType<ToolEditor["list"]>[number];
const isRegisteredTool = (value: unknown): value is RegisteredTool =>
  isRecord(value) && typeof value["execute"] === "function";

async function setupHistory(options: {
  readonly sessions: Record<string, SessionRecord>;
  readonly onSessionGet?: (sessionID: string) => Promise<unknown> | undefined;
}) {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  let registered: unknown;
  const base = fakeCtx({
    storage,
    sessions: Object.values(options.sessions).map(
      (session): FakeSession & { readonly projectID: string } => ({
        id: session.id,
        projectID: session.projectID,
        ...(session.parentID === undefined
          ? {}
          : { parentID: session.parentID }),
        location: { directory: session.directory },
      }),
    ),
  });
  const baseSession = base.ctx.session;
  const ctx = Object.assign(base.ctx, {
    permission: {
      ...base.ctx.permission,
      assert: () => Promise.resolve(),
    },
    worktree: {
      ...base.ctx.worktree,
      refresh: () => Promise.resolve(),
      list: () =>
        Promise.resolve(
          ["/repo", "/repo/wt"].map((directory) => worktreeInfo(directory)),
        ),
    },
    session: {
      ...baseSession,
      list: () =>
        Promise.resolve({
          data: Object.values(options.sessions).map(sessionInfo),
          cursor: { next: null },
        }),
      get: async ({ sessionID }: { sessionID: string }) => {
        const override = options.onSessionGet?.(sessionID);
        if (override !== undefined) await override;
        return baseSession.get({ sessionID });
      },
      context: () => Promise.resolve([]),
    },
    tool: {
      ...base.ctx.tool,
      transform: (cb: (editor: ToolEditor) => void) => {
        cb({
          list: () => [],
          get: () => undefined,
          namespace: () => undefined,
          add: (tool) => {
            registered = tool;
          },
          update: () => undefined,
          remove: () => undefined,
        });
        return Promise.resolve({ dispose: () => Promise.resolve() });
      },
    },
  });
  const workers = new Workers(ctx, {
    store,
    options: { hosts: [], subagentDepth: 1 },
    ensureRun: () => Promise.reject(new Error("not used")),
    location: () => Promise.reject(new Error("not used")),
  });
  await registerHistoryTool(ctx, store, workers);
  const execute: HistoryExecute = async (input, context) => {
    if (!isRegisteredTool(registered))
      throw new Error("The history tool did not register.");
    const result = await registered.execute(input, context);
    return {
      content:
        typeof result.content === "string"
          ? result.content
          : JSON.stringify(result.content ?? ""),
    };
  };
  return { store, execute };
}

await test("worktrees skips runs whose owner is confirmed SessionNotFoundError and includes project runs", async () => {
  const { store, execute } = await setupHistory({
    sessions: {
      ses_caller: { id: "ses_caller", projectID: "proj_1", directory: "/repo" },
      ses_archived: {
        id: "ses_archived",
        projectID: "proj_1",
        directory: "/repo",
      },
    },
  });
  const archivedRun = await store.createRun("ses_archived");
  await store.putWorker(
    workerRecord(archivedRun.id, "ses_worker_live", "ses_archived"),
  );
  const deletedRun = await store.createRun("ses_deleted");
  await store.putWorker(
    workerRecord(deletedRun.id, "ses_worker_deleted", "ses_deleted"),
  );

  const result = await execute(
    { action: "worktrees" },
    toolContext("ses_caller"),
  );
  const payload: unknown = JSON.parse(result.content);
  const workers =
    isRecord(payload) && Array.isArray(payload["workers"])
      ? payload["workers"]
      : [];
  expect(
    workers.map((entry) =>
      isRecord(entry) && typeof entry["id"] === "string" ? entry["id"] : "",
    ),
  ).toEqual(["ses_worker_live"]);
});

await test("worktrees surfaces non-not-found session lookup failures instead of returning a partial inventory", async () => {
  const outage = Object.assign(new Error("database unavailable"), {
    _tag: "ServiceUnavailableError",
  });
  for (const failure of [outage, new Error("Session not found without tag")]) {
    const { store, execute } = await setupHistory({
      sessions: {
        ses_caller: {
          id: "ses_caller",
          projectID: "proj_1",
          directory: "/repo",
        },
      },
      onSessionGet: (sessionID) =>
        sessionID === "ses_archived" ? Promise.reject(failure) : undefined,
    });
    const archivedRun = await store.createRun("ses_archived");
    await store.putWorker(
      workerRecord(archivedRun.id, "ses_worker_live", "ses_archived"),
    );

    await expect(
      execute({ action: "worktrees" }, toolContext("ses_caller")),
    ).rejects.toBe(failure);
  }
});

await test("context surfaces non-not-found owner lookup errors for local and remote workers", async () => {
  const outage = Object.assign(new Error("session backend timeout"), {
    _tag: "ServiceUnavailableError",
  });
  const { store, execute } = await setupHistory({
    sessions: {
      ses_caller: { id: "ses_caller", projectID: "proj_1", directory: "/repo" },
      ses_local_worker: {
        id: "ses_local_worker",
        projectID: "proj_other",
        directory: "/elsewhere",
      },
    },
    onSessionGet: (sessionID) =>
      sessionID === "ses_owner_err" ? Promise.reject(outage) : undefined,
  });
  const errRun = await store.createRun("ses_owner_err");
  await store.putWorker(
    workerRecord(errRun.id, "ses_local_worker", "ses_owner_err"),
  );
  await store.putWorker(
    workerRecord(errRun.id, "ses_remote_worker", "ses_owner_err", {
      host: { name: "remote-box", url: "http://remote.invalid" },
    }),
  );

  await expect(
    execute(
      { action: "context", sessionID: "ses_local_worker" },
      toolContext("ses_caller"),
    ),
  ).rejects.toBe(outage);
  await expect(
    execute(
      { action: "context", sessionID: "ses_remote_worker" },
      toolContext("ses_caller"),
    ),
  ).rejects.toBe(outage);

  const missingRun = await store.createRun("ses_missing_owner");
  await store.putWorker(
    workerRecord(missingRun.id, "ses_remote_orphan", "ses_missing_owner", {
      host: { name: "remote-box", url: "http://remote.invalid" },
    }),
  );
  await expect(
    execute(
      { action: "context", sessionID: "ses_remote_orphan" },
      toolContext("ses_caller"),
    ),
  ).rejects.toThrow("The host session was not recorded by this project.");
});
