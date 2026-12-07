import { mock } from "node:test";
import { OpenCode } from "@opencode/client";
import { release } from "../../plugins/pstack/src/rpc.js";
import type { ModelInfoLike } from "../../plugins/pstack/src/models.ts";
import type { HostOption } from "../../plugins/pstack/src/workers.ts";
import { MODEL_EFFORTS, modelInfo } from "./fakes.ts";
import { io } from "./strict.ts";
import {
  type Fixture,
  git,
  world,
  type WorldOptions,
} from "./workers-world.ts";

const REMOTE_URL = "https://example.invalid/org/repo.git";

export const PARENT_MODEL = {
  providerID: "anthropic",
  id: "claude-opus-5-5",
  variant: "high",
};

export const BOX: HostOption = {
  name: "box",
  url: "https://box.invalid",
  directory: "/srv/host",
};

export async function addFixtureRemote(fx: Fixture) {
  await git(fx.project, "remote", "add", "origin", REMOTE_URL);
  return git(fx.project, "rev-parse", "HEAD");
}

interface RemoteMessage {
  id?: string;
  type: string;
  exit?: number;
  output?: { output: string };
  time?: { created: number };
  outcome?: string;
  content?: unknown;
  error?: Record<string, unknown>;
}

interface RemoteSession {
  id: string;
  title?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  location: { directory: string };
  metadata?: Record<string, unknown>;
}

export interface HostScript {
  readonly sha: string;
  readonly version?: string;
  readonly fetchRemotes?: string;
  readonly workerRules?: string;
  readonly models?: readonly ModelInfoLike[];
  readonly agentModel?: { providerID: string; id: string; variant?: string };
  readonly agentMode?: string;
  readonly fetchedSha?: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly directory?: string;
}

export const CHAT_MODELS: readonly ModelInfoLike[] = [
  modelInfo("anthropic", "claude-opus-5-5", MODEL_EFFORTS, { name: "opus" }),
];

