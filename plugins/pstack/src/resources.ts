/**
 * Registers the vendored skills, agents and commands with native transforms.
 *
 * Files in an npm package are not discovered on their own, so each `SKILL.md` and agent file is read from this
 * package and added under its real path, which keeps every relative reference in the upstream text working. An ID
 * that another source already defines keeps that definition, and the collision is reported instead of overwritten.
 * The Benny pack is never registered.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Model, Skill } from "@opencode/plugin";
import { ConfigAgent } from "@opencode/schema/config/agent";
import { Schema } from "effect";
import { parse } from "yaml";
import { formatRef, type ModelRef } from "./models.ts";
import { type Ctx, isRecord } from "./run-state.ts";

export const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export interface VendoredAgent {
  readonly id: string;
  readonly config: ConfigAgent.Info;
}

export function parseFrontmatter(text: string): {
  data: Record<string, unknown>;
  body: string;
} {
  const block =
    /^\uFEFF?---[ \t]*\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/.exec(text);
  if (block?.[1] === undefined) return { data: {}, body: text };
  const data: unknown = parse(block[1]);
  if (data !== null && !isRecord(data))
    throw new Error("Markdown frontmatter must be a YAML mapping");
  return { data: data ?? {}, body: text.slice(block[0].length) };
}

// OpenCode 2.4.3 also accepts compatibility boolean spellings in either skill field.
const SKILL_BOOLEANS: ReadonlyMap<unknown, boolean> = new Map<unknown, boolean>(
  [
    [true, true],
    [1, true],
    ["true", true],
    ["yes", true],
    ["on", true],
    ["1", true],
    [false, false],
    [0, false],
    ["false", false],
    ["no", false],
    ["off", false],
    ["0", false],
  ],
);

function skillBoolean(value: unknown) {
  const normalized =
    typeof value === "string" ? value.trim().toLowerCase() : value;
  return SKILL_BOOLEANS.get(normalized);
}

export async function loadSkills(root = PACKAGE_ROOT): Promise<Skill.Info[]> {
  const directory = path.join(root, "skills");
  const entries = await readdir(directory, { withFileTypes: true });
  const skills: Skill.Info[] = [];
  for (const entry of entries
    .filter(
      (item) =>
        item.isDirectory() &&
        !item.name.startsWith(".") &&
        item.name !== "node_modules",
    )
    .toSorted((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name, "SKILL.md");
    const source = await readFile(file, "utf8").catch((error: unknown) => {
      if (!isRecord(error) || error["code"] !== "ENOENT") throw error;
    });
    if (source === undefined) continue;
    const { data, body } = parseFrontmatter(source);
    const { name, description, metadata } = data;
    if (
      (name !== undefined && typeof name !== "string") ||
      (description !== undefined && typeof description !== "string")
    )
      throw new Error(
        `${file}: skill name and description must be strings when present`,
      );
    const autoinvoke =
      (isRecord(metadata)
        ? skillBoolean(metadata["opencode/autoinvoke"])
        : undefined) ??
      (skillBoolean(data["disable-model-invocation"]) === true
        ? false
        : undefined);
    skills.push({
      id: Skill.ID.make(entry.name),
      name: Skill.Name.make(name ?? entry.name),
      ...(description === undefined ? {} : { description }),
      ...(autoinvoke === undefined ? {} : { autoinvoke }),
      path: Skill.Info.fields.path.make(file),
      content: body,
    });
  }
  return skills;
}

const decodeAgent = Schema.decodeUnknownSync(ConfigAgent.Info);

export async function loadAgents(
  root = PACKAGE_ROOT,
): Promise<VendoredAgent[]> {
  const directory = path.join(root, "agents");
  const entries = await readdir(directory, { withFileTypes: true });
  const agents: VendoredAgent[] = [];
  for (const entry of entries
    .filter((item) => item.isFile() && item.name.endsWith(".md"))
    .toSorted((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    const { data, body } = parseFrontmatter(await readFile(file, "utf8"));
    const id =
      typeof data["name"] === "string"
        ? data["name"]
        : path.basename(file, ".md");
    agents.push({ id, config: decodeAgent({ ...data, system: body.trim() }) });
  }
  return agents;
}

/**
 * Registers each vendored skill under its real path. A skill another source added first keeps its definition. A source
 * whose transform runs later, such as project skill discovery, replaces ours, so the other definition wins in either
 * order; `findCollisions` reads the final registry to report it.
 */
