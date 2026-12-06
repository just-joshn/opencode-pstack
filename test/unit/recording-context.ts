import type { ToolContext } from "@opencode/plugin/promise/tool";
import type { Ctx } from "../../plugins/pstack/src/run-state.ts";
import { MemoryStorage } from "./fakes.ts";

export interface HarnessSession {
  readonly id: string;
  readonly parentID?: string;
  readonly projectID?: string;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly location?: { readonly directory: string };
  readonly time?: { readonly created: number; readonly updated: number };
}

export interface PermissionCall {
  readonly sessionID: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save: readonly string[];
  readonly metadata?: Record<string, unknown>;
}

export interface ToolResult {
  readonly content: string;
  readonly metadata?: Record<string, unknown>;
}

export type ToolExecute<Input> = (
  input: Input,
  context: ToolContext,
) => Promise<ToolResult>;

const hasKeys = (value: unknown, keys: readonly string[]) =>
  typeof value === "object" &&
  value !== null &&
  keys.every((key) => key in value);

const isCtx = (value: unknown): value is Ctx =>
  hasKeys(value, ["storage", "session", "permission", "tool"]);

const isToolContext = (value: unknown): value is ToolContext =>
  hasKeys(value, ["sessionID", "agent", "messageID", "id", "signal"]);

const isExecute = <Input>(value: unknown): value is ToolExecute<Input> =>
  typeof value === "function";

export function asCtx(value: unknown): Ctx {
  if (!isCtx(value)) throw new Error("The fake plugin context is incomplete.");
  return value;
}

export function toolContext(
  sessionID: string,
  signal = new AbortController().signal,
): ToolContext {
  const context: unknown = {
    sessionID,
    agent: "general",
    messageID: "msg_1",
    id: "call_1",
    signal,
  };
  if (!isToolContext(context))
    throw new Error("The fake tool context is incomplete.");
  return context;
}

export const sessionNotFound = (sessionID: string) =>
  Object.assign(new Error(`Session not found: ${sessionID}`), {
    _tag: "SessionNotFoundError",
    sessionID,
  });

export function toolHarness(
  options: {
    readonly storage?: MemoryStorage;
    readonly sessions?: readonly HarnessSession[];
    readonly onPermission?: (call: PermissionCall) => Promise<void> | void;
  } = {},
) {
  const storage = options.storage ?? new MemoryStorage();
  const sessions = new Map<string, HarnessSession>(
    (options.sessions ?? []).map((session) => [session.id, session]),
  );
  const permissionCalls: PermissionCall[] = [];
  const updates: { sessionID: string; metadata: Record<string, unknown> }[] =
    [];
  let registered: { execute: unknown } | undefined;
  const ctx = asCtx({
    storage,
    permission: {
      assert: async (call: PermissionCall) => {
        permissionCalls.push(call);
        await options.onPermission?.(call);
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        return session
          ? Promise.resolve(session)
          : Promise.reject(sessionNotFound(sessionID));
      },
      update: (input: {
        sessionID: string;
        metadata: Record<string, unknown>;
      }) => {
        updates.push(input);
        const session = sessions.get(input.sessionID);
        if (session)
          sessions.set(input.sessionID, {
            ...session,
            metadata: input.metadata,
          });
        return Promise.resolve();
      },
    },
    tool: {
      transform: (
        callback: (editor: {
          add: (tool: { execute: unknown }) => void;
        }) => void,
      ) => {
        callback({
          add: (tool) => {
            registered = tool;
          },
        });
        return Promise.resolve();
      },
    },
  });
  return {
    ctx,
    storage,
    sessions,
    permissionCalls,
    updates,
    tool: <Input>() => {
      const execute = registered?.execute;
      if (!isExecute<Input>(execute))
        throw new Error("No tool was registered.");
      return execute;
    },
  };
}
