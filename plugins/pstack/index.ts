import { Plugin } from "@opencode/plugin";
import { Authorization } from "./src/authorization.ts";
import { Continuation } from "./src/continuation.ts";
import { registerHistoryTool } from "./src/history.ts";
import {
  type CancellableRequest,
  getSessionIfFound,
} from "./src/host-session.ts";
import { MODE_SKILL, ModeController } from "./src/mode.ts";
import {
  catalogFrom,
  formatRef,
  type ModelRef,
  readRoleFile,
  registerModelsTool,
  requireTodo,
  resolveRole,
} from "./src/models.ts";
import {
  type CommandSpec,
  type CommandInput,
  describeCollisions,
  findCollisions,
  loadAgents,
  loadCommandFiles,
  loadSkills,
  registerAgents,
  registerCommands,
  registerSkills,
  skillCommand,
} from "./src/resources.ts";
import { RoleAgents } from "./src/role-agents.ts";
import { PstackRpc, release } from "./src/rpc.js";
import {
  OPEN_STATUSES,
  registerRunTool,
  type RunRecord,
  RunStore,
} from "./src/run-state.ts";
import { isRecord } from "./src/values.ts";
import { registerWebhookServer } from "./src/webhooks.ts";
import {
  parseWorkerOptions,
  readWorkerLocation,
  registerWorkerLocation,
  WORKER_RULES_PATH,
  Workers,
} from "./src/workers.ts";

const WATCHED = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.deleted",
  "model.updated",
] as const;

const STAND_DOWN = (run: RunRecord) =>
  `Pstack run ${run.id} is ${run.status}${typeof run.reason === "string" && run.reason !== "" ? ` (${run.reason})` : ""}. Make zero writes from now on: no edits, commits, pushes, merges or spawns. Report where you stand and keep your brief.`;

