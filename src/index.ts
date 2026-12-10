import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { extractLeadingMentions } from "./mentions.ts";
import {
  compilePermissionRule,
  deniedTools,
  evaluatePermissionRules,
  isPathOutsideRoot,
  type CompiledRule,
} from "./permissions.ts";
import { loadBundledAgents, loadBundledSkills } from "./profiles.ts";

const SKILLS_DIR = new URL("../skills/", import.meta.url);
const AGENTS_DIR = new URL("../agents/", import.meta.url);
const ADAPTER_PATH = fileURLToPath(new URL("../docs/harness/opencode.md", import.meta.url));
const WORKER_URI = new URL("../skills/poteto-mode/worker.md", import.meta.url).href;

export default Plugin.define({
  id: "pstack",
  async setup(ctx) {
    const [skills, agents] = await Promise.all([
      loadBundledSkills(SKILLS_DIR),
      loadBundledAgents(AGENTS_DIR),
    ]);

    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        if (editor.get(skill.id)) continue;
        editor.add({
          id: Skill.ID.make(skill.id),
          name: Skill.Name.make(skill.name),
          description: skill.description,
          path: Skill.Info.fields.path.make(skill.path),
          content: skill.content,
          autoinvoke: skill.autoinvoke,
        });
      }
    });

    const enforcedRules = new Map<string, CompiledRule[]>();
    await ctx.agent.transform((editor) => {
      enforcedRules.clear();
      for (const profile of agents) {
        const existed = editor.get(profile.name) !== undefined;
        enforcedRules.set(profile.name, profile.permissions.map(compilePermissionRule));
        editor.update(profile.name, (agent) => {
          if (!existed) {
            agent.description = profile.description;
            agent.mode = profile.mode;
            agent.system = `Read \`${ADAPTER_PATH}\` once per session before following pstack skills.\n\n${profile.body}`;
          }
          agent.permissions.push(...profile.permissions);
        });
      }
    });

    const existingCommands = new Set(
      (await ctx.command.list()).data.map(({ name }) => name),
    );
    await ctx.command.transform((editor) => {
      for (const skill of skills) {
        const execute = async ({ sessionID, prompt, delivery }: Parameters<Parameters<typeof editor.add>[0]["execute"]>[0]) => {
          const currentSkills = prompt.skills ?? [];
          const alreadyAttached = currentSkills.some(({ id }) => id === skill.id);
          const nextSkills = alreadyAttached
            ? currentSkills
            : [...currentSkills, { id: Skill.ID.make(skill.id) }];
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            skills: nextSkills,
            delivery,
          });
        };

        const namespaced = `pstack:${skill.id}`;
        if (!existingCommands.has(namespaced)) {
          editor.add({
            name: namespaced,
            description: skill.description,
            execute,
          });
        }
        if (!existingCommands.has(skill.id)) {
          editor.add({
            name: skill.id,
            description: skill.description,
            execute,
          });
        }
      }
    });

    await ctx.permission.hook("evaluate", async (event) => {
      const agent = event.agent ?? (await ctx.session.get({ sessionID: event.sessionID })).agent;
      const rules = agent && enforcedRules.get(agent);
      if (!rules) return;

      const isDenied = (resource: string) =>
        evaluatePermissionRules(rules, event.action, resource) === "deny";

      let denied = event.resources.find(isDenied);
      if (denied === undefined && event.action === "read") {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        const root = await realpath(session.location.directory);
        for (const resource of event.resources) {
          const resolved = await realpath(path.resolve(root, resource)).catch(() => undefined);
          if (resolved === undefined) continue;
          const checkTarget = isPathOutsideRoot(root, resolved)
            ? resolved
            : path.relative(root, resolved);
          if (isDenied(checkTarget)) {
            denied = resource;
            break;
          }
        }
      }
      if (denied === undefined) return;
      event.effect = "deny";
      event.message = `${agent} denies ${event.action} on ${denied}`;
    });

    await ctx.session.hook("context", async (event) => {
      const rules = enforcedRules.get(event.agent);
      if (!rules) return;
      for (const name of deniedTools(rules, Object.keys(event.tools))) delete event.tools[name];
    });

    await ctx.session.hook("prompt", async ({ sessionID, prompt }) => {
      const session = await ctx.session.get({ sessionID });
      if (session.agent === "pstack/poteto-agent" && (await ctx.session.context({ sessionID })).length === 0) {
        if (!(prompt.skills ?? []).some(({ id }) => id === "poteto-mode")) {
          prompt.skills = [...(prompt.skills ?? []), { id: Skill.ID.make("poteto-mode") }];
        }
        prompt.files = [...(prompt.files ?? []), { uri: WORKER_URI }];
      }

      const mentions = extractLeadingMentions(prompt.text);
      if (mentions.length === 0) return;
      const registeredIDs = (await ctx.skill.list()).data.map(({ id }) => id);
      const resolveID = (typed: string) =>
        registeredIDs.find((id) => id === typed) ??
        registeredIDs.find((id) => id.toLowerCase() === typed.toLowerCase());

      const existingAttachments = [...(prompt.files ?? []), ...(prompt.agents ?? [])];
      const attached = new Set((prompt.skills ?? []).map(({ id }) => id));
      const additions: { id: Skill.ID }[] = [];

      for (const { id: typed, start } of mentions) {
        const resolved = resolveID(typed);
        if (!resolved) continue;
        const skillID = Skill.ID.make(resolved);
        if (attached.has(skillID)) continue;
        if (existingAttachments.some(({ mention }) => mention?.start === start)) continue;
        attached.add(skillID);
        additions.push({ id: skillID });
      }

      if (additions.length > 0) {
        prompt.skills = [...(prompt.skills ?? []), ...additions];
      }
    });
  },
});
