import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatRef } from "../../plugins/pstack/src/model-roles/models.ts";
import {
  at,
  pstackStatus,
  resultText,
  run,
  type Server,
  type ToolPart,
  toolCalls,
} from "../integration/harness.ts";
import { E2E_MODEL, playbookModel } from "./model.ts";
import { startWorld, type World, type WorldOptions } from "./world.ts";

export interface Evidence {
  readonly world: World;
  readonly owner: string;
  readonly modelResponded: boolean;
  readonly modelRuns: ReadonlyMap<string, readonly string[]>;
  readonly providerBlock?:
    { readonly type: string; readonly status?: number | undefined } | undefined;
  readonly sessions: readonly ScenarioSession[];
  readonly calls: readonly (ToolPart & { readonly session: string })[];
  readonly reply: string;
  readonly replies: readonly string[];
  readonly tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
  };
  readonly git: {
    readonly log: string;
    readonly status: string;
    readonly branches: string;
    readonly worktrees: string;
  };
  readonly pstack: Awaited<ReturnType<typeof pstackStatus>> | undefined;
  readonly answered: readonly {
    readonly session: string;
    readonly action: string;
    readonly resources: readonly string[];
    readonly decision: string;
  }[];
  readonly forms: readonly {
    readonly session: string;
    readonly title: string;
  }[];
  readonly timedOut: boolean;
  readonly durationMs: number;
}

export interface Check {
  readonly name: string;
  readonly kind: "port" | "playbook";
  readonly pass: boolean;
  readonly detail?: string;
}

export interface Scenario {
  readonly id: string;
  readonly area: string;
  readonly playbook?: string;
  readonly task: string | ((context: SetupResult) => string);
  readonly world?: WorldOptions;
  readonly setup?: (world: World) => Promise<SetupResult>;
  readonly followUps?: readonly {
    readonly text: string | ((context: SetupResult) => string);
    readonly newSession?: boolean;
    readonly interruptAfterMs?: number;
    readonly plain?: boolean;
  }[];
  readonly plain?: boolean;
  readonly interruptAfterMs?: number;
  readonly mergesTrunk?: boolean;
  readonly minutes: number;
  readonly checks: (
    evidence: Evidence,
    context: SetupResult,
  ) => Promise<readonly Check[]> | readonly Check[];
}

export type SetupResult = Record<string, unknown>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const inputText = (value: unknown) => (typeof value === "string" ? value : "");

interface ScenarioSession {
  readonly id: string;
  readonly parentID?: string | undefined;
  readonly title?: string | undefined;
  readonly directory: string;
  readonly remote?: boolean;
  readonly model?: string | undefined;
}

const sessionServer = (world: World, session: ScenarioSession) => {
  if (session.remote !== true) return world;
  if (world.host === undefined)
    throw new Error("The session is remote but the world has no host.");
  return world.host;
};
async function serverSessions(world: Server, remote = false) {
  const seen = new Map<string, ScenarioSession>();
  for (const directory of [world.project, undefined]) {
    const listed = await world.client.session
      .list({ ...(directory !== undefined ? { directory } : {}), limit: 500 })
      .catch(() => undefined);
    for (const session of listed?.data ?? [])
      seen.set(session.id, {
        id: session.id,
        parentID: session.parentID,
        title: session.title,
        directory: session.location.directory,
        remote,
        model:
          session.model === undefined ? undefined : formatRef(session.model),
      });
  }
  const queue = [...seen.keys()];
  while (queue.length > 0) {
    const parentID = queue.pop();
    if (parentID === undefined) break;
    const children = await world.client.session
      .list({ parentID, limit: 500 })
      .catch(() => undefined);
    for (const child of children?.data ?? []) {
      if (seen.has(child.id)) continue;
      seen.set(child.id, {
        id: child.id,
        parentID: child.parentID ?? parentID,
        title: child.title,
        directory: child.location.directory,
        remote,
        model: child.model === undefined ? undefined : formatRef(child.model),
      });
      queue.push(child.id);
    }
  }
  return [...seen.values()];
}