async function setup(ctx: Plugin.Context) {
  const store = new RunStore(ctx.storage);
  const [skills, agents, commandFiles] = await Promise.all([
    loadSkills(),
    loadAgents(),
    loadCommandFiles(),
  ]);
  const pstackSkills = new Set<string>(skills.map((skill) => skill.id));
  if (!pstackSkills.has(MODE_SKILL))
    throw new Error("pstack is missing skills/poteto-mode/SKILL.md");
  const options = parseWorkerOptions(ctx.options);

  let potetoModel: ModelRef | undefined;
  const roleAgents = new RoleAgents(ctx);
  const refreshAgentModel = async () => {
    const [roleFile, models] = await Promise.all([
      readRoleFile(),
      ctx.model.list(),
    ]);
    const { ref } = resolveRole({
      role: "feature, refactoring",
      roleFile,
      catalog: catalogFrom(models.data),
    });
    const potetoChanged =
      (ref ? formatRef(ref) : undefined) !==
      (potetoModel ? formatRef(potetoModel) : undefined);
    potetoModel = ref;
    const reloaded = await roleAgents.refresh({ roleFile, models });
    if (potetoChanged && !reloaded) await ctx.agent.reload();
  };

  const authorization = new Authorization(ctx, store);
  const modelsText = async () => {
    const roleFile = await readRoleFile();
    if (!roleFile.exists)
      return `No pstack role file exists at ${roleFile.path}, so every role uses its skill default until /setup-pstack writes one. pstack_spawn resolves a role to a model on this server when you pass role.`;
    const lines = Object.entries(roleFile.roles).map(
      ([role, values]) => `${role}: ${values.join(", ")}`,
    );
    return [
      `pstack role models, from ${roleFile.path} (revision ${roleFile.revision}${typeof roleFile.budget === "string" && roleFile.budget !== "" ? `, budget ${roleFile.budget}` : ""}). These lines override the skill defaults. A role with no line keeps its default. pstack_spawn resolves a role to a model on this server when you pass role.`,
      ...lines,
    ].join("\n");
  };
  const standDown = async (run: RunRecord) => {
    try {
      return await (run.status === "complete"
        ? workers.interruptRunning(run)
        : workers.halt(run, STAND_DOWN(run)));
    } catch (error) {
      return [String(error)];
    }
  };
  const continuation = new Continuation(ctx, store, async (run) => {
    const failures = await standDown(run);
    if (failures.length)
      throw new Error(
        `Could not stand down run ${run.id}: ${failures.join("; ")}`,
      );
  });
  const mode = new ModeController(ctx, {
    store,
    modelsText,
    onRunClosed: async (run) => {
      if (run.status === "stopped") await continuation.cleanStop(run);
      else await continuation.disarm(run, `run ${run.status}`);
    },
    onRunPaused: (run) => workers.interruptRunning(run),
    onRunChanged: (sessionID) => {
      authorization.forget(sessionID);
    },
  });
  const ensureRun = async (sessionID: string) => {
    const run = await store.ensureRun(sessionID);
    await mode.ensureModelsEntry(sessionID);
    return run;
  };
  const workers = new Workers(ctx, {
    store,
    options,
    ensureRun,
    roleAgents,
    location: (directory, agentID, signal) =>
      readWorkerLocation(ctx, directory, agentID, signal),
  });

  await registerSkills(ctx, skills);
  // OpenCode replays agent transforms on reload without rerunning plugin setup.
  await registerAgents(ctx, agents, (agent) =>
    agent.id === "poteto-agent" ? potetoModel : undefined,
  );
  await roleAgents.register();
  const existingCommands = new Set(
    (await ctx.command.list()).data.map((command) => command.name),
  );
  const modeCommand = mode.command();
  const commands: CommandSpec[] = [
    {
      ...modeCommand,
      execute: async (input) => {
        if (await authorization.isWorker(input.sessionID))
          throw new Error("The parent owns poteto mode for this run.");
        await modeCommand.execute(input);
      },
    },
    ...commandFiles
      .filter((file) => file.skill !== MODE_SKILL)
      .map((file) => {
        const skill = skills.find((entry) => entry.id === file.skill);
        if (!skill)
          throw new Error(
            `commands/${file.name}.md names a skill pstack does not ship: ${file.skill}`,
          );
        const command = skillCommand(ctx, skill);
        if (
          !["setup-pstack", "figure-it-out", "arena", "swarm"].includes(
            skill.id,
          )
        )
          return command;
        return {
          ...command,
          execute: async (input: CommandInput) => {
            await requireTodo(ctx);
            await command.execute(input);
          },
        };
      }),
  ];
  await registerCommands(ctx, commands, existingCommands);
  await registerWebhookServer(ctx);
  const queuedTasks = async (sessionID: string) =>
    Promise.all(
      (await store.getQueued(sessionID)).map(async (task) => {
        const queued = await store.getRun(task.runID);
        return {
          runID: task.runID,
          ...(task.inboxID === undefined ? {} : { inboxID: task.inboxID }),
          ...(queued === undefined
            ? {}
            : {
                status: queued.status,
                ...(queued.goal === undefined ? {} : { goal: queued.goal }),
                created: queued.created,
              }),
        };
      }),
    );
  // Collisions are read from the final registries at the caller's location, after every source's transform ran.
  const collisionsAt = async (
    sessionID?: string,
    request?: CancellableRequest,
  ) => {
    const directory =
      typeof sessionID === "string" && sessionID !== ""
        ? (await getSessionIfFound(ctx, sessionID, request))?.location.directory
        : undefined;
    return findCollisions(
      ctx,
      { skills, agents, commands },
      directory,
      request,
    );
  };

  await workers.registerTool();
  await registerHistoryTool(ctx, store, workers);
  await registerRunTool(ctx, store, {
    opened: (run) => mode.ensureModelsEntry(run.sessionID),
    closed: async (run) => {
      await continuation.disarm(run, `run ${run.status}`);
      if (!OPEN_STATUSES.has(run.status)) await mode.endRun(run);
    },
    held: standDown,
    completed: standDown,
    paused: (run) => workers.interruptRunning(run),
    recordAutomation: (run, automationID, purpose) =>
      continuation.record(run, automationID, purpose),
    disarmAutomation: (run, automationID, reason) =>
      continuation.disarmOne(run, automationID, reason),
    schedule: (run, input, context) =>
      continuation.schedule(run, input, context),
    auditWorkers: (run, signal) => workers.refreshRemoteProgress(run, signal),
    hostedVerdict: (input, context) =>
      workers.recordHostedVerdict(input, context),
    hostedVerdicts: (run, signal) => workers.hostedVerdicts(run, signal),
    forget: (sessionID) => {
      authorization.forget(sessionID);
    },
  });
  await registerModelsTool(ctx, {
    written: async () => {
      await refreshAgentModel();
      await mode.refreshModelsEntries();
    },
    notes: async (sessionID, signal) =>
      describeCollisions(await collisionsAt(sessionID, { signal })),
  });

  await ctx.session.hook("experimental.idle", (event) =>
    continuation.idle(event.sessionID, event.background),
  );
  await ctx.session.hook("context", async (event) => {
    await mode.contextHook(event);
    await continuation.checkQueuedWake(event);
  });
  await ctx.session.hook("fork", (event) => mode.forkHook(event.sessionID));
  await ctx.session.hook("prompt", async (event) => {
    await continuation.prepareWake(event);
    await mode.preparePrompt(event);
    const attachedMode = event.prompt.skills?.some(
      (skill) => skill.id === MODE_SKILL,
    );
    const attachedPstack = Boolean(event.metadata?.["pstack"]);
    if (attachedMode === true && !attachedPstack) await requireTodo(ctx);
    if (
      event.prompt.skills?.some((skill) => pstackSkills.has(skill.id)) === true
    )
      await mode.ensureModelsEntry(event.sessionID);
  });
  await ctx.tool.hook("execute.before", async (event) => {
    await authorization.checkTool(event.sessionID, event.tool, event.input);
    if (event.tool === "shell")
      await workers.checkVerifierCheckout(event.sessionID, event.input);
  });
  await ctx.tool.hook("execute.after", async (event) => {
    if (event.tool === "shell" && event.status === "completed") {
      const head = await workers.checkVerifierCheckout(
        event.sessionID,
        event.input,
      );
      if (head !== undefined)
        event.result = {
          ...event.result,
          metadata: { ...event.result.metadata, pstackVerifierHead: head },
        };
    }
    if (event.tool !== "skill" || event.status !== "completed") return;
    const id = isRecord(event.input) ? event.input["id"] : undefined;
    if (typeof id === "string" && pstackSkills.has(id))
      await mode.ensureModelsEntry(event.sessionID);
  });
  await ctx.permission.hook("evaluate", (event) =>
    authorization.evaluate(event),
  );

  await ctx.rpc.register(PstackRpc, {
    identity: () =>
      Promise.resolve({ ...release, workerRules: WORKER_RULES_PATH }),
    workerTree: async (input, { signal }) => {
      if (
        !isRecord(input) ||
        typeof input["sessionID"] !== "string" ||
        typeof input["runID"] !== "string"
      ) {
        throw new Error("Expected a session ID and run ID.");
      }
      return workers.hostedTree(input["sessionID"], input["runID"], signal);
    },
    controlWorker: async (input, { signal }) => {
      if (!isRecord(input))
        throw new Error("Expected a worker control request.");
      const { sessionID, runID, action, notice } = input;
      if (
        typeof sessionID !== "string" ||
        typeof runID !== "string" ||
        (action !== "hold" && action !== "resume") ||
        (notice !== undefined && typeof notice !== "string")
      ) {
        throw new Error(
          "Expected a session ID, run ID, and a hold or resume action.",
        );
      }
      return workers.controlHostedWorker(
        {
          sessionID,
          runID,
          action,
          ...(notice === undefined ? {} : { notice }),
        },
        signal,
      );
    },
    verifierReceipt: async (input, { signal }) => {
      if (
        !isRecord(input) ||
        typeof input["sessionID"] !== "string" ||
        typeof input["runID"] !== "string"
      )
        throw new Error("Expected a session ID and run ID.");
      return workers.hostedReceipt(input["sessionID"], input["runID"], signal);
    },
    status: async (input, { signal }) => {
      if (!isRecord(input) || typeof input["sessionID"] !== "string") {
        throw new Error("Expected a session ID.");
      }
      const sessionID = input["sessionID"];
      const record = await store.getMode(sessionID);
      const request = { signal };
      const run = await store.runForSession(ctx, sessionID, request);
      const [runWorkers, automations, verdicts, collisions, hosted, queued] =
        await Promise.all([
          run ? store.listWorkers(run.id) : [],
          run ? store.listAutomations(run.id) : [],
          run ? store.listVerdicts(run.id) : [],
          collisionsAt(sessionID, request),
          run?.verify && run.sessionID === sessionID
            ? workers.hostedVerdicts(run, signal)
            : undefined,
          queuedTasks(sessionID),
        ]);
      const snapshot: unknown = JSON.parse(
        JSON.stringify({
          mode: record ?? null,
          run: run ?? null,
          workers: runWorkers,
          automations,
          verdicts: [...verdicts, ...(hosted?.verdicts ?? [])],
          collisions,
          queued,
          verifierFailures: hosted?.failures ?? [],
        }),
      );
      return snapshot;
    },
  });

  const controller = new AbortController();
  void (async () => {
    for await (const event of ctx.event.subscribe({
      types: [...WATCHED],
      signal: controller.signal,
    })) {
      try {
        switch (event.type) {
          case "model.updated":
            await refreshAgentModel();
            continue;
          case "session.inbox.enqueued": {
            const { sessionID, inboxID, item } = event.data;
            if (item.type === "user")
              continuation.wakeEnqueued(
                sessionID,
                inboxID,
                item.payload.metadata,
              );
            continue;
          }
          case "session.inbox.delivered":
            continuation.wakeDelivered(
              event.data.sessionID,
              event.data.inboxID,
            );
            await mode.taskDelivered(event.data.sessionID, event.data.inboxID);
            continue;
          case "session.inbox.cancelled":
            continuation.wakeCancelled(
              event.data.sessionID,
              event.data.inboxID,
            );
            await mode.taskCancelled(event.data.sessionID, event.data.inboxID);
            continue;
          case "session.execution.succeeded":
          case "session.execution.failed":
          case "session.execution.interrupted":
            continuation.sessionSettled(event.data.sessionID);
            break;
          case "session.execution.started":
            break;
          case "session.deleted": {
            const { sessionID } = event.data;
            try {
              await continuation.sessionDeleted(sessionID, () =>
                workers.onEvent(event),
              );
            } finally {
              authorization.forget(sessionID);
            }
            continue;
          }
        }
        await workers.onEvent(event);
      } catch (error) {
        console.warn("pstack: event handling failed", event.type, error);
      }
    }
  })().catch((error: unknown) => {
    if (!controller.signal.aborted)
      console.warn("pstack: event subscription ended", error);
  });

  await refreshAgentModel().catch((error: unknown) => {
    console.warn("pstack: initial agent model refresh failed", error);
  });

  void mode.restorePersistentEntries().catch((error: unknown) => {
    console.warn("pstack: reconciliation failed (mode entries)", error);
  });
  void (async () => {
    const runs = await continuation.reconcile();
    await workers.reconcile(
      runs.filter((run) => OPEN_STATUSES.has(run.status)),
    );
    const collisions = describeCollisions(await collisionsAt());
    if (collisions.length > 0) console.warn(`pstack: ${collisions.join("; ")}`);
  })().catch((error: unknown) => {
    console.warn("pstack: reconciliation failed", error);
  });

  const removeWorkerLocation = registerWorkerLocation(ctx, roleAgents);
  return () => {
    removeWorkerLocation();
    controller.abort();
    workers.dispose();
  };
}

export default Plugin.define({ id: "pstack", setup });
