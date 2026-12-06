import { Schema } from "effect";
import {
  type CancellableRequest,
  type Ctx,
  getSessionIfFound,
} from "./host-session.ts";
import { canonicalPath } from "./paths.ts";
import type { RunStore } from "./run-state.ts";
import { nonEmptyString } from "./values.ts";
import { isBusy, type Workers } from "./workers.ts";

const HistoryInput = Schema.Struct({
  action: Schema.Literals(["list", "context", "worktrees"]),
  sessionID: Schema.optionalKey(Schema.String).annotate({
    description:
      "For context: a session in the requested directory or a known worker of this run or a prior run in that directory.",
  }),
  directory: Schema.optionalKey(Schema.String).annotate({
    description:
      "For list/context: an exact directory returned by worktrees. Defaults to the caller's location.",
  }),
  search: Schema.optionalKey(Schema.String).annotate({
    description: "For list: filter the scoped sessions by title.",
  }),
});

type Session = Awaited<ReturnType<Ctx["session"]["get"]>>;

async function runOwnerProject(
  ctx: Ctx,
  store: RunStore,
  runID: string,
  request: CancellableRequest,
) {
  const run = await store.getRun(runID);
  if (!run) return undefined;
  return (await getSessionIfFound(ctx, run.sessionID, request))?.projectID;
}

async function worktreeHistory(
  ctx: Ctx,
  store: RunStore,
  projectID: Session["projectID"],
  request: CancellableRequest,
) {
  await ctx.worktree.refresh({ projectID }, request);
  const inventory = await ctx.worktree.list({ projectID }, request);
  const sessions = [];
  let cursor: string | undefined;
  do {
    const page = await ctx.session.list(
      {
        project: projectID,
        archived: false,
        limit: 100,
        ...(nonEmptyString(cursor) && { cursor }),
      },
      request,
    );
    sessions.push(
      ...page.data.map((session) => ({
        id: session.id,
        title: session.title,
        directory: session.location.directory,
        parentID: session.parentID,
        updated: session.time.updated,
        active: isBusy(session.time),
      })),
    );
    cursor = page.cursor.next ?? undefined;
  } while (nonEmptyString(cursor));
  const sessionIDs = new Set(sessions.map((session) => session.id));
  const runs = [];
  for (const run of await store.allRuns()) {
    request.signal.throwIfAborted();
    if (
      sessionIDs.has(run.sessionID) ||
      (await getSessionIfFound(ctx, run.sessionID, request))?.projectID ===
        projectID
    )
      runs.push(run);
  }
  const recorded = (
    await Promise.all(runs.map((run) => store.listWorkers(run.id)))
  ).flat();
  const recent = new Map<string, number>();
  for (const session of sessions)
    recent.set(
      session.directory,
      Math.max(recent.get(session.directory) ?? 0, session.updated),
    );
  return {
    worktrees: inventory,
    sessions,
    workers: recorded.map(({ id, parentID, directory, state, host }) => ({
      id,
      parentID,
      directory,
      state,
      host: host?.name,
    })),
    lastSessionUpdated: Object.fromEntries(recent),
  };
}

async function scopedHistoryDirectory(
  ctx: Ctx,
  caller: Session,
  directory: string,
  canonicalDirectory: string,
  request: CancellableRequest,
) {
  if (canonicalDirectory === (await canonicalPath(caller.location.directory)))
    return directory;

  const { projectID } = caller;
  const findDirectory = async () => {
    const inventory = await ctx.worktree.list({ projectID }, request);
    const paths = await Promise.all(
      inventory.map((entry) => canonicalPath(entry.directory)),
    );
    return inventory[paths.indexOf(canonicalDirectory)]?.directory;
  };
  const existing = await findDirectory();
  if (existing !== undefined) return existing;

  await ctx.worktree.refresh({ projectID }, request);
  const refreshed = await findDirectory();
  if (refreshed === undefined)
    throw new Error(
      "The directory is not a recorded checkout of the calling project.",
    );
  return refreshed;
}

