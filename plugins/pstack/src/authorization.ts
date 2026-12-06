/**
 * Scoped worker permissions.
 *
 * Root autonomy stays as upstream wrote it: reversible work proceeds and no new gate is added to the operator's bar.
 * This module adds only what the playbooks rely on and the agent cannot enforce on itself:
 *
 *   - Workers never show the operator a question (worker.md). They hold and report to their parent.
 *   - A held or stopped run's workers make zero writes until the operator releases them.
 *   - A release always asks the operator, so an agent cannot release itself. A configured deny stays final;
 *     OpenCode never runs this hook for one.
 *
 * Permission rules and this hook are not a sandbox. Real trust boundaries need external isolation.
 */
import path from "node:path";
import { type Ctx, getSessionIfFound } from "./host-session.ts";
import { canonicalPath } from "./paths.ts";
import {
  MERGE_ACTION,
  RELEASE_ACTION,
  type RunRecord,
  type RunStore,
  workerBoundary,
} from "./run-state.ts";
import { isRecord } from "./values.ts";

export const UNCHECKED_WRITE_ACTIONS = [
  "opencode_worktree_create",
  "opencode_session_rename",
  "opencode_session_move",
  "opencode_session_interrupt",
  "opencode_artifact_create",
  "opencode_artifact_update",
  "opencode_artifact_delete",
  "automation_create",
  "automation_pause",
  "automation_resume",
  "automation_delete",
  "browser",
  "cd",
  "machine_unforward",
  "console_watch_watch",
  "console_watch_unwatch",
] as const;

export const BLINDING_READ_ACTIONS = [
  "opencode_session_search",
  "opencode_session_read",
] as const;

const UNCHECKED_WRITE_SET: ReadonlySet<string> = new Set(
  UNCHECKED_WRITE_ACTIONS,
);
const BLINDING_READ_SET: ReadonlySet<string> = new Set(BLINDING_READ_ACTIONS);

const HOLD_ALLOWED: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "skill",
  "todowrite",
  "external_directory",
  "pstack_run",
]);
const READ_ONLY = new Set([
  "read",
  "glob",
  "grep",
  "skill",
  "todowrite",
  "external_directory",
]);

const frozenMessage = (run: RunRecord) =>
  `pstack run ${run.id} is ${run.status}: zero writes until the operator releases it. Report where you stand and keep your brief.`;

const isMachinePath = (value: string) =>
  /^[A-Za-z0-9_.-]+:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value);

