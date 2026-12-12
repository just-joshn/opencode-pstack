import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"
import { parse } from "yaml"

const root = new URL("../", import.meta.url)
const pluginDirectory = fileURLToPath(root).replaceAll("\\", "/")
const adapter = fileURLToPath(new URL("docs/harness/opencode.md", root))
const worker = fileURLToPath(new URL("skills/poteto-mode/worker.md", root))
const reviewerID = "pstack/comment-sicko"
const reviewTools = new Set(["read", "glob", "grep"])

async function readMarkdown(file: URL) {
  const source = await readFile(file, "utf8")
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  if (!match) throw new Error(`${file.pathname}: expected YAML frontmatter`)

  const fields = parse(match[1]) as {
    name?: unknown
    description?: unknown
    metadata?: { "opencode/autoinvoke"?: boolean }
    "disable-model-invocation"?: boolean
  } | null
  if (typeof fields?.name !== "string" || typeof fields.description !== "string") {
    throw new Error(`${file.pathname}: expected a name and description`)
  }
  return {
    name: fields.name,
    description: fields.description,
    autoinvoke: fields.metadata?.["opencode/autoinvoke"] ?? (fields["disable-model-invocation"] !== true),
    content: source.slice(match[0].length).trim(),
  }
}

async function readSkills() {
  const entries = await readdir(new URL("skills/", root), { withFileTypes: true })
  const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  return Promise.all(ids.map(async (id) => {
    const file = new URL(`skills/${id}/SKILL.md`, root)
    const skill = await readMarkdown(file)
    return {
      ...skill,
      id: Skill.ID.make(id),
      name: Skill.Name.make(skill.name),
      path: Skill.Info.fields.path.make(fileURLToPath(file)),
      autoinvoke: skill.autoinvoke !== false,
    }
  }))
}

export default Plugin.define({
  id: "pstack-opencode-adaptor",
  async setup(ctx) {
    const [skills, poteto, reviewer] = await Promise.all([
      readSkills(),
      readMarkdown(new URL("agents/poteto-agent.md", root)),
      readMarkdown(new URL("agents/comment-sicko.md", root)),
    ])

    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        if (!editor.get(skill.id)) editor.add(skill)
      }
    })

    await ctx.agent.transform((editor) => {
      editor.update("pstack/poteto-agent", (agent) => {
        agent.mode = "subagent"
        agent.description = poteto.description
        agent.system = `Read ${worker} before anything else.\nRead ${adapter} before applying pstack instructions.\n\n${poteto.content}`
      })
      editor.update(reviewerID, (agent) => {
        agent.mode = "subagent"
        agent.description = reviewer.description
        agent.system = reviewer.content
        agent.permissions.push(
          { action: "*", resource: "*", effect: "deny" },
          ...Array.from(reviewTools, (action) => ({ action, resource: "*", effect: "allow" as const })),
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "external_directory", resource: `${pluginDirectory}*`, effect: "allow" },
        )
      })
    })

    await ctx.session.hook("context", (event) => {
      if (event.agent !== reviewerID) return
      for (const name of Object.keys(event.tools)) {
        if (!reviewTools.has(name)) delete event.tools[name]
      }
    })

    const commands = new Set((await ctx.command.list()).data.map(({ name }) => name))
    await ctx.command.transform((editor) => {
      for (const { id } of skills) {
        for (const name of [id, `pstack:${id}`]) {
          if (commands.has(name)) continue
          editor.add({
            name,
            description: `Run the ${id} skill`,
            execute: async ({ sessionID, prompt, delivery }) => {
              const attachments = prompt.skills ?? []
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                delivery,
                text: prompt.text || `Follow the ${id} skill.`,
                skills: attachments.some((skill) => skill.id === id)
                  ? attachments
                  : [...attachments, { id }],
              })
            },
          })
        }
      }
    })
  },
})
