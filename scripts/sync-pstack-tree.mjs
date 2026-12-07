import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const upstream = "https://github.com/cursor/plugins.git";
const pin = "dc596cc050ee187d0a3d67360e764e4c8238f543";
const subtree = "harness/pstack/claude-code";
const payload = ["skills", "docs/guide"];
const usage = "Usage: node scripts/sync-pstack-tree.mjs [--check | --make-patch] [--source <local cursor/plugins clone>] [--ref <upstream ref>]";

const env = { ...process.env };
for (const key of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n")) {
  delete env[key];
}
env.GIT_NO_REPLACE_OBJECTS = "1";

function git(cwd, args, input) {
  return execFileSync("git", ["-C", cwd, "-c", "core.autocrlf=false", "-c", `core.attributesFile=${devNull}`, ...args], {
    env, input, stdio: ["pipe", "pipe", "pipe"],
  });
}

function commitAt(cwd, ref) {
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).toString().trim();
}

function validate(entries) {
  const paths = new Set();
  for (const entry of entries.toString().split("\0").filter(Boolean)) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!/^100(644|755) blob /.test(entry) || !payload.some((dir) => path.startsWith(`${dir}/`))) {
      throw new Error(`Unexpected snapshot entry: ${entry}`);
    }
    paths.add(path);
  }
  for (const path of ["skills/poteto-mode/SKILL.md", "skills/poteto-mode/worker.md", "docs/guide/README.md", "docs/guide/01-setup.md"]) {
    if (!paths.has(path)) throw new Error(`Incomplete snapshot: missing ${path}`);
  }
}

let temp;
let keep = false;
try {
  const { values: { check, "make-patch": makePatch, source, ref = pin } } = parseArgs({
    options: {
      check: { type: "boolean" },
      "make-patch": { type: "boolean" },
      source: { type: "string" },
      ref: { type: "string" },
    },
  });
  if (check && makePatch) throw new Error("Choose --check or --make-patch, not both.");
  const repo = source === undefined ? upstream : realpathSync(source);
  const tempParent = realpathSync(tmpdir());
  for (const checkout of source === undefined ? [root] : [root, git(repo, ["rev-parse", "--show-toplevel"]).toString().trim()]) {
    const location = relative(realpathSync(checkout), tempParent);
    if (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`)) {
      throw new Error("Set TMPDIR outside both checkouts.");
    }
  }

  temp = mkdtempSync(join(tempParent, "pstack-snapshot-"));
  git(temp, ["init", "--quiet", "--template=", "--object-format=sha1"]);
  const revision = source === undefined ? ref : commitAt(repo, ref);
  if (source !== undefined && revision !== pin) git(repo, ["merge-base", "--is-ancestor", pin, revision]);
  const depth = source !== undefined || revision === pin ? ["--depth=1"] : [];
  git(temp, ["fetch", "--quiet", "--no-tags", ...depth, "--", repo, revision]);
  const commit = commitAt(temp, "FETCH_HEAD");
  if (source === undefined && commit !== pin) git(temp, ["merge-base", "--is-ancestor", pin, commit]);
  const base = `${commit}:${subtree}`;
  const license = git(temp, ["ls-tree", base, "--", "LICENSE"]);
  if (!license.length || !license.equals(git(root, ["ls-tree", "HEAD", "--", "LICENSE"]))) {
    throw new Error("Upstream LICENSE differs from the local LICENSE. Review it before refreshing.");
  }

  const entries = git(temp, ["ls-tree", "-rz", base, "--", ...payload]);
  validate(entries);
  git(temp, ["update-index", "-z", "--index-info"], entries);
  if (!makePatch) {
    git(temp, ["apply", "--cached", "--whitespace=nowarn", join(root, "scripts/pstack-overlay.patch")]);
  }

  const tree = git(temp, ["write-tree"]).toString().trim();
  validate(git(temp, ["ls-tree", "-rz", tree]));
  if (check || makePatch) {
    git(temp, ["fetch", "--quiet", "--no-tags", "--depth=1", "--", root, "HEAD"]);
    const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
    if (makePatch) {
      validate(git(temp, ["ls-tree", "-rz", "FETCH_HEAD", "--", ...payload]));
      process.stdout.write(git(temp, [...diff, "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/",
        "--diff-algorithm=myers", "--unified=3", tree, "FETCH_HEAD", "--", ...payload]));
    } else {
      const changes = git(temp, [...diff, "--name-status", "FETCH_HEAD", tree, "--", ...payload]).toString().trim();
      if (changes) throw new Error(`Snapshot differs from HEAD:\n${changes}`);
      console.log(`Snapshot matches HEAD (${commit}).`);
    }
  } else {
    git(temp, ["checkout-index", "--all"]);
    rmSync(join(temp, ".git"), { recursive: true });
    keep = true;
    console.log(temp);
  }
} catch (error) {
  console.error(error.message);
  if (!temp) console.error(usage);
  process.exitCode = 1;
} finally {
  if (temp && !keep) rmSync(temp, { recursive: true, force: true });
}