async function localHistoryContext(
  ctx: Ctx,
  store: RunStore,
  caller: Session,
  sessionID: string,
  canonicalDirectory: string,
  request: CancellableRequest,
) {
  const run = await store.runForSession(ctx, caller.id, request);
  const worker =
    (run ? await store.getWorker(run.id, sessionID) : undefined) ??
    (await store.workerForSession(sessionID));
  const recorded =
    worker !== undefined &&
    (worker.parentID === caller.id ||
      (run?.sessionID === caller.id && worker.runID === run.id) ||
      (await runOwnerProject(ctx, store, worker.runID, request)) ===
        caller.projectID);
  const session = await ctx.session.get({ sessionID }, request);
  const related = session.parentID === caller.id || recorded;
  const sameDir =
    (await canonicalPath(session.location.directory)) === canonicalDirectory;
  if (
    (!recorded && session.projectID !== caller.projectID) ||
    (!related && !sameDir)
  )
    throw new Error(
      "The session is outside the calling project's requested directory and recorded workers.",
    );
  return ctx.session.context({ sessionID: session.id }, request);
}

export function registerHistoryTool(
  ctx: Ctx,
  store: RunStore,
  workers: Workers,
) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "history",
      description: [
        "Read OpenCode's real session records in the calling project. list returns session IDs, directories and times; context returns the selected transcript with tool records.",
        "worktrees refreshes the native worktree inventory and identifies recent and active sessions and their worker descendants. Cross-check it against Git and operator-pinned sessions before deciding what is safe to remove.",
      ].join("\n"),
      input: HistoryInput,
      options: { namespace: "pstack", codemode: false },
      execute: async (input, context) => {
        const { signal } = context;
        const request = { signal };
        const caller = await ctx.session.get(
          { sessionID: context.sessionID },
          request,
        );
        const projectID = caller.projectID;
        const directory = input.directory ?? caller.location.directory;
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: {
            type: "tool",
            messageID: context.messageID,
            id: context.id,
          },
          action: "pstack_history",
          resources: [directory],
          save: [directory],
        });
        signal.throwIfAborted();
        if (input.action === "worktrees") {
          return {
            content: JSON.stringify(
              await worktreeHistory(ctx, store, projectID, request),
            ),
          };
        }
        const worker =
          input.action === "context" && nonEmptyString(input.sessionID)
            ? await store.workerForSession(input.sessionID)
            : undefined;
        if (worker?.host) {
          if (
            worker.parentID !== caller.id &&
            (await runOwnerProject(ctx, store, worker.runID, request)) !==
              projectID
          )
            throw new Error(
              "The host session was not recorded by this project.",
            );
          if (
            nonEmptyString(input.directory) &&
            input.directory !== worker.directory
          )
            throw new Error("The host worker is at a different directory.");
          return {
            content: JSON.stringify(
              await workers.remoteContext(worker, request),
            ),
          };
        }
        const canonicalDirectory = await canonicalPath(directory);
        const scopedDirectory = await scopedHistoryDirectory(
          ctx,
          caller,
          directory,
          canonicalDirectory,
          request,
        );
        if (input.action === "list") {
          const page = await ctx.session.list(
            {
              project: projectID,
              directory: scopedDirectory,
              order: "desc",
              limit: 50,
              ...(nonEmptyString(input.search) && { search: input.search }),
            },
            request,
          );
          return {
            content: JSON.stringify({
              data: page.data.filter(
                (session) =>
                  session.projectID === projectID &&
                  session.location.directory === scopedDirectory,
              ),
            }),
          };
        }
        if (!nonEmptyString(input.sessionID))
          throw new Error("context needs a sessionID.");
        return {
          content: JSON.stringify(
            await localHistoryContext(
              ctx,
              store,
              caller,
              input.sessionID,
              canonicalDirectory,
              request,
            ),
          ),
        };
      },
    });
  });
}
