import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const skillsDir = new URL("./skills/", import.meta.url);
const agentsDir = new URL("./agents/", import.meta.url);
const adapter = fileURLToPath(new URL("./docs/harness/opencode.md", import.meta.url));

async function readProfile(file) {
  const text = await readFile(file, "utf8");
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) throw new Error(`Missing frontmatter in ${fileURLToPath(file)}`);
  return {
    fields: parse(frontmatter[1]),
    body: text.slice(frontmatter[0].length).trim(),
  };
}

export default {
  id: "pstack",
  async setup(ctx) {
    const [skillFolders, agentFiles] = await Promise.all([
      readdir(skillsDir, { withFileTypes: true }),
      readdir(agentsDir, { withFileTypes: true }),
    ]);
    const skills = await Promise.all(skillFolders
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map(async ({ name: id }) => {
        const file = new URL(`${id}/SKILL.md`, skillsDir);
        const { fields, body } = await readProfile(file);
        return {
          id,
          name: fields.name,
          description: fields.description,
          path: fileURLToPath(file),
          content: body,
          autoinvoke: fields.metadata?.["opencode/autoinvoke"] ??
            (fields["disable-model-invocation"] !== true),
        };
      }));
    const agentProfiles = await Promise.all(agentFiles
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map(({ name }) => readProfile(new URL(name, agentsDir))));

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
      const match = prompt.text.match(/^\s*@([a-z0-9-]+)(?=[\s:,;!?]|\.(?:\s|$)|$)/i);
      const id = match?.[1].toLowerCase();
      if (!skillIDs.has(id)) return;

      const start = match[0].indexOf("@");
      const attachments = [...(prompt.files ?? []), ...(prompt.agents ?? [])];
      if (attachments.some(({ mention }) => mention?.start === start)) return;

      prompt.skills = [...(prompt.skills ?? []), { id }];
    });
  },
};