export function remoteHost(script: HostScript) {
  const sessions = new Map<string, RemoteSession>();
  const messages = new Map<string, RemoteMessage[]>();
  const calls: string[] = [];
  const commands: string[] = [];
  const prompts: { sessionID: string; text: string }[] = [];
  const controls: Record<string, unknown>[] = [];
  const failing = new Set<string>();
  const hostDirectory = script.directory ?? "/srv/host";
  const worktree = `${hostDirectory}-wt`;
  const state = {
    models: [...(script.models ?? CHAT_MODELS)],
    treeWorkers: [] as Record<string, unknown>[],
    treeUnreachable: [] as string[],
    events: [] as Record<string, unknown>[],
    streams: 0,
    /** How many `model.list` calls answer with an empty catalog, as a host that is still loading does. */
    loadingPolls: 0,
    worktreeRequests: [] as Record<string, unknown>[],
    worktrees: [] as { directory: string }[],
    worktreesRemoved: [] as string[],
    jobs: [] as { id: string }[],
    cancelled: [] as string[],
    controlFailures: [] as string[],
    onControl: undefined as (() => Promise<void>) | undefined,
    wake: undefined as (() => void) | undefined,
  };
  const check = (name: string) => {
    calls.push(name);
    if (failing.has(name)) throw new Error(`${name} failed`);
  };
  const notFound = (sessionID: string) =>
    Object.assign(new Error(`Session not found: ${sessionID}`), {
      _tag: "SessionNotFoundError",
      sessionID,
    });
  const output = (text: string) => ({ output: text });
  const shell = (sessionID: string, id: string, command: string) => {
    commands.push(command);
    const reply = (text: string, exit = 0): RemoteMessage => ({
      id,
      type: "shell",
      exit,
      output: output(text),
    });
    const list = messages.get(sessionID) ?? [];
    messages.set(sessionID, list);
    if (command.includes("git remote -v"))
      list.push(
        reply(script.fetchRemotes ?? `origin\t${REMOTE_URL} (fetch)\n`),
      );
    else if (command.includes("git fetch"))
      list.push(reply(script.fetchedSha ?? script.sha));
    else if (command.includes("git rev-parse --verify HEAD"))
      list.push(reply(script.headSha ?? script.sha));
    else if (command.includes("git branch --show-current"))
      list.push(reply(script.branch ?? ""));
    else if (command.includes("update-ref -d") && failing.has("update-ref"))
      list.push(reply("cannot lock ref", 1));
    else if (failing.has(`shell:${command.split(" ").slice(0, 2).join(" ")}`))
      list.push(reply("boom", 1));
    else list.push(reply(""));
  };
  const client = {
    server: {
      info: io(() => {
        check("server.info");
        return { version: script.version ?? "2.4.3" };
      }),
    },
    location: {
      get: io(() => {
        check("location.get");
        return {
          project: { id: "prj_remote" },
          directory: hostDirectory,
        };
      }),
    },
    worktree: {
      create: io((input: Record<string, unknown>) => {
        state.worktreeRequests.push(input);
        check("worktree.create");
        // The host carried the request out, but its reply never arrived.
        if (failing.has("worktree.reply-lost")) {
          state.worktrees.push({
            directory: `${worktree}/${String(input["name"])}`,
          });
          throw new Error("worktree.create reply lost");
        }
        state.worktrees.push({ directory: worktree });
        return { directory: worktree };
      }),
      remove: io(({ directory }: { directory: string }) => {
        check("worktree.remove");
        state.worktrees = state.worktrees.filter(
          (entry) => entry.directory !== directory,
        );
        state.worktreesRemoved.push(directory);
      }),
      list: io(() => {
        check("worktree.list");
        return [{ directory: hostDirectory }, ...state.worktrees];
      }),
    },
    session: {
      create: io(
        (input: RemoteSession & { location: { directory: string } }) => {
          check("session.create");
          const session: RemoteSession = {
            id: input.id,
            location: { directory: input.location.directory },
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.metadata ? { metadata: input.metadata } : {}),
          };
          sessions.set(input.id, session);
          if (!messages.has(input.id)) messages.set(input.id, []);
          return session;
        },
      ),
      get: io(({ sessionID }: { sessionID: string }) => {
        check("session.get");
        const session = sessions.get(sessionID);
        if (!session) throw notFound(sessionID);
        return session;
      }),
      remove: io(({ sessionID }: { sessionID: string }) => {
        check("session.remove");
        if (!sessions.delete(sessionID)) throw notFound(sessionID);
      }),
      shell: io(
        ({
          sessionID,
          id,
          command,
        }: {
          sessionID: string;
          id: string;
          command: string;
        }) => {
          check("session.shell");
          shell(sessionID, id, command);
        },
      ),
      context: io(({ sessionID }: { sessionID: string }) => {
        check("session.context");
        return messages.get(sessionID) ?? [];
      }),
      switchAgent: io(
        ({ sessionID, agent }: { sessionID: string; agent: string }) => {
          check("session.switchAgent");
          const session = sessions.get(sessionID);
          if (session) session.agent = agent;
        },
      ),
      switchModel: io(
        ({
          sessionID,
          model,
        }: {
          sessionID: string;
          model: RemoteSession["model"];
        }) => {
          check("session.switchModel");
          const session = sessions.get(sessionID);
          if (session && model) {
            if (failing.has("forget-model")) delete session.model;
            else session.model = model;
          }
        },
      ),
      prompt: io(({ sessionID, text }: { sessionID: string; text: string }) => {
        check("session.prompt");
        prompts.push({ sessionID, text });
        const list = messages.get(sessionID) ?? [];
        list.push({
          id: `msg_remote_user_${String(prompts.length)}`,
          type: "user",
        });
        messages.set(sessionID, list);
      }),
      interrupt: io(() => {
        check("session.interrupt");
      }),
    },
    agent: {
      get: io(({ agentID }: { agentID: string }) => {
        check("agent.get");
        return {
          data: {
            id: agentID,
            mode: script.agentMode ?? "subagent",
            ...(script.agentModel ? { model: script.agentModel } : {}),
          },
        };
      }),
    },
    model: {
      list: io(() => {
        check("model.list");
        if (state.loadingPolls > 0) {
          state.loadingPolls--;
          return { data: [] };
        }
        return { data: state.models };
      }),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => {
        check("event.subscribe");
        state.streams++;
        let cursor = -1;
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          async next() {
            for (;;) {
              if (signal.aborted)
                return { done: true as const, value: undefined };
              if (failing.has("stream")) {
                failing.delete("stream");
                throw new Error("stream dropped");
              }
              const value =
                cursor < 0
                  ? { type: "server.connected" }
                  : state.events[cursor];
              if (value) {
                cursor++;
                return { done: false as const, value };
              }
              await new Promise<void>((resolve) => {
                state.wake = resolve;
                signal.addEventListener(
                  "abort",
                  () => {
                    resolve();
                  },
                  {
                    once: true,
                  },
                );
              });
            }
          },
        };
      },
    },
    experimental: {
      job: {
        list: io(() => {
          check("job.list");
          return state.jobs;
        }),
        cancel: io(({ id }: { id: string }) => {
          check("job.cancel");
          state.cancelled.push(id);
        }),
      },
    },
    rpc: () => ({
      identity: io(() => {
        check("rpc.identity");
        return {
          ...release,
          ...(failing.has("identity-mismatch") ? { version: "0.0.0" } : {}),
          workerRules:
            script.workerRules ?? "/srv/pkg/skills/poteto-mode/worker.md",
        };
      }),
      controlWorker: async (input: Record<string, unknown>) => {
        check("rpc.controlWorker");
        controls.push(input);
        await state.onControl?.();
        return { failures: [...state.controlFailures] };
      },
      workerTree: io(() => {
        check("rpc.workerTree");
        return {
          workers: state.treeWorkers,
          unreachable: state.treeUnreachable,
        };
      }),
    }),
  };
  return {
    client,
    sessions,
    messages,
    calls,
    commands,
    prompts,
    controls,
    state,
    push: (event: Record<string, unknown>) => {
      state.events.push(event);
      state.wake?.();
    },
    fail: (...names: string[]) => {
      for (const name of names) failing.add(name);
    },
    heal: (name: string) => failing.delete(name),
    directory: worktree,
    hostDirectory,
  };
}

export type RemoteHost = ReturnType<typeof remoteHost>;

export function useRemoteHosts(hosts: Record<string, RemoteHost>) {
  return mock.getter(
    OpenCode,
    "make",
    () => (options: { readonly baseUrl: string }) => {
      const found = hosts[options.baseUrl];
      if (found === undefined)
        throw new Error(`no scripted host at ${options.baseUrl}`);
      return found.client;
    },
  );
}

export function remoteWorkerWorld(
  fx: Fixture,
  script: HostScript,
  options: WorldOptions,
  watchTimeout: number,
) {
  const host = remoteHost(script);
  const w = world(fx, { hosts: [BOX], parentModel: PARENT_MODEL, ...options });
  const spy = useRemoteHosts({ [BOX.url]: host });
  const workers = w.workers({ watchTimeout });
  return {
    w,
    host,
    workers,
    done: () => {
      workers.dispose();
      spy.mock.restore();
    },
  };
}
