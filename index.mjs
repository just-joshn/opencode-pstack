import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

async function readMarkdown(file) {
  const source = await readFile(file, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (!match) throw new Error(`Missing frontmatter in ${fileURLToPath(file)}`);
  return { attributes: parse(match[1]), body: source.slice(match[0].length) };
}

export default {
  id: "pstack",
  async setup(ctx) {
    const skillsDir = new URL("./skills/", import.meta.url);
    const agentsDir = new URL("./agents/", import.meta.url);
    const skills = [];
    const agents = [];

    for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const file = new URL(`${entry.name}/SKILL.md`, skillsDir);
      const { attributes, body } = await readMarkdown(file);
      const autoinvoke =
        attributes.metadata?.["opencode/autoinvoke"] ??
        (attributes["disable-model-invocation"] === true ? false : undefined);
      skills.push({
        id: entry.name,
        name: attributes.name ?? entry.name,
        description: attributes.description,
        path: fileURLToPath(file),
        content: body,
        ...(autoinvoke === undefined ? {} : { autoinvoke }),
      });
    }

    for (const entry of await readdir(agentsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const { attributes, body } = await readMarkdown(new URL(entry.name, agentsDir));
      agents.push({
        id: attributes.name ?? entry.name.slice(0, -3),
        description: attributes.description,
        mode: attributes.mode,
        system: body.trim(),
      });
    }

    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        if (!editor.get(skill.id)) editor.add(skill);
      }
    });
    await ctx.agent.transform((editor) => {
      for (const { id, ...agent } of agents) {
        if (!editor.get(id)) {
          editor.update(id, (info) => Object.assign(info, agent));
        }
      }
    });
  },
};
