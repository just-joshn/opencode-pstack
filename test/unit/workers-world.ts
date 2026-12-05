import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Effect } from "effect";
import type { ModelInfoLike } from "../../plugins/pstack/src/model-roles/models.ts";
import {
  type Ctx,
  RunStore,
  type WorkerRecord,
} from "../../plugins/pstack/src/run-state.ts";
import type { RoleAgents } from "../../plugins/pstack/src/model-roles/role-agents.ts";
import {
  type TranscriptMessage,
  type SpawnInput,
  type WorkerDeps,
  type WorkerOptions,
  Workers,
} from "../../plugins/pstack/src/workers.ts";
import { capture } from "../process.ts";
import { MemoryStorage } from "./fakes.ts";
import { io, stub } from "./strict.ts";

export async function git(cwd: string, ...args: string[]) {
  const { code, stdout, stderr } = await capture(["git", "-C", cwd, ...args], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

const identity = ["-c", "user.email=t@example.invalid", "-c", "user.name=t"];

export async function commitAll(repo: string, message: string) {
  await git(repo, ...identity, "add", ".");
  await git(repo, ...identity, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

export async function makeRepo(parent: string, name: string) {
  const repo = path.join(parent, name);
  await mkdir(repo);
  await writeFile(path.join(repo, "README.md"), "fixture\n");
  await git(repo, "init", "-q", "-b", "main");
  await commitAll(repo, "init");
  return repo;
}

export interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly nextWorktree: () => number;
  readonly dispose: () => Promise<void>;
}

export async function fixture(): Promise<Fixture> {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "oc-pstack-workers-")),
  );
  const project = await makeRepo(root, "project");
  const saved = process.env["XDG_CONFIG_HOME"];
  const savedDir = process.env["OPENCODE_CONFIG_DIR"];
  process.env["XDG_CONFIG_HOME"] = path.join(root, "config");
  delete process.env["OPENCODE_CONFIG_DIR"];
  let worktrees = 0;
  return {
    root,
    project,
    nextWorktree: () => ++worktrees,
    dispose: async () => {
      if (saved === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = saved;
      if (savedDir !== undefined) process.env["OPENCODE_CONFIG_DIR"] = savedDir;
      await rm(root, { recursive: true, force: true });
    },
  };
}

const LADDER = ["low", "medium", "high", "xhigh"];

export function chat(
  providerID: string,
  id: string,
  variants: readonly string[] = LADDER,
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

export const CATALOG: readonly ModelInfoLike[] = [
  chat("anthropic", "claude-opus-5-5"),
  chat("anthropic", "claude-opus-5-5-fast", LADDER, {
    modelID: "claude-opus-5-5",
    body: { speed: "fast" },
  }),
  chat("anthropic", "claude-fable-5-2"),
  chat("google", "gemini-4-neon"),
  chat("openai", "gpt-6-terra"),
];

export interface AgentLike {
  [key: string]: unknown;
  id: string;
  mode?: string;
  model?: { providerID: string; id: string; variant?: string };
}

export interface RegisteredTool {
  name: string;
  description: string;
  options: unknown;
  execute: (input: SpawnInput, context: ToolContext) => Promise<unknown>;
}

interface CreateInput {
  [key: string]: unknown;
  id: string;
  parentID?: string;
  agent?: string;
  location?: { directory: string };
  model?: unknown;
  metadata?: unknown;
}

export interface Log {
  created: Record<string, unknown>[];
  removed: string[];
  moved: { sessionID: string; directory: string }[];
  prompted: { sessionID: string; text: string }[];
  synthetic: { sessionID: string; id?: string; text: string }[];
  switched: { sessionID: string; agent: string }[];
  interrupted: { sessionID: string; resume?: boolean }[];
  tools: { name: string; input: Record<string, unknown> }[];
  worktreesCreated: Record<string, unknown>[];
  worktreesRemoved: string[];
  locations: string[];
  permissions: { action: string; resources: readonly string[] }[];
}

export interface WorldOptions {
  readonly move?: "apply" | "never" | "refuse" | "cancel";
  readonly catalog?: readonly ModelInfoLike[];
  readonly agents?: Record<string, AgentLike>;
  readonly parentModel?: { providerID: string; id: string; variant?: string };
  readonly callerMetadata?: Record<string, unknown>;
  readonly callerParent?: string;
  readonly hosts?: WorkerOptions["hosts"];
  readonly subagentDepth?: number;
  readonly project?: string;
  readonly projectID?: string;
}

export function world(fx: Fixture, options: WorldOptions = {}) {
  const controller = new AbortController();
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const sessions = new Map<string, Record<string, unknown>>();
  const transcripts: Record<string, TranscriptMessage[]> = {};
  const agents: Record<string, AgentLike> = {
    general: { id: "general", mode: "subagent" },
    "poteto-agent": { id: "poteto-agent", mode: "subagent" },
    build: { id: "build", mode: "primary" },
    ...options.agents,
  };
  const project = options.project ?? fx.project;
  const log: Log = {
    created: [],
    removed: [],
    moved: [],
    prompted: [],
    synthetic: [],
    switched: [],
    interrupted: [],
    tools: [],
    worktreesCreated: [],
    worktreesRemoved: [],
    locations: [],
    permissions: [],
  };
  const failures = {
    sessionGet: new Map<string, Error>(),
    context: new Map<string, Error>(),
    permission: new Set<string>(),
  };
  sessions.set("ses_parent", {
    id: "ses_parent",
    projectID: options.projectID ?? "prj",
    location: { directory: project },
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    ...(options.parentModel ? { model: options.parentModel } : {}),
    ...(options.callerMetadata ? { metadata: options.callerMetadata } : {}),
    ...(options.callerParent === undefined
      ? {}
      : { parentID: options.callerParent }),
  });
  let models = [...(options.catalog ?? CATALOG)];
  const notFound = (sessionID: string) =>
    Object.assign(new Error(`Session not found: ${sessionID}`), {
      _tag: "SessionNotFoundError",
      sessionID,
    });
  const rawCtx = {
    storage,
    location: { directory: project, project: { directory: project } },
    app: { version: "2.4.3" },
    session: {
      get: io(({ sessionID }: { sessionID: string }) => {
        const failure = failures.sessionGet.get(sessionID);
        if (failure) throw failure;
        const session = sessions.get(sessionID);
        if (!session) throw notFound(sessionID);
        return session;
      }),
      create: io((input: CreateInput) => {
        log.created.push(input);
        const parent =
          input.parentID === undefined
            ? undefined
            : sessions.get(input.parentID);
        const session = {
          id: input.id,
          projectID: options.projectID ?? "prj",
          ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
          ...(input.agent === undefined ? {} : { agent: input.agent }),
          location: input.location ??
            parent?.["location"] ?? { directory: project },
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        };
        sessions.set(input.id, session);
        transcripts[input.id] = [];
        return session;
      }),
      remove: io(({ sessionID }: { sessionID: string }) => {
        log.removed.push(sessionID);
        sessions.delete(sessionID);
      }),
      move: io((input: { sessionID: string; directory: string }) => {
        log.moved.push(input);
        const mode = options.move ?? "apply";
        if (mode === "refuse") throw new Error("Directory does not exist");
        if (mode === "cancel")
          controller.abort(new Error("The caller cancelled placement"));
        if (mode === "apply")
          sessions.set(input.sessionID, {
            ...sessions.get(input.sessionID),
            location: { directory: input.directory },
          });
      }),
      prompt: io((input: { sessionID: string; text: string }) => {
        log.prompted.push(input);
        transcripts[input.sessionID]?.push({
          id: `msg_user_${String(log.prompted.length)}`,
          type: "user",
        });
      }),
      context: io(({ sessionID }: { sessionID: string }) => {
        const failure = failures.context.get(sessionID);
        if (failure) throw failure;
        if (!sessions.has(sessionID)) throw notFound(sessionID);
        return transcripts[sessionID] ?? [];
      }),
      synthetic: io(
        (input: { sessionID: string; id?: string; text: string }) => {
          log.synthetic.push(input);
        },
      ),
      switchAgent: io((input: { sessionID: string; agent: string }) => {
        log.switched.push(input);
        const session = sessions.get(input.sessionID);
        if (session)
          sessions.set(input.sessionID, { ...session, agent: input.agent });
      }),
      interrupt: io((input: { sessionID: string; resume?: boolean }) => {
        log.interrupted.push(input);
      }),
      list: io(({ parentID }: { parentID?: string }) => ({
        data: [...sessions.values()].filter(
          (session) => session["parentID"] === parentID,
        ),
        cursor: { next: null },
      })),
    },
    worktree: {
      create: async (input: Record<string, unknown>) => {
        log.worktreesCreated.push(input);
        const n = fx.nextWorktree();
        const directory = path.join(fx.root, `wt-${String(n)}`);
        const branch = input["branch"];
        await git(
          project,
          "worktree",
          "add",
          "-q",
          ...(typeof branch === "string"
            ? ["--detach", directory, branch]
            : ["-b", `wt-${String(n)}`, directory]),
        );
        return { directory };
      },
      remove: io(({ directory }: { directory: string }) => {
        log.worktreesRemoved.push(directory);
      }),
    },
    permission: {
      assert: io((input: { action: string; resources: readonly string[] }) => {
        if (failures.permission.has(input.action))
          throw new Error(`permission denied: ${input.action}`);
        log.permissions.push({
          action: input.action,
          resources: input.resources,
        });
      }),
    },
    agent: {
      get: io(({ agentID }: { agentID: string }) => {
        const agent = agents[agentID];
        if (!agent) throw new Error(`Agent not found: ${agentID}`);
        return { data: agent };
      }),
      list: io(({ location }: { location: { directory: string } }) => ({
        location: { directory: location.directory },
      })),
    },
    model: { list: io(() => ({ data: models })) },
    plugin: {
      list: io(() => ({
        data: [{ id: "pstack", state: { status: "active" } }],
      })),
    },
    tool: {
      transform: (apply: (editor: object) => void) => {
        apply({
          namespace: (definition: Record<string, unknown>) => {
            log.tools.push({ name: "namespace", input: definition });
          },
          add: (definition: RegisteredTool) => {
            registered.push(definition);
          },
        });
        return () => undefined;
      },
    },
  };
  const ctx = stub<Ctx>(rawCtx, [
    "storage",
    "location",
    "app",
    "session",
    "worktree",
    "permission",
    "agent",
    "model",
    "plugin",
    "tool",
  ]);
  const registered: RegisteredTool[] = [];
  const toolCall = (name: string, input: Record<string, unknown>) => {
    log.tools.push({ name, input });
    const given = input["sessionID"];
    const sessionID = typeof given === "string" ? given : "ses_native_child";
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, {
        id: sessionID,
        projectID: "prj",
        parentID: "ses_parent",
        location: { directory: project },
      });
      transcripts[sessionID] ??= [];
    }
    return Effect.succeed({
      content: [{ type: "text", text: `started ${sessionID}` }],
      metadata: { sessionID, status: "running" },
    });
  };
  const hooks = {
    toolCall: toolCall as (
      name: string,
      input: Record<string, unknown>,
    ) => Effect.Effect<unknown, unknown>,
  };
  const context = stub<ToolContext>(
    {
      signal: controller.signal,
      sessionID: "ses_parent",
      agent: "build",
      messageID: "msg_parent",
      id: "call_1",
      tool: {
        call: (name: string, input: Record<string, unknown>) =>
          hooks.toolCall(name, input),
      },
    },
    ["signal", "sessionID", "agent", "messageID", "id", "tool"],
  );
  const make = (
    extra: {
      roleAgents?: RoleAgents;
      hosts?: WorkerOptions["hosts"];
      subagentDepth?: number;
      watchTimeout?: number;
      moveTimeout?: number;
      location?: WorkerDeps["location"];
      ctx?: Ctx;
    } = {},
  ) =>
    new Workers(extra.ctx ?? ctx, {
      store,
      options: {
        hosts: extra.hosts ?? options.hosts ?? [],
        subagentDepth: extra.subagentDepth ?? options.subagentDepth ?? 2,
      },
      ...(extra.roleAgents ? { roleAgents: extra.roleAgents } : {}),
      ensureRun: (sessionID) => store.ensureRun(sessionID),
      location:
        extra.location ??
        (async (directory: string, agentID: string) => {
          log.locations.push(directory);
          return {
            agent: (await ctx.agent.get({ agentID })).data,
            models: await ctx.model.list(),
          };
        }),
      moveTimeout: extra.moveTimeout ?? 300,
      ...(extra.watchTimeout === undefined
        ? {}
        : { watchTimeout: extra.watchTimeout }),
    });
  return {
    store,
    sessions,
    transcripts,
    agents,
    log,
    failures,
    ctx,
    context,
    hooks,
    registered,
    controller,
    workers: make,
    setCatalog: (next: readonly ModelInfoLike[]) => {
      models = [...next];
    },
  };
}

export type World = ReturnType<typeof world>;

export const spawnInput = (extra: Partial<SpawnInput> = {}): SpawnInput => ({
  agent: "general",
  description: "worker",
  prompt: "do the task",
  ...extra,
});

export const finished = (
  reply: string,
  idle: string,
  outcome = "succeeded",
  error?: TranscriptMessage["error"],
  created = 1_796_000_000_000,
): TranscriptMessage[] => [
  {
    id: `${idle}_reply`,
    type: "assistant",
    content: [{ type: "text", text: reply }],
  },
  {
    id: idle,
    type: "idle",
    time: { created },
    outcome,
    ...(error ? { error } : {}),
  },
];

export function workerRecord(
  runID: string,
  extra: Partial<WorkerRecord> & Pick<WorkerRecord, "id">,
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
    ...extra,
  };
}