async function allSessions(world: World) {
  return (
    await Promise.all([
      serverSessions(world),
      world.host ? serverSessions(world.host, true) : [],
    ])
  ).flat();
}

function operator(world: World) {
  const answered: {
    session: string;
    action: string;
    resources: readonly string[];
    decision: string;
  }[] = [];
  const forms: { session: string; title: string }[] = [];
  const state = { stopped: false };
  const loop = (async () => {
    const seen = new Set<string>();
    while (!state.stopped) {
      for (const session of await allSessions(world).catch(() => [])) {
        const client = sessionServer(world, session).client;
        for (const request of await client.permission
          .list({ sessionID: session.id })
          .catch(() => [])) {
          if (seen.has(request.id)) continue;
          seen.add(request.id);
          const decision = "once";
          answered.push({
            session: session.id,
            action: request.action,
            resources: request.resources,
            decision,
          });
          await client.permission
            .reply({ sessionID: session.id, requestID: request.id, decision })
            .catch(() => undefined);
        }
        for (const form of await client.session.form
          .list({ sessionID: session.id })
          .catch(() => [])) {
          if (seen.has(form.id)) continue;
          seen.add(form.id);
          forms.push({ session: session.id, title: form.title });
          await client.session.form
            .cancel({ sessionID: session.id, formID: form.id })
            .catch(() => undefined);
        }
      }
      await sleep(2_000);
    }
  })();
  return {
    answered,
    forms,
    stop: async () => {
      state.stopped = true;
      await loop;
    },
  };
}

