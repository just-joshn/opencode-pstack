import { Goal } from "@opencode/schema/goal";
import type {
  SessionContext,
  SessionPrompt,
} from "@opencode/plugin/promise/session";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Message } from "@opencode/ai";
import { Effect } from "effect";
import { type Ctx, getSessionIfFound } from "./host-session.ts";
import {
  type AutomationRecord,
  OPEN_STATUSES,
  type RunInput,
  type RunRecord,
  type RunStore,
} from "./run-state.ts";
import { errorText, isRecord, nonEmptyString } from "./values.ts";

export interface IdleWork {
  readonly kind: string;
  readonly sessionID: string;
}

interface TimerTick {
  readonly automationID: string;
  readonly overlap: boolean;
  delivered: boolean;
}

function wakeMarker(metadata: Record<string, unknown> | undefined) {
  const wake = metadata?.["pstack-wake"];
  if (!isRecord(wake)) return undefined;
  return {
    runID: wake["runID"],
    automationID: wake["automationID"],
    timerMessageID: wake["timerMessageID"],
  };
}

function queuedWake(metadata: Record<string, unknown> | undefined) {
  const wake = wakeMarker(metadata);
  if (wake) {
    const { runID, automationID, timerMessageID } = wake;
    if (typeof runID !== "string") return undefined;
    return {
      runID,
      automationID: typeof automationID === "string" ? automationID : undefined,
      messageID:
        typeof timerMessageID === "string" ? timerMessageID : undefined,
    };
  }

  if (
    metadata?.["source"] !== "pstack" ||
    typeof metadata["round"] !== "number"
  )
    return undefined;
  const runID = metadata["runID"];
  if (typeof runID !== "string") return undefined;
  return { runID, automationID: undefined, messageID: undefined };
}

function rejectionReasons(results: readonly PromiseSettledResult<unknown>[]) {
  return results
    .filter((result) => result.status === "rejected")
    .map((result): unknown => result.reason);
}

export class Continuation {
  private readonly scheduling = new Set<string>();
  private readonly timerTicks = new Map<string, Map<string, TimerTick>>();
  private readonly ctx: Ctx;
  private readonly store: RunStore;
  private readonly cleanupStopped:
    ((run: RunRecord) => Promise<void>) | undefined;

  constructor(
    ctx: Ctx,
    store: RunStore,
    cleanupStopped?: (run: RunRecord) => Promise<void>,
  ) {
    this.ctx = ctx;
    this.store = store;
    this.cleanupStopped = cleanupStopped;
  }

  wakeEnqueued(
    sessionID: string,
    messageID: string,
    metadata?: Record<string, unknown>,
  ) {
    const wake = wakeMarker(metadata);
    if (
      wake?.timerMessageID !== messageID ||
      typeof wake.automationID !== "string"
    )
      return;
    const ticks =
      this.timerTicks.get(sessionID) ?? new Map<string, TimerTick>();
    if (ticks.has(messageID)) return;
    ticks.set(messageID, {
      automationID: wake.automationID,
      overlap: this.hasTimerTick(sessionID, wake.automationID),
      delivered: false,
    });
    this.timerTicks.set(sessionID, ticks);
  }

  wakeDelivered(sessionID: string, messageID: string) {
    const tick = this.timerTicks.get(sessionID)?.get(messageID);
    if (tick) tick.delivered = true;
  }

  wakeCancelled(sessionID: string, messageID: string) {
    const ticks = this.timerTicks.get(sessionID);
    ticks?.delete(messageID);
    if (ticks?.size === 0) this.timerTicks.delete(sessionID);
  }

  sessionSettled(sessionID: string) {
    for (const [messageID, tick] of this.timerTicks.get(sessionID) ?? [])
      if (tick.delivered) this.wakeCancelled(sessionID, messageID);
  }

  private hasTimerTick(
    sessionID: string,
    automationID: string,
    except?: string,
  ) {
    for (const [id, tick] of this.timerTicks.get(sessionID) ?? [])
      if (id !== except && !tick.overlap && tick.automationID === automationID)
        return true;
    return false;
  }

