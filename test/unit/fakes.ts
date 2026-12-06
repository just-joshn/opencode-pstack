import type { ModelInfoLike } from "../../plugins/pstack/src/models.ts";
import type { Ctx } from "../../plugins/pstack/src/host-session.ts";
import type { WorkerRecord } from "../../plugins/pstack/src/run-state.ts";

export const MODEL_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export function modelInfo(
  providerID: string,
  id: string,
  variants: readonly string[] = MODEL_EFFORTS,
  extra: Partial<ModelInfoLike> = {},
): ModelInfoLike {
  return {
    providerID,
    id,
    name: id,
    type: "chat",
    capabilities: { tools: true },
    variants: variants.map((variant) => ({ id: variant })),
    enabled: true,
    ...extra,
  };
}

export function workerRecord(
  runID: string,
  fields: Partial<WorkerRecord> & Pick<WorkerRecord, "id">,
): WorkerRecord {
  return {
    runID,
    parentID: "ses_parent",
    agent: "general",
    description: "worker",
    placement: "here",
    linked: true,
    state: "running",
    created: 1,
    updated: 1,
    ...fields,
  };
}

export const HISTORY_WORKTREE = "/repo/wt";

export const historyWorker = (
  runID: string,
  id: string,
  parentID: string,
  extra: Partial<WorkerRecord> = {},
) =>
  workerRecord(runID, {
    id,
    parentID,
    placement: "worktree",
    directory: HISTORY_WORKTREE,
    state: "idle",
    ...extra,
  });

type Json = Parameters<Ctx["storage"]["set"]>[1];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCtx(value: unknown): value is Ctx {
  return (
    isRecord(value) &&
    isRecord(value["storage"]) &&
    isRecord(value["session"]) &&
    typeof value["rpc"] === "function" &&
    isRecord(value["experimental"])
  );
}

export class MemoryStorage {
  readonly data = new Map<string, Json>();
  get(key: string): Promise<Json | undefined> {
    const value = this.data.get(key);
    return Promise.resolve(
      value === undefined ? undefined : structuredClone(value),
    );
  }
  set(key: string, value: Json): Promise<void> {
    this.data.set(key, structuredClone(value));
    return Promise.resolve();
  }
  remove(key: string): Promise<void> {
    this.data.delete(key);
    return Promise.resolve();
  }
  scan(options: {
    readonly prefix: string;
    readonly after?: string;
    readonly limit?: number;
  }): Promise<{
    entries: { key: string; value: Json }[];
    next?: string;
  }> {
    const limit = options.limit ?? 100;
    const keys = [...this.data.keys()]
      .filter(
        (key) =>
          key.startsWith(options.prefix) &&
          (options.after === undefined || key > options.after),
      )
      .toSorted();
    const page = keys.slice(0, limit);
    const next = page.at(-1);
    return Promise.resolve({
      entries: page.flatMap((key) => {
        const value = this.data.get(key);
        return value === undefined
          ? []
          : [{ key, value: structuredClone(value) }];
      }),
      ...(keys.length > limit && next !== undefined ? { next } : {}),
    });
  }
}

export interface FakeSession {
  readonly id: string;
  readonly parentID?: string;
  readonly metadata?: Record<string, unknown>;
  readonly location?: { readonly directory: string };
  readonly model?: {
    readonly providerID: string;
    readonly id: string;
    readonly variant?: string;
  };
}

export interface FakeMessage {
  readonly type: string;
  readonly text?: string;
  readonly metadata?: Record<string, unknown>;
  readonly content?: readonly { readonly type: string }[];
}

export function fakeCtx(options: {
  readonly storage?: MemoryStorage;
  readonly sessions?: readonly FakeSession[];
  readonly messages?: Record<string, FakeMessage[]>;
  readonly goals?: Record<string, { readonly status: string }>;
  readonly automations?: {
    readonly id: string;
    readonly sessionID?: string;
    readonly status?: string;
    readonly trigger?: { readonly type: string };
    readonly action?: {
      readonly type: string;
      readonly to: { readonly session: string };
    };
  }[];
}) {
  const sessions = new Map(
    (options.sessions ?? []).map((session) => [session.id, session]),
  );
  const messages = options.messages ?? {};
  const automations = options.automations ?? [];
  const synthetic: {
    sessionID: string;
    text: string;
    metadata?: Record<string, unknown>;
  }[] = [];
  const deleted: string[] = [];
  const ctx = {
    storage: options.storage ?? new MemoryStorage(),
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (!session)
          return Promise.reject(
            Object.assign(new Error(`Session not found: ${sessionID}`), {
              _tag: "SessionNotFoundError",
              sessionID,
            }),
          );
        return Promise.resolve(session);
      },
      context: ({ sessionID }: { sessionID: string }) =>
        Promise.resolve(messages[sessionID] ?? []),
      synthetic: (input: {
        sessionID: string;
        text: string;
        metadata?: Record<string, unknown>;
      }) => {
        synthetic.push(input);
        (messages[input.sessionID] ??= []).push({
          type: "synthetic",
          text: input.text,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        });
        return Promise.resolve();
      },
    },
    rpc: () => ({
      get: ({ sessionID }: { sessionID: string }) =>
        Promise.resolve(options.goals?.[sessionID] ?? null),
    }),
    experimental: {
      automation: {
        list: ({ sessionID }: { sessionID?: string }) =>
          Promise.resolve(
            automations.filter(
              (automation) =>
                sessionID === undefined || automation.sessionID === sessionID,
            ),
          ),
        delete: ({ automationID }: { automationID: string }) => {
          deleted.push(automationID);
          const index = automations.findIndex(
            (automation) => automation.id === automationID,
          );
          if (index !== -1) automations.splice(index, 1);
          return Promise.resolve();
        },
      },
    },
  };
  if (!isCtx(ctx)) throw new Error("fakeCtx did not build a context");
  return {
    ctx,
    sessions,
    messages,
    synthetic,
    deleted,
    automations,
  };
}
