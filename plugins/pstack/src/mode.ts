import { Message } from "@opencode/ai";
import { isSessionNotFoundError } from "@opencode/client";
import { Skill } from "@opencode/plugin";
import type {
  SessionContext,
  SessionPrompt,
} from "@opencode/plugin/promise/session";
import { messageID, type Ctx } from "./host-session.ts";
import { requireTodo } from "./models.ts";
import {
  assertSkill,
  type CommandInput,
  type CommandSpec,
  skillRefused,
  withPromptText,
} from "./resources.ts";
import {
  OPEN_STATUSES,
  type QueuedTask,
  type RunRecord,
  type RunStore,
} from "./run-state.ts";
import { isRecord, nonEmptyString } from "./values.ts";

export const MODE_ENTRY = "pstack-mode";
export const MODELS_ENTRY = "pstack-models";
export const MODE_SKILL = Skill.ID.make("poteto-mode");

const USAGE =
  "Usage: /poteto-mode <task> | /poteto-mode --on [task] | /poteto-mode --off [message]";
const MODE_INSTRUCTION = [
  "The user enabled `/poteto-mode --on` for this session. Follow the `poteto-mode` skill for every task until the user runs `/poteto-mode --off`.",
  "At the start of each task, load the `poteto-mode` skill by ID with the `skill` tool unless it was already attached to that task.",
  "If OpenCode denies the skill or it is unavailable, report that instead of reading a packaged copy directly.",
].join("\n");

export interface ModeArgs {
  readonly kind: "on" | "off" | "task" | "empty";
  readonly rest: string;
}

export function parseModeArgs(text: string): ModeArgs {
  const trimmed = text.trim();
  const flag = /^(--on|--off)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (flag)
    return {
      kind: flag[1] === "--on" ? "on" : "off",
      rest: (flag[2] ?? "").trim(),
    };
  return trimmed === ""
    ? { kind: "empty", rest: "" }
    : { kind: "task", rest: trimmed };
}

type Prompt = CommandInput["prompt"];
type ModeRecord = Awaited<ReturnType<RunStore["getMode"]>>;

const hasAttachments = (prompt: Prompt) =>
  [prompt.files, prompt.agents, prompt.skills].some(
    (items) => items !== undefined && items.length > 0,
  );

export interface ModeDeps {
  readonly store: RunStore;
  readonly modelsText: () => Promise<string>;
  readonly onRunClosed: (run: RunRecord) => Promise<void>;
  /** Interrupts the workers of a run that turning the mode off paused. */
  readonly onRunPaused?: (run: RunRecord) => Promise<readonly string[]>;
  readonly onRunChanged?: (sessionID: string) => void;
}

export class ModeController {
  private readonly ctx: Ctx;
  private readonly deps: ModeDeps;

  constructor(ctx: Ctx, deps: ModeDeps) {
    this.ctx = ctx;
    this.deps = deps;
  }

  private putModeEntry(sessionID: string) {
    return this.ctx.session.instructions.entry.put({
      sessionID,
      key: MODE_ENTRY,
      value: MODE_INSTRUCTION,
    });
  }

  async restorePersistentEntries() {
    for (const { sessionID, record } of await this.deps.store.allModes()) {
      if (record.mode !== "persistent") continue;
      await this.deps.store.withModeChange(sessionID, async () => {
        if ((await this.deps.store.getMode(sessionID))?.mode === "persistent") {
          await this.putModeEntry(sessionID).catch((error: unknown) => {
            if (!isSessionNotFoundError(error)) throw error;
          });
        }
      });
    }
  }

  command(): CommandSpec {
    return {
      name: MODE_SKILL,
      description:
        "poteto's agent style for one task, or --on and --off to keep it for the whole session",
      execute: (input) => this.execute(input),
    };
  }

  async execute(input: CommandInput) {
    const args = parseModeArgs(input.prompt.text);
    if (args.kind === "off")
      return this.deps.store.withModeChange(input.sessionID, () =>
        this.turnOff(input, args.rest),
      );
    if (args.kind === "empty" && !hasAttachments(input.prompt))
      throw new Error(USAGE);
    await requireTodo(this.ctx);
    await assertSkill(this.ctx, input.sessionID, MODE_SKILL);
    return this.deps.store.withModeChange(input.sessionID, () =>
      args.kind === "on"
        ? this.turnOn(input, args.rest)
        : this.startRun(input, args.rest),
    );
  }

