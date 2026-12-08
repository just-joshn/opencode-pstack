import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { leadingMentions } from "../mentions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const guide = "docs/guide";
const link = /\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;
const skills = new Set(readdirSync(join(root, "skills")).filter((name) =>
  existsSync(join(root, "skills", name, "SKILL.md")),
));
const adapter = "docs/harness/opencode.md";
const named = [
  "README.md",
  adapter,
  ...readdirSync(join(root, guide)).filter((name) => name.endsWith(".md")).map((name) => `${guide}/${name}`),
];

function markdown(dir) {
  return readdirSync(join(root, dir)).flatMap((name) => {
    if (name === "node_modules") return [];
    const path = `${dir}/${name}`;
    if (statSync(join(root, path)).isDirectory()) return markdown(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

const docs = [...new Set([...named, ...markdown("skills"), ...markdown("agents"), ...markdown("docs")])];
const agentNames = new Map(readdirSync(join(root, "agents"))
  .filter((name) => name.endsWith(".md"))
  .map((name) => {
    const file = `agents/${name}`;
    const frontmatter = readFileSync(join(root, file), "utf8").match(/^---\n([\s\S]*?)\n---/);
    return [file, parse(frontmatter[1]).name];
  }));
const externalCommands = new Set(["add-plugin", "autopilot", "create-skill", "goal", "plugin", "reload"]);
const problems = [];

function anchors(path) {
  const seen = new Map();
  const found = new Set();
  let fence;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    const heading = !fence && line.match(/^#{1,6}\s+(.*?)\s*$/);
    if (!heading) continue;
    const plain = heading[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "");
    const slug = plain.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const repeat = seen.get(slug) ?? 0;
    seen.set(slug, repeat + 1);
    found.add(repeat ? `${slug}-${repeat}` : slug);
  }
  return found;
}

for (const file of docs) {
  const text = readFileSync(join(root, file), "utf8");
  const fail = (index, message) => problems.push(`${file}:${text.slice(0, index).split("\n").length} ${message}`);
  for (const match of text.matchAll(link)) {
    const href = match[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
    const [target, anchor] = href.split("#");
    const path = target ? posix.join(posix.dirname(file), target) : file;
    const diskPath = join(root, path);
    if (!existsSync(diskPath)) fail(match.index, `missing link target ${href}`);
    else if (anchor && path.endsWith(".md") && !anchors(diskPath).has(decodeURIComponent(anchor))) {
      fail(match.index, `missing heading ${href}`);
    }
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9./~:%-])\/([a-z][a-z0-9-]*)(?![A-Za-z0-9/-])/g)) {
    if (skills.has(match[1])) fail(match.index, `use @${match[1]} to attach the skill`);
  }
  const sessionLists = [...text.matchAll(/`opencode session list\b[^`]*`/g)].map((match) => [match.index, match[0]]);
  let fence;
  let offset = 0;
  for (const line of text.split("\n")) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    else if (fence && /\bopencode session list\b/.test(line)) sessionLists.push([offset, line]);
    offset += line.length + 1;
  }
  for (const [index, command] of sessionLists) {
    if (!command.includes("--max-count")) fail(index, "add --max-count; opencode session list returns only the newest 100 sessions");
  }
  if (file === adapter || !named.includes(file)) continue;
  for (const match of text.matchAll(/(?<=^|[\s`(|"'>])([@/])([a-z][a-z0-9-]*)(?![\w/<-])/gm)) {
    const [, sigil, name] = match;
    if (skills.has(name) || name === "skill-name") continue;
    else if (sigil === "/" && externalCommands.has(name)) continue;
    else fail(match.index, `unknown ${sigil}${name}`);
  }
}

function examplePrompts(text) {
  const prompts = [];
  for (const block of text.matchAll(/^ {0,3}(`{3,})([^\n]*)\n([\s\S]*?)^ {0,3}\1[ \t]*$/gm)) {
    if (!/^(sh|bash|zsh|shell)\b/.test(block[2].trim())) prompts.push([block.index, block[3]]);
    else for (const run of block[3].matchAll(/opencode run "([^"]*)"/g)) prompts.push([block.index, run[1]]);
  }
  for (const span of text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
    prompts.push([span.index, span[1].match(/^opencode run "([^"]*)"/)?.[1] ?? span[1]]);
  }
  return prompts;
}

for (const file of [...named, ...markdown("skills/poteto-help")]) {
  const text = readFileSync(join(root, file), "utf8");
  for (const [index, prompt] of examplePrompts(text)) {
    const leading = new Set(leadingMentions(prompt).map(({ id }) => id.toLowerCase()));
    for (const [, id] of prompt.matchAll(/(?<![\w@./-])@([a-z][a-z0-9-]*)(?![\w/-])/g)) {
      if (skills.has(id) && !leading.has(id)) {
        problems.push(`${file}:${text.slice(0, index).split("\n").length} @${id} must lead the example prompt; typed later in a prompt it attaches nothing`);
      }
    }
  }
}

const readme = readFileSync(join(root, "README.md"), "utf8");
for (const [file, name] of agentNames) {
  if (!readme.includes(`[\`${name}\`](./${file})`)) problems.push(`README.md does not link ${name} to ${file}`);
}
for (const problem of problems) console.error(problem);
if (problems.length) process.exitCode = 1;
else console.log("pstack docs: links, headings, skill mentions, and agent IDs passed.");
