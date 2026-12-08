import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { leadingMentions } from "./mentions.mjs";

const skillsDir = new URL("./skills/", import.meta.url);
const agentsDir = new URL("./agents/", import.meta.url);
const adapter = fileURLToPath(new URL("./docs/harness/opencode.md", import.meta.url));

async function readProfile(file) {
  const text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) throw new Error("missing frontmatter");
  const fields = parse(frontmatter[1]);
  if (typeof fields?.name !== "string" || !fields.name) throw new Error("missing name");
  return { fields, body: text.slice(frontmatter[0].length).trim() };
}

const filled = (value) => typeof value === "string" && value !== "";

function validateAgent({ description, mode, permissions }) {
  if (!filled(description)) throw new Error("missing description");
  if (!["subagent", "primary", "all"].includes(mode)) throw new Error("mode must be subagent, primary or all");
  if (permissions === undefined) return;
  const valid = Array.isArray(permissions) && permissions.every((rule) =>
    rule !== null && typeof rule === "object" && filled(rule.action) && filled(rule.resource) &&
    ["allow", "deny", "ask"].includes(rule.effect));
  if (!valid) throw new Error("permissions must be a list of {action, resource, effect} rules");
}

const wildcard = (pattern) => new RegExp(
  `^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`,
  process.platform === "win32" ? "si" : "s",
);

const compileRule = ({ action, resource, effect }) => ({
  action: wildcard(action),
  resource: wildcard(resource),
  bareCommand: resource.endsWith(" *") ? wildcard(resource.slice(0, -2)) : undefined,
  effect,
});

const matches = (rule, action, resource) => rule.action.test(action) &&
  (rule.resource.test(resource) || (action === "shell" && rule.bareCommand?.test(resource) === true));

async function loadEach(entries, load) {
  const loaded = await Promise.all(entries.map(async (entry) => {
    try {
      return await load(entry);
    } catch (error) {
      console.warn(`[pstack] skipped ${entry.file}: ${error.message}`);
    }
  }));
  return loaded.filter(Boolean);
}

export default {
  id: "pstack",
  async setup(ctx) {
    const skills = await loadEach(
      (await readdir(skillsDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map(({ name: id }) => ({ id, file: fileURLToPath(new URL(`${id}/SKILL.md`, skillsDir)) })),
      async ({ id, file }) => {
        const { fields, body } = await readProfile(file);
        if (typeof fields.description !== "string" || !fields.description) throw new Error("missing description");
        const autoinvoke = fields.metadata?.["opencode/autoinvoke"];
        return {
          id,
          name: fields.name,
          description: fields.description,
          path: file,
          content: body,
          autoinvoke: typeof autoinvoke === "boolean" ? autoinvoke : fields["disable-model-invocation"] !== true,
        };
      },
    );
    const agentProfiles = await loadEach(
      (await readdir(agentsDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map(({ name }) => ({ file: fileURLToPath(new URL(name, agentsDir)) })),
      async ({ file }) => {
        const profile = await readProfile(file);
        validateAgent(profile.fields);
        return profile;
      },
    );

    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        if (!editor.get(skill.id)) editor.add(skill);
      }
    });
    const enforced = new Map();
    await ctx.agent.transform((editor) => {
      enforced.clear();
      for (const { fields, body } of agentProfiles) {
        if (editor.get(fields.name)) continue;
        enforced.set(fields.name, (fields.permissions ?? []).map(compileRule));
        editor.update(fields.name, (agent) => {
          agent.description = fields.description;
          agent.mode = fields.mode;
          agent.system = `Read \`${adapter}\` for the OpenCode workflow.\n\n${body}`;
          agent.permissions.push(...(fields.permissions ?? []));
        });
      }
    });

    await ctx.permission.hook("evaluate", async (event) => {
      const rules = enforced.get(event.agent);
      if (!rules) return;
      const deniesAny = (resources) => resources.some((resource) =>
        rules.findLast((rule) => matches(rule, event.action, resource))?.effect === "deny");
      let denied = event.resources.find((resource) => deniesAny([resource]));
      if (denied === undefined && event.action === "read") {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        const root = await realpath(session.location.directory);
        for (const resource of event.resources) {
          const target = await realpath(path.resolve(root, resource)).catch(() => undefined);
          if (target === undefined) continue;
          const relative = path.relative(root, target);
          const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
          if (deniesAny([outside ? target : relative])) {
            denied = resource;
            break;
          }
        }
      }
      if (denied === undefined) return;
      event.effect = "deny";
      event.message = `${event.agent} denies ${event.action} on ${denied}`;
    });

    await ctx.session.hook("prompt", async ({ prompt }) => {
      const mentions = leadingMentions(prompt.text);
      if (!mentions.length) return;
      const skillIDs = (await ctx.skill.list()).data.map(({ id }) => id);
      const resolve = (typed) => skillIDs.find((id) => id === typed) ??
        skillIDs.find((id) => id.toLowerCase() === typed.toLowerCase());
      const attachments = [...(prompt.files ?? []), ...(prompt.agents ?? [])];
      const attached = new Set((prompt.skills ?? []).map(({ id }) => id));
      const added = [];
      for (const { id: typed, start } of mentions) {
        const id = resolve(typed);
        if (!id || attached.has(id)) continue;
        if (attachments.some(({ mention }) => mention?.start === start)) continue;
        attached.add(id);
        added.push({ id });
      }
      if (added.length) prompt.skills = [...(prompt.skills ?? []), ...added];
    });
  },
};