  private runOf(mode: ModeRecord) {
    return nonEmptyString(mode?.runID)
      ? this.deps.store.getRun(mode.runID)
      : Promise.resolve(undefined);
  }

  private async retire(previous: RunRecord | undefined) {
    if (previous?.stopCleanupPending) await this.deps.onRunClosed(previous);
    if (!previous || !OPEN_STATUSES.has(previous.status)) return;
    const closed = await this.deps.store.updateRun(previous.id, (run) =>
      OPEN_STATUSES.has(run.status)
        ? {
            ...run,
            status: "stopped",
            stopCleanupPending: true,
            reason: "superseded by a new /poteto-mode run",
            wake: { ...run.wake, idle: false },
          }
        : run,
    );
    if (closed?.stopCleanupPending) await this.deps.onRunClosed(closed);
  }

  private async supersede(sessionID: string) {
    const mode = await this.deps.store.getMode(sessionID);
    await this.retire(await this.runOf(mode));
    return mode;
  }

  private async startRun(input: CommandInput, text: string) {
    const sessionID = input.sessionID;
    const queued = input.delivery === "queue";
    const mode = await this.deps.store.getMode(sessionID);
    const previous = queued ? undefined : await this.runOf(mode);
    const persistent = mode?.mode === "persistent";
    const run = await this.deps.store.createRun(
      sessionID,
      queued ? { status: "queued" } : {},
    );
    const kind = persistent ? "persistent" : "one-shot";
    const prompt = withPromptText(input.prompt, text);
    const skills = prompt.skills ?? [];
    const inboxID = queued ? messageID(run.created, run.id) : undefined;
    try {
      if (inboxID !== undefined)
        await this.deps.store.putQueued(sessionID, [
          ...(await this.deps.store.getQueued(sessionID)),
          { runID: run.id, inboxID },
        ]);
      else {
        await this.deps.store.putMode(sessionID, {
          mode: kind,
          runID: run.id,
        });
        this.deps.onRunChanged?.(sessionID);
      }
      await this.ensureModelsEntry(sessionID);
      await this.ctx.session.prompt({
        ...prompt,
        sessionID,
        ...(inboxID === undefined ? {} : { id: inboxID }),
        skills: skills.some((skill) => skill.id === MODE_SKILL)
          ? skills
          : [...skills, { id: MODE_SKILL }],
        metadata: { pstack: { runID: run.id, mode: kind } },
        delivery: input.delivery,
      });
    } catch (error) {
      await this.deps.store.updateRun(run.id, (current) => ({
        ...current,
        status: "stopped",
        reason: "OpenCode did not admit the task",
      }));
      if (queued) {
        await this.dropQueued(sessionID, (task) => task.runID === run.id);
        await this.releaseIdleModelsEntry(sessionID);
      } else if ((await this.deps.store.getMode(sessionID))?.runID === run.id) {
        await this.deps.store.putMode(sessionID, {
          mode: mode?.mode ?? null,
          ...(nonEmptyString(mode?.runID) && { runID: mode.runID }),
        });
        this.deps.onRunChanged?.(sessionID);
        await this.releaseIdleModelsEntry(sessionID);
      }
      throw error;
    }
    if (!queued) await this.retire(previous);
  }

  private async dropQueued(
    sessionID: string,
    matches: (task: QueuedTask) => boolean,
  ) {
    const tasks = await this.deps.store.getQueued(sessionID);
    await this.deps.store.putQueued(
      sessionID,
      tasks.filter((task) => !matches(task)),
    );
    return tasks.filter(matches);
  }

  private async releaseIdleModelsEntry(sessionID: string) {
    const mode = await this.deps.store.getMode(sessionID);
    if (mode?.mode === "persistent") return;
    if ((await this.deps.store.getQueued(sessionID)).length > 0) return;
    const run = nonEmptyString(mode?.runID)
      ? await this.deps.store.getRun(mode.runID)
      : undefined;
    if (run && OPEN_STATUSES.has(run.status)) return;
    await this.ctx.session.instructions.entry
      .remove({ sessionID, key: MODELS_ENTRY })
      .catch((error: unknown) => {
        if (!isSessionNotFoundError(error)) throw error;
      });
    await this.deps.store.clearModelsEntry(sessionID);
  }

  private async stopQueuedRun(runID: string, reason: string) {
    await this.deps.store.updateRun(runID, (current) =>
      current.status === "queued"
        ? { ...current, status: "stopped", reason }
        : current,
    );
  }