  async idle(sessionID: string, background: readonly IdleWork[]) {
    const mode = await this.store.getMode(sessionID);
    const run = nonEmptyString(mode?.runID)
      ? await this.store.getRun(mode.runID)
      : undefined;
    if (
      run?.sessionID !== sessionID ||
      run.status !== "active" ||
      !run.wake.idle
    )
      return;
    if (await this.goalActive(sessionID))
      return this.quiet(
        run,
        "a native /goal is active in this session, so the pstack continuation stands down",
      );
    // The session's own job, shell or subagent wakes it with its own notice, and this hook runs again then. A
    // grandchild's work wakes its own parent, never this session, so it is not waited on here.
    if (background.some((work) => work.sessionID === sessionID)) return;
    const workers = await this.store.listWorkers(run.id);
    if (
      workers.some(
        (worker) =>
          !worker.linked &&
          worker.parentID === sessionID &&
          ["pending", "placed", "running"].includes(worker.state),
      )
    )
      return;
    if (run.wake.round > 0 && !(await this.progressed(sessionID, run)))
      return this.quiet(
        run,
        "the last continuation made no tool call, so this one waits for new input, a report or a heartbeat",
      );
    const next = await this.store.updateRun(
      run.id,
      (current) => ({
        ...current,
        wake: {
          idle: current.wake.idle,
          round: current.wake.round + 1,
          last: Date.now(),
        },
      }),
      run,
    );
    if (!next) return;
    await this.ctx.session.synthetic({
      sessionID,
      text: continuationText(next),
      description: "pstack: continue the run",
      metadata: { source: "pstack", runID: next.id, round: next.wake.round },
    });
  }

  private async quiet(run: RunRecord, reason: string) {
    if (run.wake.quiet === reason) return;
    await this.store.updateRun(
      run.id,
      (current) => ({ ...current, wake: { ...current.wake, quiet: reason } }),
      run,
    );
  }

  private async goalActive(sessionID: string) {
    try {
      const goal = await this.ctx.rpc(Goal.Definition).get({ sessionID });
      return isRecord(goal) && goal.status === "active";
    } catch (error) {
      if (
        isRecord(error) &&
        (error["type"] === "rpc.unavailable" ||
          error["type"] === "rpc.method_not_found")
      )
        return false;
      throw error;
    }
  }

  private async progressed(sessionID: string, run: RunRecord) {
    const messages = await this.ctx.session.context({ sessionID });
    const start = messages.findLastIndex(
      (message) =>
        message.type === "synthetic" &&
        isRecord(message.metadata) &&
        message.metadata["source"] === "pstack" &&
        message.metadata["runID"] === run.id &&
        typeof message.metadata["round"] === "number",
    );
    if (start === -1) return true;
    return messages
      .slice(start + 1)
      .some(
        (message) =>
          message.type === "user" ||
          message.type === "synthetic" ||
          (message.type === "assistant" &&
            message.content.some((part) => part.type === "tool")),
      );
  }

  async record(run: RunRecord, automationID: string, purpose: string) {
    const bound = await this.automationRun(run.sessionID, automationID);
    if (bound && bound.id !== run.id)
      throw new Error(`Automation ${automationID} belongs to run ${bound.id}.`);
    const recorded = await this.store.listAutomations(run.id);
    const automations = await this.ctx.experimental.automation.list({
      sessionID: run.sessionID,
    });
    const automation = automations.find(
      (entry) => entry.id === automationID && entry.sessionID === run.sessionID,
    );
    if (!automation)
      throw new Error(
        `No automation ${automationID} owned by this session. Create it in the run's owner session first.`,
      );
    if (
      automation.action.type !== "prompt" ||
      automation.action.to.session !== run.sessionID
    )
      throw new Error(
        "A pstack wake must be a prompt to the original owner session.",
      );
    if (automation.status === "done")
      throw new Error(`Automation ${automationID} has already ended.`);
    const trigger = automation.trigger.type === "event" ? "event" : "timer";
    await this.reconcileMissing(run, recorded, automations);
    const previous = recorded.find((entry) => entry.id === automationID);
    if ((await this.store.getRun(run.id))?.status !== "active") {
      await this.ctx.experimental.automation.delete({ automationID });
      throw new Error(
        `Run ${run.id} is no longer active; the wake was deleted.`,
      );
    }
    const now = Date.now();
    await this.store.armAutomation(run.id, {
      id: automationID,
      purpose,
      trigger,
      state: "armed",
      created: previous?.created ?? now,
      updated: now,
    });
  }

  private async reconcileMissing(
    run: RunRecord,
    recorded: readonly AutomationRecord[],
    native: readonly { id: string; status: string }[],
    reason = "it ended or was deleted",
  ) {
    const live = new Set(
      native
        .filter((entry) => entry.status !== "done")
        .map((entry) => entry.id),
    );
    for (const entry of recorded) {
      if (entry.state === "armed" && !live.has(entry.id))
        await this.store.putAutomation(run.id, {
          ...entry,
          state: "disarmed",
          reason,
          updated: Date.now(),
        });
    }
  }

