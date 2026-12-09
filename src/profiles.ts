import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export type PermissionEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: PermissionEffect;
}

export interface LoadedSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly content: string;
  readonly autoinvoke: boolean;
}

export interface LoadedAgent {
  readonly name: string;
  readonly description: string;
  readonly mode: "subagent" | "primary" | "all";
  readonly permissions: readonly PermissionRule[];
  readonly body: string;
}

interface FrontmatterDoc {
  readonly fields: Record<string, unknown>;
  readonly body: string;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

function isPermissionRule(value: unknown): value is PermissionRule {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isNonEmptyString(candidate.action) &&
    isNonEmptyString(candidate.resource) &&
    (candidate.effect === "allow" || candidate.effect === "deny" || candidate.effect === "ask")
  );
}

async function readFrontmatter(filePath: string): Promise<FrontmatterDoc> {
  const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error("missing YAML frontmatter");
  const parsed: unknown = parse(match[1]);
  if (typeof parsed !== "object" || parsed === null) throw new Error("frontmatter must be a mapping");
  return {
    fields: parsed as Record<string, unknown>,
    body: raw.slice(match[0].length).trim(),
  };
}

async function loadSafely<TInput extends { readonly file: string }, TResult>(
  entries: readonly TInput[],
  loader: (entry: TInput) => Promise<TResult>,
): Promise<TResult[]> {
  const results = await Promise.all(
    entries.map(async (entry): Promise<TResult | undefined> => {
      try {
        return await loader(entry);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[opencode-pstack] skipped ${entry.file}: ${message}`);
        return undefined;
      }
    }),
  );
  const loaded: TResult[] = [];
  for (const item of results) {
    if (item !== undefined) loaded.push(item);
  }
  return loaded;
}

export async function loadBundledSkills(skillsDir: URL): Promise<LoadedSkill[]> {
  const entries = (await readdir(skillsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map(({ name: id }) => ({
      id,
      file: fileURLToPath(new URL(`${id}/SKILL.md`, skillsDir)),
    }));

  return loadSafely(entries, async ({ id, file }) => {
    const { fields, body } = await readFrontmatter(file);
    if (!isNonEmptyString(fields.name)) throw new Error("missing name");
    if (!isNonEmptyString(fields.description)) throw new Error("missing description");
    const metadata = typeof fields.metadata === "object" && fields.metadata !== null
      ? (fields.metadata as Record<string, unknown>)
      : undefined;
    const explicitAutoinvoke = metadata?.["opencode/autoinvoke"];
    const autoinvoke = typeof explicitAutoinvoke === "boolean"
      ? explicitAutoinvoke
      : fields["disable-model-invocation"] !== true;

    return {
      id,
      name: fields.name,
      description: fields.description,
      path: file,
      content: body,
      autoinvoke,
    };
  });
}

export async function loadBundledAgents(agentsDir: URL): Promise<LoadedAgent[]> {
  const entries = (await readdir(agentsDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map(({ name }) => ({
      file: fileURLToPath(new URL(name, agentsDir)),
    }));

  return loadSafely(entries, async ({ file }) => {
    const { fields, body } = await readFrontmatter(file);
    if (!isNonEmptyString(fields.name)) throw new Error("missing name");
    if (!isNonEmptyString(fields.description)) throw new Error("missing description");
    if (fields.mode !== "subagent" && fields.mode !== "primary" && fields.mode !== "all") {
      throw new Error("mode must be subagent, primary, or all");
    }
    const rawPermissions = fields.permissions;
    if (rawPermissions !== undefined && (!Array.isArray(rawPermissions) || !rawPermissions.every(isPermissionRule))) {
      throw new Error("permissions must be a list of {action, resource, effect} rules");
    }

    return {
      name: fields.name,
      description: fields.description,
      mode: fields.mode,
      permissions: rawPermissions ?? [],
      body,
    };
  });
}