  private deliver(sessionID: string, matches: (task: QueuedTask) => boolean) {
    return this.deps.store.withModeChange(sessionID, async () => {
      const task = (await this.deps.store.getQueued(sessionID)).find(matches);
      if (!task) return;
      const run = await this.deps.store.getRun(task.runID);
      const current = await this.deps.store.getMode(sessionID);
      if (
        run &&
        (run.status === "queued" || run.status === "active") &&
        current?.runID !== run.id
      ) {
        const mode = await this.supersede(sessionID);
        if (run.status === "queued")
          await this.deps.store.updateRun(run.id, (state) => ({
            ...state,
            status: "active",
          }));
        await this.deps.store.putMode(sessionID, {
          mode: mode?.mode === "persistent" ? "persistent" : "one-shot",
          runID: run.id,
        });
        this.deps.onRunChanged?.(sessionID);
      }
      await this.dropQueued(sessionID, matches);
    });
  }

  taskDelivered(sessionID: string, inboxID: string) {
    return this.deliver(sessionID, (task) => task.inboxID === inboxID);
  }

  taskCancelled(sessionID: string, inboxID: string) {
    return this.deps.store.withModeChange(sessionID, async () => {
      const task = (await this.deps.store.getQueued(sessionID)).find(
        (queued) => queued.inboxID === inboxID,
      );
      if (!task) return;
      await this.stopQueuedRun(task.runID, "its queued task was cancelled");
      await this.dropQueued(sessionID, (queued) => queued.inboxID === inboxID);
      await this.releaseIdleModelsEntry(sessionID);
    });
  }

  private async turnOn(input: CommandInput, rest: string) {
    const sessionID = input.sessionID;
    const mode = await this.deps.store.getMode(sessionID);
    await this.putModeEntry(sessionID);
    await this.deps.store.putMode(sessionID, {
      mode: "persistent",
      ...(nonEmptyString(mode?.runID) && { runID: mode.runID }),
    });
    await this.ensureModelsEntry(sessionID);
    if (rest !== "" || hasAttachments(input.prompt))
      await this.startRun(input, rest);
  }