  async schedule(run: RunRecord, input: RunInput, context: ToolContext) {
    const trigger = input.trigger;
    const purpose = input.purpose;
    if (trigger === undefined || purpose === undefined)
      throw new Error("schedule needs a trigger and a purpose.");
    const group = trigger.type === "event" ? "event" : "timer";
    const key = `${run.id}:${group}`;
    if (this.scheduling.has(key))
      throw new Error(`A ${group} for this run is already being scheduled.`);
    this.scheduling.add(key);
    try {
      const { signal } = context;
      const recorded = await this.store.listAutomations(run.id);
      const native = await this.ctx.experimental.automation.list(
        { sessionID: run.sessionID },
        { signal },
      );
      await this.reconcileMissing(run, recorded, native);
      if (
        (await this.store.listAutomations(run.id)).some(
          (entry) => entry.state === "armed" && entry.trigger === group,
        )
      )
        throw new Error(
          `This run already has an armed ${group}. Disarm it before replacing it.`,
        );
      signal.throwIfAborted();
      const created = await Effect.runPromise(
        context.tool.call("automation_create", {
          name: `pstack: ${purpose}`,
          trigger,
          action: {
            type: "prompt",
            to: { session: run.sessionID },
            prompt: `pstack wake ${run.id}\n${input.wakePrompt ?? ""}`,
          },
          ...(nonEmptyString(input.expires) && { expires: input.expires }),
        }),
      );
      const automationID =
        isRecord(created.output) && typeof created.output["id"] === "string"
          ? created.output["id"]
          : undefined;
      if (!nonEmptyString(automationID))
        throw new Error(
          "OpenCode did not return an automation ID; do not claim the wake was armed.",
        );
      try {
        signal.throwIfAborted();
        await this.record(run, automationID, purpose);
      } catch (error) {
        try {
          await this.delete(run, automationID);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            `${errorText(error)} The automation ${automationID} could not be deleted either (${errorText(cleanupError)}), so it may still fire.`,
            { cause: cleanupError },
          );
        }
        throw error;
      }
      return {
        content: `Scheduled ${automationID} for run ${run.id}: ${purpose}.`,
        metadata: { automationID },
      };
    } finally {
      this.scheduling.delete(key);
    }
  }

  async prepareWake(event: SessionPrompt) {
    const automation = event.metadata?.["automation"];
    if (!isRecord(automation) || typeof automation["id"] !== "string") return;
    const wake = /^pstack wake (run_[a-z0-9]+)\n/.exec(event.prompt.text);
    const wakeRunID = wake?.[1];
    const run =
      wakeRunID !== undefined
        ? await this.store.getRun(wakeRunID)
        : await this.automationRun(event.sessionID, automation["id"]);
    if (!wake && !run) return;
    const record = run
      ? await this.armedAutomation(run, event.sessionID, automation["id"])
      : undefined;
    if (!run || !record)
      throw new Error("That pstack wake is no longer armed.");
    const timer = record.trigger === "timer";
    if (timer && this.hasTimerTick(event.sessionID, automation["id"]))
      throw new Error(
        "A tick for this pstack timer is already active; skipping overlapping tick.",
      );
    if (wake) {
      event.prompt.text = `${continuationText(run)}\n${event.prompt.text.slice(wake[0].length)}`;
      for (const attachments of [
        event.prompt.files,
        event.prompt.agents,
        event.prompt.skills,
      ]) {
        for (const attachment of attachments ?? []) delete attachment.mention;
      }
    }
    event.metadata = {
      ...event.metadata,
      "pstack-wake": {
        runID: run.id,
        automationID: automation["id"],
        ...(timer ? { timerMessageID: event.messageID } : {}),
      },
    };
    event.delivery = "queue";
  }

  private async automationRun(sessionID: string, automationID: string) {
    for (const run of await this.store.allRuns()) {
      if (run.sessionID !== sessionID || run.mirrored) continue;
      if (
        (await this.store.listAutomations(run.id)).some(
          (entry) => entry.id === automationID,
        )
      )
        return run;
    }
    return undefined;
  }

  private async armedAutomation(
    run: RunRecord,
    sessionID: string,
    automationID: string,
  ) {
    if (run.sessionID !== sessionID || run.status !== "active")
      return undefined;
    return (await this.store.listAutomations(run.id)).find(
      (entry) => entry.id === automationID && entry.state === "armed",
    );
  }

  private isOverlappingTick(
    sessionID: string,
    { automationID, messageID }: NonNullable<ReturnType<typeof queuedWake>>,
  ) {
    if (messageID === undefined) return false;
    return (
      this.timerTicks.get(sessionID)?.get(messageID)?.overlap === true ||
      (automationID !== undefined &&
        this.hasTimerTick(sessionID, automationID, messageID))
    );
  }

  /**
   * A hold can arrive after OpenCode has queued a wake but before its model turn. The context hook also runs for each
   * tool-driven step of a round, so a round that has started keeps its steps even if it closed its own run.
   */
  async checkQueuedWake(event: SessionContext) {
    const lastAssistant = event.messages.findLastIndex(
      (message) => message.role === "assistant",
    );
    let cancelled = false;
    for (
      let index = event.messages.length - 1;
      index > lastAssistant;
      index--
    ) {
      const message = event.messages[index];
      if (message?.role !== "user") continue;
      const wake = queuedWake(message.metadata);
      if (!wake) continue;
      const { automationID } = wake;
      const overlap = this.isOverlappingTick(event.sessionID, wake);
      const run = await this.store.getRun(wake.runID);
      const active =
        !overlap &&
        run !== undefined &&
        (automationID !== undefined
          ? (await this.armedAutomation(run, event.sessionID, automationID)) !==
            undefined
          : run.status === "active" &&
            run.wake.idle &&
            run.sessionID === event.sessionID);
      if (active) continue;
      event.messages.splice(index, 1);
      cancelled = true;
    }
    if (
      !cancelled ||
      event.messages
        .slice(lastAssistant + 1)
        .some((message) => message.role === "user")
    )
      return;
    event.messages.push(
      Message.user(
        "This queued pstack wake was cancelled. End this turn without doing work.",
      ),
    );
    for (const tool of Object.keys(event.tools))
      Reflect.deleteProperty(event.tools, tool);
  }

  async disarmOne(run: RunRecord, automationID: string, reason: string) {
    const automations = await this.store.listAutomations(run.id);
    const automation = automations.find((entry) => entry.id === automationID);
    if (!automation)
      throw new Error(
        `Run ${run.id} has no recorded automation ${automationID}.`,
      );
    if (automation.state === "disarmed" && !automation.deletePending) return;
    const disarmed = {
      ...automation,
      state: "disarmed" as const,
      reason,
      updated: Date.now(),
    };
    await this.store.putAutomation(run.id, {
      ...disarmed,
      deletePending: true,
    });
    await this.delete(run, automation.id);
    delete disarmed.deletePending;
    await this.store.putAutomation(run.id, disarmed);
  }

  private async delete(run: RunRecord, automationID: string) {
    try {
      await this.ctx.experimental.automation.delete({ automationID });
    } catch (error) {
      let remaining;
      try {
        remaining = await this.ctx.experimental.automation.list({
          sessionID: run.sessionID,
        });
      } catch (listError) {
        throw new AggregateError(
          [error, listError],
          `Could not delete automation ${automationID} (${errorText(error)}) or confirm it is gone (${errorText(listError)}).`,
          { cause: listError },
        );
      }
      if (remaining.some((entry) => entry.id === automationID)) throw error;
    }
  }

  /** Deletes the run's armed automations and turns its idle continuation off. Deleting a session does not do this. */
  async disarm(run: RunRecord, reason: string) {
    const armed = (await this.store.listAutomations(run.id)).filter(
      (automation) => automation.state === "armed" || automation.deletePending,
    );
    const results = await Promise.allSettled(
      armed.map((automation) => this.disarmOne(run, automation.id, reason)),
    );
    await this.store.updateRun(run.id, (current) =>
      current.wake.idle
        ? { ...current, wake: { ...current.wake, idle: false } }
        : current,
    );
    const failed = results.flatMap((result, index) => {
      const automation = armed[index];
      return result.status === "rejected" && automation !== undefined
        ? [automation.id]
        : [];
    });
    if (failed.length > 0)
      throw new AggregateError(
        rejectionReasons(results),
        `Could not delete ${failed.join(", ")}.`,
      );
  }

  async sessionDeleted(sessionID: string, observe?: () => Promise<void>) {
    const errors: unknown[] = [];
    try {
      await observe?.();
    } catch (error) {
      errors.push(error);
    }
    this.timerTicks.delete(sessionID);
    const live = (status: RunRecord["status"]) =>
      OPEN_STATUSES.has(status) || status === "queued";
    const owned = (await this.store.allRuns()).filter(
      (run) => !run.mirrored && run.sessionID === sessionID,
    );
    const results = await Promise.allSettled(
      owned.map(async (run) => {
        if (!live(run.status) && !run.stopCleanupPending)
          return this.disarm(run, "its session was deleted");
        const stopped = await this.store.updateRun(run.id, (current) => ({
          ...current,
          ...(live(current.status)
            ? { status: "stopped", reason: "its session was deleted" }
            : {}),
          wake: { ...current.wake, idle: false },
          stopCleanupPending: true,
        }));
        if (stopped) await this.cleanStop(stopped);
      }),
    );
    errors.push(...rejectionReasons(results));
    try {
      await this.store.removeMode(sessionID);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length)
      throw new AggregateError(
        errors,
        `Cleanup failed for deleted session ${sessionID}.`,
      );
  }

  async cleanStop(run: RunRecord) {
    const results = await Promise.allSettled([
      this.disarm(run, run.reason ?? `run ${run.status}`),
      this.cleanupStopped?.(run),
    ]);
    const errors = rejectionReasons(results);
    if (errors.length)
      throw new AggregateError(
        errors,
        `Cleanup failed for run ${run.id}: ${errors.map(errorText).join("; ")}`,
      );
    await this.store.updateRun(run.id, (current) => {
      const next = { ...current };
      delete next.stopCleanupPending;
      return next;
    });
  }

  async reconcile() {
    const runs = await this.store.allRuns();
    const deleted = new Set<string>();
    for (const run of runs) {
      if (run.mirrored || deleted.has(run.sessionID)) continue;
      if (run.stopCleanupPending) {
        await this.cleanStop(run).catch((error: unknown) => {
          console.warn("pstack: stop cleanup failed", error);
        });
        continue;
      }
      let session;
      try {
        session = await getSessionIfFound(this.ctx, run.sessionID);
      } catch (error) {
        console.warn(
          `pstack: could not inspect session ${run.sessionID} during reconciliation`,
          error,
        );
        continue;
      }
      if (!session) {
        deleted.add(run.sessionID);
        await this.sessionDeleted(run.sessionID).catch((error: unknown) => {
          console.warn("pstack: deleted session cleanup failed", error);
        });
        continue;
      }
      const automations = await this.store.listAutomations(run.id);
      for (const automation of automations.filter(
        (entry) => entry.deletePending,
      ))
        await this.disarmOne(
          run,
          automation.id,
          automation.reason ?? "disarmed",
        ).catch((error: unknown) => {
          console.warn("pstack: wake cleanup failed", error);
        });
      const recorded = automations.filter(
        (automation) => automation.state === "armed",
      );
      if (recorded.length === 0) continue;
      if (run.status !== "active") {
        await this.disarm(run, `run ${run.status}`).catch((error: unknown) => {
          console.warn("pstack: wake disarm failed", error);
        });
        continue;
      }
      let listed;
      try {
        listed = await this.ctx.experimental.automation.list({
          sessionID: run.sessionID,
        });
      } catch (error) {
        console.warn(
          `pstack: could not list automations for run ${run.id} during reconciliation`,
          error,
        );
        continue;
      }
      await this.reconcileMissing(run, recorded, listed, "it no longer exists");
    }
    return this.store.allRuns();
  }
}

export function continuationText(run: RunRecord) {
  return [
    `<pstack-continuation run="${run.id}" round="${String(run.wake.round)}">`,
    "This pstack run is still active, and its done predicate is not recorded as met.",
    ...(nonEmptyString(run.goal) ? [`Goal: ${run.goal}`] : []),
    ...(nonEmptyString(run.playbook)
      ? [
          `Playbook: ${run.playbook}`,
          "Re-read the playbook and verify its gates before acting.",
        ]
      : []),
    ...(nonEmptyString(run.predicate)
      ? [`Done predicate: ${run.predicate}`]
      : []),
    ...(nonEmptyString(run.phase) ? [`Phase: ${run.phase}`] : []),
    "Check that the predicate still needs work. Take the next atomic step the playbook calls for, verify it against the predicate, and append its row to the decision trail.",
    "When the predicate holds on the real artifact, record that with pstack_run (complete, with the evidence). At a genuine dead end, record it with pstack_run (block, with the reason). A plateau is not a stop: pivot past it, and never relax the predicate.",
    "</pstack-continuation>",
  ].join("\n");
}