export function registerSkills(ctx: Ctx, skills: readonly Skill.Info[]) {
  return ctx.skill.transform((editor) => {
    for (const skill of skills) {
      const existing = editor.get(skill.id);
      if (existing && existing.path !== skill.path) continue;
      editor.add(skill);
    }
  });
}

/**
 * Register the bundled Markdown profiles before OpenCode applies its user and project agent configuration.
 * The code role supplies poteto-agent's default model; each worker selects its own model on its session.
 */
export function registerAgents(
  ctx: Ctx,
  agents: readonly VendoredAgent[],
  modelFor: (agent: VendoredAgent) => ModelRef | undefined,
) {
  return ctx.agent.transform((editor) => {
    for (const agent of agents) {
      const { disabled, permissions, model, request, ...settings } =
        agent.config;
      if (disabled === true || editor.get(agent.id)) continue;
      const selected =
        modelFor(agent) ??
        (model && {
          providerID: model.providerID,
          id: model.model,
          ...(model.variant === undefined ? {} : { variant: model.variant }),
        });
      editor.update(agent.id, (info) => {
        Object.assign(info, settings);
        if (selected) info.model = Model.Ref.parse(formatRef(selected));
        if (request) {
          Object.assign(info.request.headers, request.headers);
          Object.assign(info.request.body, request.body);
        }
        if (permissions) info.permissions.push(...permissions);
      });
    }
  });
}

export interface CommandSpec {
  readonly name: string;
  readonly description?: string;
  readonly execute: (input: CommandInput) => Promise<void>;
}

export type CommandInput = Parameters<
  Parameters<Parameters<Ctx["command"]["transform"]>[0]>[0]["add"]
>[0]["execute"] extends (input: infer I) => Promise<void>
  ? I
  : never;

/**
 * Registers commands, skipping a name another source already uses. `existing` comes from `ctx.command.list()`; the
 * command editor cannot read entries, so a source registered later wins the same way it does for skills.
 */
export function registerCommands(
  ctx: Ctx,
  specs: readonly CommandSpec[],
  existing: ReadonlySet<string>,
) {
  const owned = specs.filter((spec) => !existing.has(spec.name));
  return ctx.command.transform((editor) => {
    for (const spec of owned)
      editor.add({
        name: spec.name,
        ...(typeof spec.description === "string" && spec.description !== ""
          ? { description: spec.description }
          : {}),
        execute: spec.execute,
      });
  });
}

export interface Collisions {
  readonly skills: readonly string[];
  readonly agents: readonly string[];
  readonly commands: readonly string[];
}

export async function findCollisions(
  ctx: Ctx,
  vendored: {
    readonly skills: readonly Skill.Info[];
    readonly agents: readonly VendoredAgent[];
    readonly commands: readonly CommandSpec[];
  },
  directory?: string,
  signal?: AbortSignal,
): Promise<Collisions> {
  const at =
    typeof directory === "string" && directory !== ""
      ? { location: { directory } }
      : undefined;
  const request = signal && { signal };
  const [skills, agents, commands] = await Promise.all([
    ctx.skill.list(at, request),
    ctx.agent.list(at, request),
    ctx.command.list(at, request),
  ]);
  const skillPaths = new Map(
    skills.data.map((skill) => [skill.id, skill.path]),
  );
  const agentSystems = new Map(
    agents.data.map((agent) => [agent.id, agent.system]),
  );
  const commandDescriptions = new Map(
    commands.data.map((command) => [command.name, command.description]),
  );
  return {
    skills: vendored.skills
      .filter(
        (skill) =>
          skillPaths.has(skill.id) && skillPaths.get(skill.id) !== skill.path,
      )
      .map((skill) => skill.id),
    agents: vendored.agents
      .filter(
        (agent) =>
          agentSystems.has(agent.id) &&
          agentSystems.get(agent.id) !== agent.config.system,
      )
      .map((agent) => agent.id),
    commands: vendored.commands
      .filter(
        (command) =>
          commandDescriptions.has(command.name) &&
          commandDescriptions.get(command.name) !== command.description,
      )
      .map((command) => command.name),
  };
}

