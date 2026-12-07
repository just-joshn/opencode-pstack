import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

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

const mention = /@([a-z0-9-]+)(?=$|\s|[:,;!?)"]|'s?(?:$|\s|[:,;!?)"]|\.+(?:\s|$))|\.+(?:\s|$))/iy;

function leadingMentions(text) {
  const found = [];
  let at = 0;
  for (;;) {
    const gap = text.slice(at).search(/\S/);
    if (gap < 0) return found;
    at += gap;
    if (text[at] !== "@") return found;
    mention.lastIndex = at;
    const match = mention.exec(text);
    if (!match) return found;
    found.push({ id: match[1].toLowerCase(), start: at });
    at = mention.lastIndex;
  }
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
    await ctx.agent.transform((editor) => {
      for (const { fields, body } of agentProfiles) {
        if (editor.get(fields.name)) continue;
        editor.update(fields.name, (agent) => {
          agent.description = fields.description;
          agent.mode = fields.mode;
          agent.system = `Read \`${adapter}\` for the OpenCode workflow.\n\n${body}`;
          agent.permissions.push(...(fields.permissions ?? []));
        });
      }
    });

    const skillIDs = new Set(skills.map(({ id }) => id));
    await ctx.session.hook("prompt", ({ prompt }) => {
      const attachments = [...(prompt.files ?? []), ...(prompt.agents ?? [])];
      const attached = new Set((prompt.skills ?? []).map(({ id }) => id));
      const added = [];
      for (const { id, start } of leadingMentions(prompt.text)) {
        if (!skillIDs.has(id) || attached.has(id)) continue;
        if (attachments.some(({ mention }) => mention?.start === start)) continue;
        attached.add(id);
        added.push({ id });
      }
      if (added.length) prompt.skills = [...(prompt.skills ?? []), ...added];
    });
  },
};