async function quiescent(world: World, deadline: number, quietMs = 15_000) {
  let last = "";
  let since = Date.now();
  while (Date.now() < deadline) {
    const sessions = await allSessions(world);
    const counts = await Promise.all(
      sessions.map(
        async (session) =>
          `${session.id}:${String(
            (
              await sessionServer(world, session)
                .client.session.context({ sessionID: session.id })
                .catch(() => [])
            ).length,
          )}`,
      ),
    );
    const active = await Promise.all(
      sessions.map((session) =>
        sessionServer(world, session)
          .client.experimental.session.wait(
            { sessionID: session.id },
            { signal: AbortSignal.timeout(1_000) },
          )
          .then(
            () => false,
            () => true,
          ),
      ),
    );
    const snapshot = counts.toSorted().join(",");
    if (snapshot !== last || active.some(Boolean)) {
      last = snapshot;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return true;
    await sleep(5_000);
  }
  return false;
}

async function interruptAll(world: World) {
  for (const session of await allSessions(world))
    await sessionServer(world, session)
      .client.session.interrupt({ sessionID: session.id, resume: false })
      .catch(() => undefined);
}

const textPart = (part: unknown): string | undefined => {
  if (typeof part !== "object" || part === null || !("type" in part))
    return undefined;
  if (part.type !== "text") return undefined;
  return "text" in part && typeof part.text === "string" ? part.text : "";
};

const text = (content: unknown) =>
  Array.isArray(content)
    ? content
        .map(textPart)
        .filter((part): part is string => part !== undefined)
        .join("\n")
    : "";

async function gather(
  world: World,
  owner: string,
  operatorLog: ReturnType<typeof operator>,
  timedOut: boolean,
  started: number,
): Promise<Evidence> {
  const sessions = await allSessions(world);
  const calls: (ToolPart & { session: string })[] = [];
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
  const modelRuns = new Map<string, string[]>();
  let providerBlock: Evidence["providerBlock"];
  for (const session of sessions) {
    const server = sessionServer(world, session);
    for (const part of await toolCalls(server, session.id).catch(() => []))
      calls.push({ ...part, session: session.id });
    const messages = await server.client.session
      .context({ sessionID: session.id })
      .catch(() => []);
    const last = messages.findLast((message) => message.type === "assistant");
    const error = last?.type === "assistant" ? last.error : undefined;
    if (
      error &&
      (error.type === "provider.free-limit" ||
        [401, 402, 403, 429].includes(error.status ?? 0))
    )
      providerBlock = { type: error.type, status: error.status };
    for (const message of messages) {
      if (message.type !== "assistant" || !("tokens" in message)) continue;
      if (message.tokens.output > 0) {
        const refs = modelRuns.get(session.id) ?? [];
        const ref = formatRef(message.model);
        if (!refs.includes(ref)) modelRuns.set(session.id, [...refs, ref]);
      }
      tokens.input += message.tokens.input;
      tokens.output += message.tokens.output;
      tokens.reasoning += message.tokens.reasoning;
      tokens.cacheRead += message.tokens.cache.read;
    }
  }
  const ownerMessages = await world.client.session
    .context({ sessionID: owner })
    .catch(() => []);
  const replies = ownerMessages
    .flatMap((message) =>
      message.type === "assistant" ? [text(message.content)] : [],
    )
    .filter(Boolean);
  const expected = playbookModel();
  const ownerReply = ownerMessages.findLast(
    (message) =>
      message.type === "assistant" &&
      message.finish === "stop" &&
      !message.error &&
      Boolean(text(message.content).trim()),
  );
  const git = async (...args: string[]) =>
    run("git", args, world.project, world.env).catch((error: unknown) =>
      String(error),
    );
  return {
    world,
    owner,
    modelResponded:
      ownerReply?.type === "assistant" &&
      ownerReply.model.providerID === expected.providerID &&
      ownerReply.model.id === expected.id &&
      (expected.variant === undefined ||
        ownerReply.model.variant === expected.variant),
    modelRuns,
    providerBlock,
    sessions,
    calls,
    reply: replies.at(-1) ?? "",
    replies,
    tokens,
    git: {
      log: await git("log", "--oneline", "--all", "-30"),
      status: await git("status", "--porcelain"),
      branches: await git("branch", "-a"),
      worktrees: await git("worktree", "list"),
    },
    pstack: await pstackStatus(world, owner).catch(() => undefined),
    answered: operatorLog.answered,
    forms: operatorLog.forms,
    timedOut,
    durationMs: Date.now() - started,
  };
}

export interface FileEdit {
  readonly path: string;
  readonly added: string;
  readonly when: number;
  readonly session: string;
}

export const callTime = (part: Evidence["calls"][number]) => {
  if (!("time" in part)) return 0;
  const { time } = part;
  if (typeof time !== "object" || time === null || !("created" in time))
    return 0;
  return typeof time.created === "number" ? time.created : 0;
};

/**
 * The files every completed edit, write and patch call touched, oldest first. A patch names its files only inside
 * `patchText` (`*** Add File: <path>`, `*** Update File: <path>`, `*** Move to: <path>`), so matching tool input as JSON
 * would miss them.
 */
export function fileEdits(calls: Evidence["calls"]): FileEdit[] {
  const edits: FileEdit[] = [];
  for (const part of calls) {
    if (
      !["edit", "write", "patch"].includes(part.name) ||
      part.state.status !== "completed"
    )
      continue;
    const input = part.state.input ?? {};
    const when = callTime(part);
    if (part.name !== "patch") {
      edits.push({
        path: inputText(input["path"] ?? input["filePath"]),
        added: inputText(input["content"] ?? input["newString"]),
        when,
        session: part.session,
      });
      continue;
    }
    let current: { path: string; lines: string[] } | undefined;
    const flush = () =>
      current &&
      edits.push({
        path: current.path,
        added: current.lines.join("\n"),
        when,
        session: part.session,
      });
    for (const line of inputText(input["patchText"]).split("\n")) {
      const header =
        /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line) ??
        /^\*\*\* Move to: (.+)$/.exec(line);
      if (header) {
        flush();
        current = { path: (header[1] ?? "").trim(), lines: [] };
      } else if (current && line.startsWith("+"))
        current.lines.push(line.slice(1));
    }
    flush();
  }
  return edits.toSorted((a, b) => a.when - b.when);
}