export const describeCollisions = (collisions: Collisions) => [
  ...(collisions.skills.length > 0
    ? [
        `Skills whose active definition comes from another source: ${collisions.skills.join(", ")}`,
      ]
    : []),
  ...(collisions.agents.length > 0
    ? [
        `Agents with a system prompt from another source: ${collisions.agents.join(", ")}`,
      ]
    : []),
  ...(collisions.commands.length > 0
    ? [
        `Commands whose active definition comes from another source: ${collisions.commands.join(", ")}`,
      ]
    : []),
];

export class SkillUnavailableError extends Error {}

export async function assertSkill(ctx: Ctx, sessionID: string, id: string) {
  const session = await ctx.session.get({ sessionID });
  const { data } = await ctx.skill.list({ location: session.location });
  if (!data.some((skill) => skill.id === id))
    throw new SkillUnavailableError(
      `Skill "${id}" is not available at this session's location.`,
    );
  await ctx.permission.assert({
    sessionID,
    action: "skill",
    resources: [id],
    save: [id],
  });
}

// OpenCode 2.4.3 reports a deny or a rejection with feedback as a Tool.Error around these, and a plain rejection as is.
const PERMISSION_OUTCOMES: ReadonlySet<string> = new Set([
  "Permission.BlockedError",
  "Permission.CorrectedError",
  "Permission.DeclinedError",
]);
const tagOf = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  typeof value._tag === "string"
    ? value._tag
    : undefined;

export function skillRefused(error: unknown) {
  if (error instanceof SkillUnavailableError) return true;
  const cause =
    typeof error === "object" && error !== null && "error" in error
      ? error.error
      : undefined;
  return [tagOf(error), tagOf(cause)].some(
    (tag) => tag !== undefined && PERMISSION_OUTCOMES.has(tag),
  );
}

/** Existing mention offsets are only valid for the original prompt text. Retain the attachments themselves. */
export function withPromptText(
  prompt: CommandInput["prompt"],
  text: string,
): Pick<
  Parameters<Ctx["session"]["prompt"]>[0],
  "text" | "files" | "agents" | "skills"
> {
  const keepMention = <T>(mention: T | undefined) =>
    prompt.text === text && mention !== undefined ? { mention } : {};
  return {
    text,
    files: prompt.files?.map(({ uri, source, name, description, mention }) => ({
      uri,
      ...(source === undefined ? {} : { source }),
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...keepMention(mention),
    })),
    agents: prompt.agents?.map(({ name, mention }) => ({
      name,
      ...keepMention(mention),
    })),
    skills: prompt.skills?.map(({ id, mention }) => ({
      id,
      ...keepMention(mention),
    })),
  };
}

export interface CommandFile {
  readonly name: string;
  readonly skill: string;
}

export async function loadCommandFiles(
  root = PACKAGE_ROOT,
): Promise<CommandFile[]> {
  const directory = path.join(root, "commands");
  const files: CommandFile[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true }))
    .filter((item) => item.isFile() && item.name.endsWith(".md"))
    .toSorted((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    const { data } = parseFrontmatter(await readFile(file, "utf8"));
    if (typeof data["skill"] !== "string")
      throw new Error(`${file}: a command file names its skill`);
    files.push({
      name: path.basename(entry.name, ".md"),
      skill: data["skill"],
    });
  }
  return files;
}

export function skillCommand(ctx: Ctx, skill: Skill.Info): CommandSpec {
  return {
    name: skill.id,
    ...(typeof skill.description === "string" && skill.description !== ""
      ? { description: skill.description.split("\n", 1).join("").slice(0, 160) }
      : {}),
    execute: async (input) => {
      await assertSkill(ctx, input.sessionID, skill.id);
      const prompt = withPromptText(
        input.prompt,
        input.prompt.text.trim() === "" ? `/${skill.id}` : input.prompt.text,
      );
      const skills = prompt.skills ?? [];
      await ctx.session.prompt({
        ...prompt,
        sessionID: input.sessionID,
        skills: skills.some((attachment) => attachment.id === skill.id)
          ? skills
          : [...skills, { id: skill.id }],
        delivery: input.delivery,
      });
    },
  };
}
