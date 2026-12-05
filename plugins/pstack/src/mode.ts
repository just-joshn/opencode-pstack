import { Message } from "@opencode/ai";
import { isSessionNotFoundError } from "@opencode/client";
import { Skill } from "@opencode/plugin";
import type {
  SessionContext,
  SessionPrompt,
} from "@opencode/plugin/promise/session";
import { requireTodo } from "./model-roles/models.ts";
import {
  assertSkill,
  type CommandInput,
  type CommandSpec,
  skillRefused,
  withPromptText,
} from "./resources.ts";
import {
  type Ctx,
  isRecord,
  OPEN_STATUSES,
  type RunRecord,
  type RunStore,
} from "./run-state.ts";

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

const hasAttachments = (prompt: Prompt) =>
  [prompt.files, prompt.agents, prompt.skills].some(
    (items) => items !== undefined && items.length > 0,
  );

export interface ModeDeps {
  readonly store: RunStore;
  readonly modelsText: () => Promise<string>;
  readonly onRunClosed: (run: RunRecord) => Promise<void>;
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

  private async supersede(sessionID: string) {
    const mode = await this.deps.store.getMode(sessionID);
    if (typeof mode?.runID !== "string" || mode.runID === "") return mode;
    const previous = await this.deps.store.getRun(mode.runID);
    if (previous?.stopCleanupPending) await this.deps.onRunClosed(previous);
    if (previous && OPEN_STATUSES.has(previous.status)) {
      const closed = await this.deps.store.updateRun(previous.id, (run) => ({
        ...run,
        status: "stopped",
        stopCleanupPending: true,
        reason: "superseded by a new /poteto-mode run",
        wake: { ...run.wake, idle: false },
      }));
      if (closed) await this.deps.onRunClosed(closed);
    }
    return mode;
  }

  private async startRun(input: CommandInput, text: string) {
    const sessionID = input.sessionID;
    const mode = await this.supersede(sessionID);
    const persistent = mode?.mode === "persistent";
    const run = await this.deps.store.createRun(sessionID);
    const kind = persistent ? "persistent" : "one-shot";
    const prompt = withPromptText(input.prompt, text);
    const skills = prompt.skills ?? [];
    try {
      await this.deps.store.putMode(sessionID, {
        mode: kind,
        runID: run.id,
        ...(input.delivery === "queue" ? { queued: true } : {}),
      });
      this.deps.onRunChanged?.(sessionID);
      await this.ensureModelsEntry(sessionID);
      await this.ctx.session.prompt({
        ...prompt,
        sessionID,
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
      if ((await this.deps.store.getMode(sessionID))?.runID === run.id) {
        await this.deps.store.putMode(sessionID, {
          mode: persistent ? "persistent" : null,
        });
        if (!persistent)
          await this.ctx.session.instructions.entry.remove({
            sessionID,
            key: MODELS_ENTRY,
          });
      }
      throw error;
    }
  }

  private async turnOn(input: CommandInput, rest: string) {
    const sessionID = input.sessionID;
    const mode = await this.deps.store.getMode(sessionID);
    await this.putModeEntry(sessionID);
    await this.deps.store.putMode(sessionID, {
      mode: "persistent",
      ...(typeof mode?.runID === "string" && mode.runID !== ""
        ? { runID: mode.runID }
        : {}),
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
    const run =
      typeof mode?.runID === "string" && mode.runID !== ""
        ? await this.deps.store.getRun(mode.runID)
        : undefined;
    await this.deps.store.putMode(sessionID, {
      mode: null,
      ...(run ? { runID: run.id } : {}),
    });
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
      if (paused?.status === "paused") await this.deps.onRunClosed(paused);
    }
    if (rest !== "" || hasAttachments(input.prompt))
      await this.ctx.session.prompt({
        ...withPromptText(input.prompt, rest),
        sessionID,
        delivery: input.delivery,
      });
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
            const run =
              typeof mode.runID === "string" && mode.runID !== ""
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
   * message, after the compaction checkpoint, without persisting it. It names the skill; it does not copy it. A task
   * admitted with `queue` delivery gets no pointer until OpenCode delivers it, so the work before it stays as it was.
   */
  async contextHook(event: SessionContext) {
    const mode = await this.deps.store.getMode(event.sessionID);
    if (
      mode?.mode !== "one-shot" ||
      typeof mode.runID !== "string" ||
      mode.runID === ""
    )
      return;
    const run = await this.deps.store.getRun(mode.runID);
    if (!run || !OPEN_STATUSES.has(run.status)) return;
    const attached = event.messages.some((message) => {
      const marker = message.metadata?.["pstack"];
      return (
        message.role === "user" &&
        isRecord(marker) &&
        marker["runID"] === run.id
      );
    });
    if (attached && mode.queued === true)
      await this.markDelivered(event.sessionID, run.id);
    if (attached || mode.queued === true) return;
    event.messages.splice(
      Math.min(1, event.messages.length),
      0,
      Message.user(
        `Poteto mode run ${run.id} is still in progress in this session, so its instructions still apply. Load the \`${MODE_SKILL}\` skill by its ID with the skill tool and keep following it until the run ends.`,
      ),
    );
  }

  private async markDelivered(sessionID: string, runID: string) {
    await this.deps.store.withModeChange(sessionID, async () => {
      const current = await this.deps.store.getMode(sessionID);
      if (current?.runID === runID && current.queued === true)
        await this.deps.store.putMode(sessionID, { mode: current.mode, runID });
    });
  }

  async forkHook(sessionID: string) {
    const session = await this.ctx.session.get({ sessionID });
    const source = session.fork?.sessionID ?? session.parentID;
    const sourceMode =
      typeof source === "string" && source !== ""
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