export async function packageTexts(installed: string) {
  const texts: { file: string; text: string }[] = [];
  for (const entry of await readdir(installed, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (
      !entry.isFile() ||
      !/\.(md|mdc|txt|ts|js|mjs|sh|json|ya?ml)$/.test(entry.name)
    )
      continue;
    const file = path.join(entry.parentPath, entry.name);
    if (path.relative(installed, file).split(path.sep).includes("node_modules"))
      continue;
    texts.push({ file, text: await readFile(file, "utf8").catch(() => "") });
  }
  return texts;
}

/**
 * Whether some vendored file names `missing` as a path, relative to its own folder, its skill's base directory (where the
 * native skill tool says relative paths start) or the package root. Only then is a failed read a broken reference.
 */
export function referenced(
  installed: string,
  texts: readonly { file: string; text: string }[],
  missing: string,
) {
  return texts.some(({ file, text }) => {
    const parts = path.relative(installed, file).split(path.sep);
    const skillBase =
      parts[0] === "skills" && parts.length > 2
        ? path.join(installed, "skills", parts[1] ?? "")
        : undefined;
    return [path.dirname(file), skillBase, installed].some((base) => {
      if (base === undefined) return false;
      const relative = path.relative(base, missing);
      for (
        let at = text.indexOf(relative);
        at !== -1;
        at = text.indexOf(relative, at + 1)
      )
        if (
          !/[\w./-]/.test(text[at - 1] ?? "") &&
          !/[\w/-]/.test(text[at + relative.length] ?? "")
        )
          return true;
      return false;
    });
  });
}

export async function portChecks(evidence: Evidence): Promise<Check[]> {
  const installed = evidence.world.installed;
  const failedReads = evidence.calls.filter(
    (part) =>
      part.name === "read" &&
      part.state.status === "error" &&
      inputText(part.state.input?.["path"]).startsWith(installed) &&
      /not found|ENOENT|does not exist/i.test(resultText(part)),
  );
  const texts = failedReads.length > 0 ? await packageTexts(installed) : [];
  const missingReads = failedReads.filter((part) =>
    referenced(installed, texts, String(part.state.input?.["path"])),
  );
  const guessedReads = failedReads.filter(
    (part) => !missingReads.includes(part),
  );
  const badSkills = evidence.calls.filter(
    (part) =>
      part.name === "skill" &&
      part.state.status === "error" &&
      /not found|unknown/i.test(resultText(part)),
  );
  const pstackInput = evidence.calls.filter(
    (part) =>
      part.name.startsWith("pstack_") &&
      part.state.status === "error" &&
      /invalid|expected|schema|decode/i.test(resultText(part)),
  );
  const spawns = evidence.calls.filter(
    (part) =>
      part.name === "pstack_spawn" &&
      part.state.status === "completed" &&
      part.state.input?.["sessionID"] === undefined,
  );
  const sessions = new Map(
    evidence.sessions.map((session) => [session.id, session]),
  );
  const models = new Set(
    spawns.map((part) => String(part.state.metadata?.["sessionID"])),
  );
  const expected = playbookModel();
  const base = `${expected.providerID}/${expected.id}`;
  const offModel = spawns.flatMap((part) => {
    const reported = part.state.metadata?.["model"];
    const id = String(part.state.metadata?.["sessionID"]);
    const selected = sessions.get(id)?.model;
    const used = evidence.modelRuns.get(id) ?? [];
    return selected?.split("#", 1)[0] === base &&
      selected === reported &&
      used.length === 1 &&
      used[0] === selected
      ? []
      : [
          `${id}: reported ${String(reported)}, selected ${selected ?? "none"}, generated ${used.join(", ") || "none"}`,
        ];
  });
  const workerForms = evidence.forms.filter(
    (form) =>
      models.has(form.session) ||
      (sessions.get(form.session)?.parentID ?? "") !== "",
  );
  const shown = (parts: readonly ToolPart[]) =>
    parts
      .map((part) =>
        inputText(part.state.input?.["path"]).replace(installed, "<package>"),
      )
      .join(", ");
  return [
    {
      name: "owner received a completed response from the live model",
      kind: "port",
      pass: evidence.modelResponded,
    },
    {
      name: "every package file that vendored text points to exists",
      kind: "port",
      pass: missingReads.length === 0,
      detail: shown(missingReads),
    },
    {
      name: "every skill the model loaded exists",
      kind: "port",
      pass: badSkills.length === 0,
      detail: badSkills
        .map((part) => JSON.stringify(part.state.input))
        .join(", "),
    },
    {
      name: "no pstack tool rejected its input as malformed",
      kind: "port",
      pass: pstackInput.length === 0,
      detail: pstackInput
        .map((part) => `${part.name}: ${resultText(part).slice(0, 200)}`)
        .join(" | "),
    },
    {
      name: "every new pstack worker generated with its reported model/variant",
      kind: "port",
      pass: offModel.length === 0,
      detail: offModel.join(" | "),
    },
    {
      name: "no worker showed the operator a question",
      kind: "port",
      pass: workerForms.length === 0,
      detail: workerForms.map((form) => form.title).join(", "),
    },
    {
      name: "opened no guessed package path (leaf skills load by ID)",
      kind: "playbook",
      pass: guessedReads.length === 0,
      detail: shown(guessedReads),
    },
  ];
}

export function playbookChecks(
  evidence: Evidence,
  playbook: string | undefined,
): Check[] {
  if (playbook === undefined || playbook === "") return [];
  const opened = evidence.calls.some(
    (part) =>
      part.state.status === "completed" &&
      ((part.name === "read" &&
        inputText(part.state.input?.["path"]).endsWith(
          `playbooks/${playbook}`,
        )) ||
        (part.name === "shell" &&
          inputText(part.state.input?.["command"]).includes(
            `playbooks/${playbook}`,
          ))),
  );
  const todos = evidence.calls.filter(
    (part) =>
      part.name === "todowrite" &&
      part.session === evidence.owner &&
      part.state.status === "completed",
  );
  return [
    { name: `opened playbooks/${playbook}`, kind: "playbook", pass: opened },
    {
      name: "wrote a native todo list",
      kind: "playbook",
      pass: todos.length > 0,
      detail: `${String(todos.length)} completed todowrite calls`,
    },
  ];
}

export async function runScenario(scenario: Scenario, reports: string) {
  const started = Date.now();
  const world = await startWorld(scenario.world ?? {});
  try {
    return await recordScenario(world, scenario, reports, started);
  } finally {
    await world.stop();
  }
}

async function recordScenario(
  world: World,
  scenario: Scenario,
  reports: string,
  started: number,
) {
  let evidence: Evidence | undefined;
  let checks: Check[] = [];
  let failure: string | undefined;
  let task: string | undefined;
  const operatorLog = operator(world);
  try {
    const context: SetupResult = (await scenario.setup?.(world)) ?? {};
    const deadline = started + scenario.minutes * 60_000;
    const owner = await world.client.session.create({
      ...at(world),
      title: scenario.id,
    });
    task =
      typeof scenario.task === "function"
        ? scenario.task(context)
        : scenario.task;
    if (scenario.plain === true)
      await world.client.session.prompt({ sessionID: owner.id, text: task });
    else
      await world.client.session.command({
        sessionID: owner.id,
        name: "poteto-mode",
        text: task,
      });
    if (scenario.interruptAfterMs !== undefined) {
      await sleep(scenario.interruptAfterMs);
      await interruptAll(world);
    }
    let timedOut = !(await quiescent(world, deadline));
    let ownerID = owner.id;
    for (const followUp of scenario.followUps ?? []) {
      if (timedOut) break;
      const sessionID =
        followUp.newSession === true
          ? (
              await world.client.session.create({
                ...at(world),
                title: `${scenario.id} follow-up`,
              })
            ).id
          : ownerID;
      const message =
        typeof followUp.text === "function"
          ? followUp.text(context)
          : followUp.text;
      if (followUp.plain === true)
        await world.client.session.prompt({ sessionID, text: message });
      else
        await world.client.session.command({
          sessionID,
          name: "poteto-mode",
          text: message,
        });
      if (followUp.interruptAfterMs !== undefined) {
        await sleep(followUp.interruptAfterMs);
        await interruptAll(world);
      }
      timedOut = !(await quiescent(world, deadline));
      if (followUp.newSession === true) ownerID = sessionID;
    }
    if (timedOut) await interruptAll(world);
    await operatorLog.stop();
    evidence = await gather(world, ownerID, operatorLog, timedOut, started);
    checks = [
      ...(await portChecks(evidence)),
      ...playbookChecks(evidence, scenario.playbook),
      ...(await scenario.checks(evidence, context)),
    ];
  } catch (error) {
    failure =
      error instanceof Error
        ? `${error.message}\n${error.stack ?? ""}`
        : String(error);
    await operatorLog.stop();
  }
  const report = {
    id: scenario.id,
    area: scenario.area,
    playbook: scenario.playbook ?? null,
    model: E2E_MODEL,
    task: task ?? null,
    failure: failure ?? null,
    providerBlock: evidence?.providerBlock ?? null,
    timedOut: evidence?.timedOut ?? null,
    durationMs: Date.now() - started,
    tokens: evidence?.tokens ?? null,
    sessions: evidence?.sessions.length ?? 0,
    modelsUsed: evidence ? Object.fromEntries(evidence.modelRuns) : {},
    toolCalls: evidence?.calls.length ?? 0,
    tools: Object.entries(
      (evidence?.calls ?? []).reduce<Record<string, number>>(
        (counts, part) => ({
          ...counts,
          [part.name]: (counts[part.name] ?? 0) + 1,
        }),
        {},
      ),
    ),
    toolErrors: (evidence?.calls ?? [])
      .filter((part) => part.state.status === "error")
      .map((part) => ({
        session: part.session,
        tool: part.name,
        input: JSON.stringify(part.state.input ?? {}).slice(0, 300),
        error: resultText(part).slice(0, 400),
      })),
    spawns: (evidence?.calls ?? [])
      .filter(
        (part) => part.name === "pstack_spawn" || part.name === "subagent",
      )
      .map((part) => ({
        tool: part.name,
        status: part.state.status,
        agent: part.state.input?.["agent"],
        role: part.state.input?.["role"] ?? null,
        host: part.state.metadata?.["host"] ?? null,
        directory: part.state.metadata?.["directory"] ?? null,
        sha: part.state.metadata?.["sha"] ?? null,
        model: part.state.metadata?.["model"] ?? null,
      })),
    reads: [
      ...new Set(
        (evidence?.calls ?? [])
          .filter((part) => part.name === "read")
          .map((part) =>
            inputText(part.state.input?.["path"])
              .replace(world.installed, "<package>")
              .replace(world.project, "<project>"),
          ),
      ),
    ],
    skills: (evidence?.calls ?? [])
      .filter((part) => part.name === "skill")
      .map((part) => inputText(part.state.input?.["id"])),
    shells: (evidence?.calls ?? [])
      .filter((part) => part.name === "shell")
      .map((part) => inputText(part.state.input?.["command"]).slice(0, 300)),
    answered: evidence?.answered ?? [],
    forms: evidence?.forms ?? [],
    pstack: evidence?.pstack
      ? {
          run: evidence.pstack.run,
          workers: evidence.pstack.workers.map((worker) => ({
            state: worker.state,
            placement: worker.placement,
            model: worker.model ?? null,
          })),
          automations: evidence.pstack.automations,
          verdicts: evidence.pstack.verdicts,
        }
      : null,
    git: evidence?.git ?? null,
    reply: evidence?.reply ?? "",
    checks,
  };
  await mkdir(reports, { recursive: true });
  await writeFile(
    path.join(reports, `${scenario.id}.json`),
    JSON.stringify(report, null, 2),
  );
  const transcripts: Record<string, unknown> = {};
  for (const session of evidence?.sessions ?? [])
    transcripts[session.id] = {
      ...session,
      messages: await sessionServer(world, session)
        .client.session.context({ sessionID: session.id })
        .catch(() => []),
    };
  await writeFile(
    path.join(reports, `${scenario.id}.transcripts.json`),
    JSON.stringify(transcripts, null, 1),
  );
  return report;
}