  private async turnOff(input: CommandInput, rest: string) {
    const sessionID = input.sessionID;
    const mode = await this.deps.store.getMode(sessionID);
    await this.ctx.session.instructions.entry.remove({
      sessionID,
      key: MODE_ENTRY,
    });
    await this.ctx.session.instructions.entry.remove({
      sessionID,
      key: MODELS_ENTRY,
    });
    await this.deps.store.clearModelsEntry(sessionID);
    const run = nonEmptyString(mode?.runID)
      ? await this.deps.store.getRun(mode.runID)
      : undefined;
    await this.deps.store.putMode(sessionID, {
      mode: null,
      ...(run ? { runID: run.id } : {}),
    });
    const failures: unknown[] = [];
    if (run?.status === "active") {
      const paused = await this.deps.store.updateRun(run.id, (current) =>
        current.status === "active"
          ? {
              ...current,
              status: "paused",
              reason: "poteto mode was turned off",
              wake: { ...current.wake, idle: false },
            }
          : current,
      );
      if (paused?.status === "paused") {
        const [wake, workers] = await Promise.allSettled([
          this.deps.onRunClosed(paused),
          this.deps.onRunPaused?.(paused) ?? [],
        ]);
        if (wake.status === "rejected") failures.push(wake.reason);
        if (workers.status === "rejected") failures.push(workers.reason);
        else if (workers.value.length > 0)
          failures.push(
            new Error(
              `Could not confirm the stop for these workers:\n${workers.value.join("\n")}`,
            ),
          );
      }
    }
    if (rest !== "" || hasAttachments(input.prompt))
      await this.ctx.session.prompt({
        ...withPromptText(input.prompt, rest),
        sessionID,
        delivery: input.delivery,
      });
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `Turning poteto mode off left cleanup undone for run ${run?.id ?? ""}.`,
      );
  }

  async preparePrompt(event: SessionPrompt) {
    const skills = event.prompt.skills;
    if (skills?.some((attachment) => attachment.id === MODE_SKILL) === true)
      return;
    const mode = await this.deps.store.getMode(event.sessionID);
    if (mode?.mode !== "persistent") return;
    try {
      await assertSkill(this.ctx, event.sessionID, MODE_SKILL);
    } catch (error) {
      if (skillRefused(error)) return;
      throw error;
    }
    event.prompt.skills = [...(skills ?? []), { id: MODE_SKILL }];
  }

  async ensureModelsEntry(sessionID: string) {
    await this.ctx.session.instructions.entry.put({
      sessionID,
      key: MODELS_ENTRY,
      value: await this.deps.modelsText(),
    });
    await this.deps.store.markModelsEntry(sessionID);
  }

  async refreshModelsEntries() {
    const text = await this.deps.modelsText();
    const modes = await this.deps.store.allModes();
    const marked = new Set(await this.deps.store.modelsEntrySessions());
    const sessions = new Set([
      ...modes.map(({ sessionID }) => sessionID),
      ...marked,
    ]);
    const failures: unknown[] = [];
    for (const sessionID of sessions) {
      await this.deps.store.withModeChange(sessionID, async () => {
        if (!marked.has(sessionID)) {
          const mode = await this.deps.store.getMode(sessionID);
          if (!mode) return;
          if (mode.mode === null) {
            const run = nonEmptyString(mode.runID)
              ? await this.deps.store.getRun(mode.runID)
              : undefined;
            if (!run || !OPEN_STATUSES.has(run.status)) return;
          }
        }
        try {
          await this.ctx.session.instructions.entry.put({
            sessionID,
            key: MODELS_ENTRY,
            value: text,
          });
        } catch (error) {
          if (isSessionNotFoundError(error))
            await this.deps.store.clearModelsEntry(sessionID);
          else failures.push(error);
        }
      });
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Could not refresh role instructions for all sessions.",
      );
  }

  endRun(run: RunRecord) {
    return this.deps.store.withModeChange(run.sessionID, async () => {
      const mode = await this.deps.store.getMode(run.sessionID);
      if (mode?.runID !== run.id || mode.mode !== "one-shot") return;
      await this.deps.store.putMode(run.sessionID, {
        mode: null,
        runID: run.id,
      });
      await this.ctx.session.instructions.entry
        .remove({ sessionID: run.sessionID, key: MODELS_ENTRY })
        .catch((error: unknown) => {
          if (!isSessionNotFoundError(error)) throw error;
        });
      await this.deps.store.clearModelsEntry(run.sessionID);
    });
  }

  /**
   * After compaction a one-shot run can lose the skill message. Until the run ends, add a short pointer as the second
   * message, after the compaction checkpoint, without persisting it. It names the skill; it does not copy it.
   * OpenCode runs this hook before the delivered turn's first tool call.
   */
  async contextHook(event: SessionContext) {
    const carried = new Set(
      event.messages.flatMap((message) => {
        const marker = message.metadata?.["pstack"];
        return message.role === "user" &&
          isRecord(marker) &&
          typeof marker["runID"] === "string"
          ? [marker["runID"]]
          : [];
      }),
    );
    for (const task of await this.deps.store.getQueued(event.sessionID))
      if (carried.has(task.runID))
        await this.deliver(
          event.sessionID,
          (queued) => queued.runID === task.runID,
        );
    const mode = await this.deps.store.getMode(event.sessionID);
    if (mode?.mode !== "one-shot" || !nonEmptyString(mode.runID)) return;
    const run = await this.deps.store.getRun(mode.runID);
    if (!run || !OPEN_STATUSES.has(run.status) || carried.has(run.id)) return;
    event.messages.splice(
      Math.min(1, event.messages.length),
      0,
      Message.user(
        `Poteto mode run ${run.id} is still in progress in this session, so its instructions still apply. Load the \`${MODE_SKILL}\` skill by its ID with the skill tool and keep following it until the run ends.`,
      ),
    );
  }

  async forkHook(sessionID: string) {
    const session = await this.ctx.session.get({ sessionID });
    const source = session.fork?.sessionID ?? session.parentID;
    const sourceMode = nonEmptyString(source)
      ? await this.deps.store.getMode(source)
      : undefined;
    if (sourceMode?.mode === "persistent") {
      await this.putModeEntry(sessionID);
      await this.deps.store.putMode(sessionID, { mode: "persistent" });
      await this.ensureModelsEntry(sessionID);
      return;
    }
    await this.deps.store.removeMode(sessionID);
    await this.ctx.session.instructions.entry
      .remove({ sessionID, key: MODE_ENTRY })
      .catch((error: unknown) => {
        if (!isSessionNotFoundError(error)) throw error;
      });
    await this.ctx.session.instructions.entry
      .remove({ sessionID, key: MODELS_ENTRY })
      .catch((error: unknown) => {
        if (!isSessionNotFoundError(error)) throw error;
      });
    await this.deps.store.clearModelsEntry(sessionID);
  }
}