async function insideCanonical(directory: string, resource: string) {
  if (isMachinePath(resource)) return false;
  const [root, target] = await Promise.all([
    canonicalPath(directory),
    canonicalPath(path.resolve(directory, resource)),
  ]);
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export interface PermissionEvaluation {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  effect: "allow" | "ask" | "deny";
  message?: string;
}

export class Authorization {
  private readonly runs = new Map<string, { runID: string; at: number }>();

  private readonly ctx: Ctx;
  private readonly store: RunStore;

  constructor(ctx: Ctx, store: RunStore) {
    this.ctx = ctx;
    this.store = store;
  }

  private async runOf(sessionID: string): Promise<RunRecord | undefined> {
    const cached = this.runs.get(sessionID);
    if (cached && Date.now() - cached.at < 5_000)
      return this.store.getRun(cached.runID);
    const run = await this.store.runForSession(this.ctx, sessionID);
    if (run) this.runs.set(sessionID, { runID: run.id, at: Date.now() });
    return run;
  }

  async isWorker(sessionID: string) {
    const session = await getSessionIfFound(this.ctx, sessionID);
    if (await workerBoundary(this.ctx, this.store, session)) return true;
    const run = await this.runOf(sessionID);
    if (!run || run.sessionID === sessionID) return false;
    if (await this.store.workerForSession(sessionID)) return true;
    return Boolean(session?.parentID);
  }

  async evaluate(event: PermissionEvaluation) {
    if (event.effect === "deny") return;
    const session = await getSessionIfFound(this.ctx, event.sessionID);
    const scope = await workerBoundary(this.ctx, this.store, session);
    if (scope?.readOnly === true && !READ_ONLY.has(event.action)) {
      event.effect = "deny";
      event.message =
        "This pstack judge is read-only: no writes, shell, subagents, or MCP tools.";
      return;
    }
    const directory = scope?.directory;
    if (
      typeof directory === "string" &&
      directory !== "" &&
      event.action === "edit"
    ) {
      const checks = await Promise.all(
        event.resources.map((resource) => insideCanonical(directory, resource)),
      );
      if (checks.some((ok) => !ok)) {
        event.effect = "deny";
        event.message = `This pstack worker can edit only its own checkout at ${directory}.`;
        return;
      }
    }
    if (scope?.held === true && !HOLD_ALLOWED.has(event.action)) {
      event.effect = "deny";
      event.message =
        "This remote pstack worker is held: zero writes until the operator releases it.";
      return;
    }
    if (event.action === RELEASE_ACTION) {
      if (await this.isWorker(event.sessionID)) {
        event.effect = "deny";
        event.message =
          "A pstack worker cannot ask the operator for a release. Hold, and report the gate to your parent.";
        return;
      }
      event.effect = "ask";
      return;
    }
    if (event.action === MERGE_ACTION) {
      event.effect = (await this.isWorker(event.sessionID)) ? "deny" : "ask";
      return;
    }
    if (event.action === "question" && (await this.isWorker(event.sessionID))) {
      event.effect = "deny";
      event.message =
        "pstack workers never show the operator a question. Make the choice you can undo and say why, or hold and report to your parent.";
      return;
    }
    if (HOLD_ALLOWED.has(event.action)) return;
    const run = await this.frozenWorkerRun(event.sessionID);
    if (!run) return;
    event.effect = "deny";
    event.message = frozenMessage(run);
  }

  private async frozenWorkerRun(sessionID: string) {
    const run = await this.runOf(sessionID);
    if (
      !run ||
      (run.status !== "held" &&
        run.status !== "stopped" &&
        run.status !== "complete")
    )
      return undefined;
    return (await this.isWorker(sessionID)) ? run : undefined;
  }

  async checkTool(sessionID: string, tool: string, input: unknown) {
    const write = UNCHECKED_WRITE_SET.has(tool);
    const sessionRead = BLINDING_READ_SET.has(tool);
    if (!write && !sessionRead && tool !== "shell") return;
    const session = await this.ctx.session.get({ sessionID });
    const boundary = await workerBoundary(this.ctx, this.store, session);
    if (boundary?.readOnly === true && (write || sessionRead))
      throw new Error(
        "This pstack judge is read-only: no writes, shell, subagents, session search, or MCP tools.",
      );
    if (boundary?.held === true && write)
      throw new Error(
        "This remote pstack worker is held: zero writes until the operator releases it.",
      );
    if (write) {
      const run = await this.frozenWorkerRun(sessionID);
      if (run) throw new Error(frozenMessage(run));
    }
    if (typeof boundary?.directory === "string" && boundary.directory !== "")
      await this.checkStartingDirectory(
        boundary.directory,
        session.location.directory,
        tool,
        input,
      );
  }

  private async checkStartingDirectory(
    checkout: string,
    cwd: string,
    tool: string,
    input: unknown,
  ) {
    if (tool !== "cd" && tool !== "shell") return;
    const options = isRecord(input) ? input : {};
    const target =
      tool === "cd"
        ? (options["path"] ?? options["directory"] ?? options["dir"])
        : typeof options["workdir"] === "string"
          ? options["workdir"]
          : cwd;
    if (typeof target !== "string") return;
    const resolved = isMachinePath(target) ? target : path.resolve(cwd, target);
    if (await insideCanonical(checkout, resolved)) return;
    throw new Error(
      tool === "cd"
        ? `This pstack worker must stay inside its own checkout at ${checkout}.`
        : `This pstack worker must start its shell in its own checkout at ${checkout}.`,
    );
  }

  forget(sessionID?: string) {
    if (typeof sessionID === "string" && sessionID !== "")
      this.runs.delete(sessionID);
    else this.runs.clear();
  }
}
