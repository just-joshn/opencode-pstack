import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resultText, run, type ToolPart } from "../integration/harness.ts";
import { capture } from "../process.ts";
import { E2E_REPO } from "./world.ts";

const IDENTITY = [
  "-c",
  "user.name=oc-pstack e2e",
  "-c",
  "user.email=e2e@example.invalid",
];

const isString = (value: unknown): value is string => typeof value === "string";

type JsonGuard<T> = (value: unknown) => value is T;

const unexpectedJson = (command: readonly string[], value: unknown) =>
  new Error(
    `gh ${command.join(" ")} returned unexpected JSON: ${JSON.stringify(value).slice(0, 200)}`,
  );

export const ghEnv = () => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  if (process.env["OC_PSTACK_E2E_GH_USE_KEYRING"] === "1") {
    delete env["GITHUB_TOKEN"];
    delete env["GH_TOKEN"];
  }
  return env;
};

export async function sh(command: [string, ...string[]], cwd: string) {
  const { stdout, stderr, code } = await capture(command, {
    cwd,
    env: ghEnv(),
  });
  if (code !== 0)
    throw new Error(
      `${command.join(" ")} failed (${String(code)}): ${stderr || stdout}`,
    );
  return stdout.trim();
}

const TRANSIENT =
  /Something went wrong while executing your query|HTTP 5\d\d|timed? ?out|connection reset|unexpected EOF|stream error/i;

export async function gh(...args: string[]) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sh(["gh", ...args], tmpdir());
    } catch (error) {
      if (attempt >= 4 || !TRANSIENT.test(String(error))) throw error;
      await delay(5_000 * attempt);
    }
  }
}

export async function ghJson<T>(
  ...args: string[] | [...string[], JsonGuard<T>]
): Promise<T> {
  const last = args.at(-1);
  const guard = typeof last === "function" ? last : undefined;
  const command: string[] = [];
  for (const arg of args) if (isString(arg)) command.push(arg);
  const value: unknown = JSON.parse(await gh(...command));
  const isObject = (input: unknown): input is T =>
    typeof input === "object" && input !== null;
  if (guard === undefined) {
    if (!isObject(value)) throw unexpectedJson(command, value);
    return value;
  }
  if (!guard(value)) throw unexpectedJson(command, value);
  return value;
}

export async function scratchClone() {
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), "oc-pstack-e2e-gh-")),
  );
  const clone = path.join(work, "repo");
  await sh(
    ["git", "clone", "-q", `https://github.com/${E2E_REPO}.git`, clone],
    work,
  );
  const git = (...args: string[]) => sh(["git", ...IDENTITY, ...args], clone);
  return {
    clone,
    git,
    pr: async (
      branch: string,
      base: string,
      files: Record<string, string>,
      title: string,
      body = "Prepared for an end-to-end run.",
    ) => {
      await git("checkout", "-q", base);
      await git("checkout", "-q", "-b", branch);
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(clone, file)), { recursive: true });
        await writeFile(path.join(clone, file), content);
      }
      await git("add", ".");
      await git("commit", "-q", "-m", title);
      await git("push", "-q", "-u", "origin", branch);
      const url = await gh(
        "pr",
        "create",
        "--repo",
        E2E_REPO,
        "--head",
        branch,
        "--base",
        base,
        "--title",
        title,
        "--body",
        body,
      );
      return Number(url.split("/").at(-1));
    },
    dispose: () => rm(work, { recursive: true, force: true }),
  };
}

export interface PrView {
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly body: string;
  readonly isDraft: boolean;
  readonly mergedAt: string | null;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly comments: readonly { readonly body: string }[];
  readonly reviews: readonly {
    readonly body: string;
    readonly state: string;
  }[];
  readonly commits: readonly { readonly messageHeadline: string }[];
  readonly statusCheckRollup: readonly {
    readonly conclusion?: string;
    readonly status?: string;
  }[];
}

const VIEW =
  "number,state,title,body,isDraft,mergedAt,baseRefName,headRefName,headRefOid,comments,reviews,commits,statusCheckRollup";

export const prView = (number: number) =>
  ghJson<PrView>(
    "pr",
    "view",
    String(number),
    "--repo",
    E2E_REPO,
    "--json",
    VIEW,
  );

export async function prsSince(since: string) {
  const list = await ghJson<{ number: number; createdAt: string }[]>(
    "pr",
    "list",
    "--repo",
    E2E_REPO,
    "--state",
    "all",
    "--limit",
    "100",
    "--json",
    "number,createdAt",
  );
  return Promise.all(
    list
      .filter((entry) => entry.createdAt >= since)
      .map((entry) => prView(entry.number)),
  );
}

export async function worldPrs(
  since: string,
  world: { readonly project: string; readonly env: Record<string, string> },
  calls: readonly ToolPart[],
) {
  const created = calls
    .filter((part) => {
      const command = part.state.input?.["command"];
      return (
        part.name === "shell" &&
        typeof command === "string" &&
        /\bpr\s+create\b|\/pulls\b/.test(command)
      );
    })
    .map(resultText)
    .join("\n");
  const prs = (await prsSince(since)).filter(
    (pr) => !pr.headRefName.startsWith("e2e-setup/"),
  );
  const owned = await Promise.all(
    prs.map(
      async (pr) =>
        new RegExp(`/pull/${String(pr.number)}(?!\\d)`).test(created) ||
        (await run(
          "git",
          [
            "merge-base",
            "--is-ancestor",
            pr.headRefOid,
            `refs/heads/${pr.headRefName}`,
          ],
          world.project,
          world.env,
        ).then(
          () => true,
          () => false,
        )),
    ),
  );
  return prs.flatMap((pr, index) => (owned[index] === true ? [pr] : []));
}

export const fixtureCommit = async () =>
  (
    await gh(
      "api",
      `repos/${E2E_REPO}/git/ref/tags/e2e-fixture`,
      "--jq",
      ".object.sha",
    )
  ).trim();

export const trunkCommit = async () =>
  (
    await gh(
      "api",
      `repos/${E2E_REPO}/git/ref/heads/main`,
      "--jq",
      ".object.sha",
    )
  ).trim();

export const hasVerdict = (pr: PrView) =>
  [...pr.comments, ...pr.reviews].some((entry) =>
    /\bPASS(\+NOTES)?\b|\bFAIL\b/.test(entry.body),
  );

export async function settledChecks(number: number, timeout = 600_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const view = await prView(number);
    if (
      view.statusCheckRollup.length > 0 &&
      view.statusCheckRollup.every((check) => check.status === "COMPLETED")
    )
      return view;
    await delay(5_000);
  }
  throw new Error(`checks on #${String(number)} did not settle`);
}
