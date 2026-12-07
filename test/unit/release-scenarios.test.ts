/**
 * Runs the release workflow's own plan, draft, npm and publish steps against a mocked registry, forge and CLI.
 * The scripts are lifted out of release.yml, so the tests exercise what the workflow runs.
 */
import { test } from "node:test";
import { expect } from "expect";
import { Schema } from "effect";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { REPO_ROOT } from "../paths.ts";
import { capture } from "../process.ts";

const Workflow = Schema.Struct({
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      steps: Schema.Array(
        Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          run: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});

const workflow = Schema.decodeUnknownSync(Workflow)(
  parse(
    await readFile(
      path.join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    ),
  ),
);

const run = (job: string, prefix: string) => {
  const step = workflow.jobs[job]?.steps.find(
    (candidate) => candidate.name?.startsWith(prefix) === true,
  );
  if (step?.run === undefined) throw new Error(`no ${job} step ${prefix}`);
  return step.run;
};
/** The workflow's inline Node steps are `node --input-type=module -e '<script>'`. */
const nodeBody = (text: string) =>
  text.slice(text.indexOf("-e '") + 4, text.lastIndexOf("'"));

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const MOCK_FETCH = `
const routes = JSON.parse(process.env.MOCK_FETCH ?? "{}");
globalThis.fetch = async (url) => {
  const route = routes[String(url)];
  if (route === undefined) throw new Error("unmocked " + url);
  return { status: route.status, json: async () => route.body };
};
`;

interface Sandbox {
  readonly dir: string;
  readonly output: string;
  readonly calls: () => Promise<string[]>;
  readonly outputs: () => Promise<Record<string, string>>;
}

async function sandbox(): Promise<Sandbox> {
  const dir = await mkdtemp(path.join(tmpdir(), "pstack-release-"));
  const output = path.join(dir, "output");
  await writeFile(output, "");
  await writeFile(path.join(dir, "mock-fetch.mjs"), MOCK_FETCH);
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  const log = 'printf "%s\\n" "$(basename "$0") $*" >> "$CALLS"\n';
  const fakes: Record<string, string> = {
    gh: `${log}
if [ "$1" = api ]; then
  filter=""
  while [ $# -gt 0 ]; do [ "$1" = --jq ] && filter="$2"; shift; done
  jq -r "$filter" "$FAKE_RELEASES"
elif [ "$1" = release ] && [ "$2" = edit ] && [ "$4" = --target ] && [ "\${IGNORE_DRAFT_TARGET:-}" != "true" ]; then
  jq --arg target "$5" 'map(.target_commitish = $target)' "$FAKE_RELEASES" > "$FAKE_RELEASES.next"
  mv "$FAKE_RELEASES.next" "$FAKE_RELEASES"
fi
`,
    git: `${log}cat "$FAKE_LS_REMOTE"\n`,
    npm: log,
  };
  for (const [name, body] of Object.entries(fakes)) {
    const file = path.join(bin, name);
    await writeFile(file, `#!/bin/sh\n${body}`);
    await chmod(file, 0o755);
  }
  await writeFile(path.join(dir, "calls"), "");
  await writeFile(path.join(dir, "releases.json"), "[]");
  await writeFile(path.join(dir, "ls-remote"), "");
  return {
    dir,
    output,
    calls: async () =>
      (await readFile(path.join(dir, "calls"), "utf8"))
        .split("\n")
        .filter(Boolean),
    outputs: async () =>
      Object.fromEntries(
        (await readFile(output, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [key = "", ...value] = line.split("=");
            return [key, value.join("=")];
          }),
      ),
  };
}

async function inSandbox<T>(body: (box: Sandbox) => Promise<T>) {
  const box = await sandbox();
  try {
    return await body(box);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
}

const env = (box: Sandbox, extra: Record<string, string>) => ({
  PATH: `${path.join(box.dir, "bin")}${path.delimiter}${process.env["PATH"] ?? ""}`,
  GITHUB_OUTPUT: box.output,
  GITHUB_SHA: SHA,
  CALLS: path.join(box.dir, "calls"),
  FAKE_RELEASES: path.join(box.dir, "releases.json"),
  FAKE_LS_REMOTE: path.join(box.dir, "ls-remote"),
  RUNNER_TEMP: box.dir,
  ...extra,
});

const GH = "https://api.github.com/repos/o/r/releases/tags/";
const NPM = "https://registry.npmjs.org/%40justjoshn%2Fopencode-pstack";

async function git(cwd: string, ...args: string[]) {
  const result = await capture(["git", ...args], { cwd });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** A checkout whose manifest has `version`, optionally already tagged at an earlier commit. */
async function checkout(box: Sandbox, version: string, tagged?: "earlier") {
  const repo = path.join(box.dir, "repo");
  await mkdir(path.join(repo, "plugins", "pstack"), { recursive: true });
  await git(repo, "init", "-q");
  const commit = async (message: string) => {
    await git(repo, "add", "-A");
    await git(
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "-m",
      message,
    );
    return git(repo, "rev-parse", "HEAD");
  };
  await writeFile(
    path.join(repo, "plugins", "pstack", "package.json"),
    JSON.stringify({ version }),
  );
  const first = await commit("first");
  if (tagged === "earlier") await git(repo, "tag", `v${version}`, first);
  await writeFile(path.join(repo, "fix.txt"), "corrective");
  return { repo, head: await commit("corrective") };
}

async function plan(
  box: Sandbox,
  version: string,
  github: number,
  tagged?: "earlier",
) {
  const { repo, head } = await checkout(box, version, tagged);
  const result = await capture(
    [
      "node",
      "--input-type=module",
      "--import",
      path.join(box.dir, "mock-fetch.mjs"),
      "-e",
      nodeBody(run("plan", "Decide")),
    ],
    {
      cwd: repo,
      env: {
        ...env(box, {
          REPOSITORY: "o/r",
          GH_TOKEN: "t",
          MOCK_FETCH: JSON.stringify({
            [`${GH}v${version}`]: { status: github },
          }),
        }),
        GITHUB_SHA: head,
        PATH: process.env["PATH"] ?? "",
      },
    },
  );
  return { ...result, outputs: await box.outputs() };
}

await test("a corrective commit with an unchanged version releases when the earlier attempt never published", async () => {
  await inSandbox(async (box) => {
    const result = await plan(box, "0.5.1", 404);
    expect(result.code).toBe(0);
    expect(result.outputs).toMatchObject({
      release: "true",
      version: "0.5.1",
      tag: "v0.5.1",
      is_prerelease: "false",
    });
  });
});

await test("a version with a published GitHub release is not released again", async () => {
  await inSandbox(async (box) => {
    const result = await plan(box, "0.5.1", 200);
    expect(result.code).toBe(0);
    expect(result.outputs).toEqual({ release: "false" });
  });
});

await test("a tag on another commit without a published release fails before any verification", async () => {
  await inSandbox(async (box) => {
    const { repo } = await checkout(box, "0.5.1", "earlier");
    const result = await capture(
      [
        "node",
        "--input-type=module",
        "--import",
        path.join(box.dir, "mock-fetch.mjs"),
        "-e",
        nodeBody(run("plan", "Decide")),
      ],
      {
        cwd: repo,
        env: {
          ...env(box, {
            REPOSITORY: "o/r",
            GH_TOKEN: "t",
            MOCK_FETCH: JSON.stringify({ [`${GH}v0.5.1`]: { status: 404 } }),
          }),
          GITHUB_SHA: OTHER,
          PATH: process.env["PATH"] ?? "",
        },
      },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("v0.5.1 points at");
    expect(await box.outputs()).toEqual({});
  });
});

await test("a prerelease keeps its own dist-tag", async () => {
  await inSandbox(async (box) => {
    const result = await plan(box, "0.6.0-beta.1", 404);
    expect(result.outputs).toMatchObject({
      is_prerelease: "true",
      dist_tag: "beta",
    });
  });
});

async function tarball(box: Sandbox, contents: string) {
  const root = path.join(box.dir, "pkg", "package");
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@justjoshn/opencode-pstack" }),
  );
  await writeFile(path.join(root, "file.txt"), contents);
  const file = path.join(box.dir, "pstack.tgz");
  const packed = await capture([
    "tar",
    "-czf",
    file,
    "-C",
    path.join(box.dir, "pkg"),
    "package",
  ]);
  expect(packed.code).toBe(0);
  return {
    file,
    integrity: `sha512-${createHash("sha512")
      .update(await readFile(file))
      .digest("base64")}`,
  };
}

async function npmCheck(
  version: string,
  registry: { status: number; versions?: object },
  options: {
    prerelease?: boolean;
    distTag?: string;
    published?: (integrity: string) => unknown;
  } = {},
) {
  return inSandbox(async (box) => {
    const pack = await tarball(box, version);
    const versions = {
      ...registry.versions,
      ...(options.published === undefined
        ? {}
        : { [version]: options.published(pack.integrity) }),
    };
    const result = await capture(
      [
        "node",
        "--input-type=module",
        "--import",
        path.join(box.dir, "mock-fetch.mjs"),
        "-e",
        nodeBody(run("release", "Check npm")),
      ],
      {
        env: {
          ...env(box, {
            VERSION: version,
            IS_PRERELEASE: String(options.prerelease ?? false),
            DIST_TAG: options.distTag ?? "",
            TARBALL: pack.file,
            MOCK_FETCH: JSON.stringify({
              [NPM]: { status: registry.status, body: { versions } },
            }),
          }),
          PATH: process.env["PATH"] ?? "",
        },
      },
    );
    return { ...result, outputs: await box.outputs() };
  });
}

const stable = (...versions: string[]) =>
  Object.fromEntries(
    versions.map((version) => [version, { dist: { integrity: "sha512-x" } }]),
  );

await test("a first or newest stable release publishes as latest", async () => {
  expect(await npmCheck("0.1.0", { status: 404 })).toMatchObject({
    code: 0,
    outputs: { published: "false", publish_tag: "", github_latest: "true" },
  });
  expect(
    await npmCheck("0.5.1", {
      status: 200,
      versions: stable("0.4.0", "0.5.0", "0.6.0-beta.1"),
    }),
  ).toMatchObject({
    outputs: { published: "false", publish_tag: "", github_latest: "true" },
  });
});

await test("a stable backport below the latest uses its own npm tag and is not the GitHub latest", async () => {
  expect(
    await npmCheck("0.4.1", {
      status: 200,
      versions: stable("0.4.0", "0.5.0"),
    }),
  ).toMatchObject({
    code: 0,
    outputs: {
      published: "false",
      publish_tag: "release-0.4",
      github_latest: "false",
    },
  });
});

await test("a prerelease never takes latest on npm or GitHub", async () => {
  expect(
    await npmCheck(
      "0.6.0-beta.1",
      { status: 404 },
      { prerelease: true, distTag: "beta" },
    ),
  ).toMatchObject({
    outputs: {
      published: "false",
      publish_tag: "beta",
      github_latest: "false",
    },
  });
});

await test("a version already on npm with the same tarball is not published again, and a different tarball fails", async () => {
  expect(
    await npmCheck(
      "0.5.0",
      { status: 200 },
      { published: (integrity) => ({ dist: { integrity } }) },
    ),
  ).toMatchObject({
    code: 0,
    outputs: { published: "true", publish_tag: "", github_latest: "true" },
  });
  const changed = await npmCheck(
    "0.5.0",
    { status: 200 },
    { published: () => ({ dist: { integrity: "sha512-other" } }) },
  );
  expect(changed.code).toBe(1);
  expect(changed.stderr).toContain("is on npm with integrity sha512-other");
  expect(changed.outputs).toEqual({});
});

await test("a registry error stops the release instead of guessing", async () => {
  const result = await npmCheck("0.5.0", { status: 503 });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("HTTP 503");
});

async function npmPublish(publishTag: string) {
  return inSandbox(async (box) => {
    const result = await capture(
      ["bash", "-e", "-c", run("release", "Publish to npm")],
      { env: env(box, { TARBALL: "/t/p.tgz", PUBLISH_TAG: publishTag }) },
    );
    return { code: result.code, calls: await box.calls() };
  });
}

await test("npm publish names a tag only for a prerelease or a backport", async () => {
  expect(await npmPublish("")).toEqual({
    code: 0,
    calls: ["npm publish /t/p.tgz --ignore-scripts"],
  });
  expect(await npmPublish("release-0.4")).toEqual({
    code: 0,
    calls: ["npm publish /t/p.tgz --ignore-scripts --tag release-0.4"],
  });
});

async function githubPublish(latest: string) {
  return inSandbox(async (box) => {
    const result = await capture(
      ["bash", "-e", "-c", run("release", "Publish GitHub release")],
      { env: env(box, { TAG: "v0.4.1", GITHUB_LATEST: latest }) },
    );
    return { code: result.code, calls: await box.calls() };
  });
}

await test("publishing the GitHub release sets latest explicitly from the npm decision", async () => {
  expect((await githubPublish("false")).calls).toEqual([
    "gh release edit v0.4.1 --draft=false --latest=false",
  ]);
  expect((await githubPublish("true")).calls).toEqual([
    "gh release edit v0.4.1 --draft=false --latest=true",
  ]);
});

async function draft(
  releases: unknown[],
  options: {
    lsRemote?: string;
    changelog?: boolean;
    prerelease?: boolean;
    ignoreTarget?: boolean;
  } = {},
) {
  return inSandbox(async (box) => {
    await writeFile(
      path.join(box.dir, "releases.json"),
      JSON.stringify(releases),
    );
    await writeFile(path.join(box.dir, "ls-remote"), options.lsRemote ?? "");
    const result = await capture(
      ["bash", "-e", "-c", run("release", "Create or update draft")],
      {
        env: env(box, {
          GH_TOKEN: "t",
          REPOSITORY: "o/r",
          TAG: "v0.5.1",
          IS_PRERELEASE: String(options.prerelease ?? false),
          HAS_CHANGELOG: String(options.changelog ?? true),
          TARBALL: "/t/p.tgz",
          CHECKSUMS: "/t/SHA256SUMS.txt",
          IGNORE_DRAFT_TARGET: String(options.ignoreTarget ?? false),
        }),
      },
    );
    return {
      code: result.code,
      stderr: result.stderr,
      calls: await box.calls(),
    };
  });
}
const release = (draftState: boolean, target: string) => ({
  tag_name: "v0.5.1",
  draft: draftState,
  target_commitish: target,
});
const mutations = (calls: string[]) =>
  calls.filter((call) => call.startsWith("gh release"));

await test("a new version gets a draft pinned to the release commit", async () => {
  const result = await draft([], { changelog: false });
  expect(result.code).toBe(0);
  expect(mutations(result.calls)).toEqual([
    `gh release create v0.5.1 /t/p.tgz /t/SHA256SUMS.txt --draft --target ${SHA} --title v0.5.1 --generate-notes`,
  ]);
});

await test("an unpublished draft that targets an older commit is retargeted and given the corrected assets", async () => {
  const result = await draft([release(true, OTHER)]);
  expect(result.code).toBe(0);
  const calls = mutations(result.calls);
  expect(calls[0]).toMatch(
    new RegExp(
      `^gh release edit v0.5.1 --target ${SHA} --title v0.5.1 --prerelease=false --notes-file `,
    ),
  );
  expect(calls[1]).toBe(
    "gh release upload v0.5.1 /t/p.tgz /t/SHA256SUMS.txt --clobber",
  );
  expect(calls).toHaveLength(2);
  expect(
    result.calls.filter((call) => /delete|--force|push/.test(call)),
  ).toEqual([]);
});

await test("a draft whose tag already sits on the release commit is also refreshed", async () => {
  const result = await draft([release(true, SHA)], {
    lsRemote: `${SHA}\trefs/tags/v0.5.1\n`,
    changelog: false,
    prerelease: true,
  });
  expect(result.code).toBe(0);
  expect(mutations(result.calls)).toEqual([
    `gh release edit v0.5.1 --target ${SHA} --title v0.5.1 --prerelease=true`,
    "gh release upload v0.5.1 /t/p.tgz /t/SHA256SUMS.txt --clobber",
  ]);
});

await test("draft assets stay unchanged when GitHub does not confirm the retarget", async () => {
  const result = await draft([release(true, OTHER)], { ignoreTarget: true });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("did not confirm the corrected draft target");
  expect(
    mutations(result.calls).some((call) => call.includes("release upload")),
  ).toBe(false);
});

await test("a published release, a duplicate listing or a tag on another commit is never changed", async () => {
  for (const [releases, lsRemote] of [
    [[release(false, SHA)], ""],
    [[release(true, SHA), release(true, OTHER)], ""],
    [[release(true, OTHER)], `${OTHER}\trefs/tags/v0.5.1\n`],
    [[], `${OTHER}\trefs/tags/v0.5.1\n`],
  ] as const) {
    const result = await draft([...releases], { lsRemote });
    expect(result.code).toBe(1);
    expect(mutations(result.calls)).toEqual([]);
  }
});
