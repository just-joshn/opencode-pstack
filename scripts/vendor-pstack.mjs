import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const patch = join(root, "scripts/pstack-vendor.patch");
const upstreamURL = "https://github.com/cursor/plugins";
const revision = "dc596cc050ee187d0a3d67360e764e4c8238f543";
const directories = [
  ["pstack/skills", "skills"],
  ["pstack/agents", "agents"],
  ["pstack/docs/guide", "docs/guide"],
  ...["control-cli", "control-ui", "deslop"].map((name) => [`cursor-team-kit/skills/${name}`, `skills/${name}`]),
];
const files = [
  ["pstack/LICENSE", "LICENSE"],
  ["cursor-team-kit/LICENSE", "LICENSES/cursor-team-kit/LICENSE"],
];
const scope = ["skills", "agents", "docs/guide", "docs/harness", "LICENSE", "LICENSES"];

const [upstream, mode = "--check", destination, ...extra] = process.argv.slice(2);
if (upstream === "--revision" && process.argv.length === 3) {
  console.log(revision);
  process.exit(0);
}
if (!upstream || !["--check", "--refresh", "--export"].includes(mode) ||
    (mode === "--export" ? !destination : destination !== undefined) || extra.length) {
  console.error("Usage: node scripts/vendor-pstack.mjs <cursor/plugins checkout> [--check | --refresh | --export <new-directory>]\n       node scripts/vendor-pstack.mjs --revision");
  process.exit(1);
}

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
Object.assign(env, {
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
  GIT_ATTR_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
});
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], {
  env,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});

const scratch = mkdtempSync(join(tmpdir(), "pstack-vendor-"));
const temporaryGit = (...args) => git(scratch, ...args);
try {
  git(upstream, "cat-file", "-e", `${revision}^{commit}`);
  const objects = git(upstream, "rev-parse", "--path-format=absolute", "--git-path", "objects").trimEnd();
  temporaryGit("init", "--quiet", "--template=", "--object-format=sha1");
  writeFileSync(join(scratch, ".git/objects/info/alternates"), `${objects}\n`);

  for (const [source, target] of directories) {
    temporaryGit("read-tree", `--prefix=${target}/`, `${revision}:${source}`);
  }
  for (const [source, target] of files) {
    const entry = temporaryGit("ls-tree", "--format=%(objectmode),%(objectname)", revision, source).trim();
    temporaryGit("update-index", "--add", "--cacheinfo", `${entry},${target}`);
  }

  const base = temporaryGit("write-tree").trim();
  if (mode !== "--refresh") temporaryGit("apply", "--cached", "--whitespace=nowarn", patch);
  const generated = temporaryGit("write-tree").trim();

  if (mode === "--export") {
    const output = resolve(destination);
    mkdirSync(output);
    temporaryGit("checkout-index", "--all", `--prefix=${output}/`);
    console.log(`Exported pstack vendor files to ${output}.`);
  } else {
    temporaryGit(`--work-tree=${root}`, "-c", "core.autocrlf=false", "-c", "core.filemode=true", "add", "-A", "--", ...scope);
    const local = temporaryGit("write-tree").trim();
    if (mode === "--refresh") {
      const output = join(scratch, "pstack-vendor.patch");
      temporaryGit("-c", "diff.suppressBlankEmpty=true", "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
        "--src-prefix=a/", "--dst-prefix=b/", `--output=${output}`, base, local);
      copyFileSync(output, patch);
      console.log("Updated scripts/pstack-vendor.patch from the working tree.");
    } else if (generated === local) {
      console.log(`pstack vendor files match ${upstreamURL}@${revision} plus scripts/pstack-vendor.patch.`);
    } else {
      console.error("pstack vendor files differ from the pinned source plus scripts/pstack-vendor.patch:");
      console.error(temporaryGit("diff", "--name-status", "--no-renames", generated, local).trimEnd());
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
