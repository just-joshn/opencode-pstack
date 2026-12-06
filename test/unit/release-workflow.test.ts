import { test } from "node:test";
import { expect } from "expect";
import { Schema } from "effect";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { REPO_ROOT } from "../paths.ts";

const WORKFLOWS = path.join(REPO_ROOT, ".github", "workflows");

const Permissions = Schema.Record(Schema.String, Schema.String);
const Step = Schema.Struct({
  uses: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const Job = Schema.Struct({
  needs: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  ),
  permissions: Schema.optionalKey(Permissions),
  strategy: Schema.optionalKey(
    Schema.Struct({
      matrix: Schema.Struct({ os: Schema.Array(Schema.String) }),
    }),
  ),
  steps: Schema.Array(Step),
});
const Workflow = Schema.Struct({
  on: Schema.Union([
    Schema.Array(Schema.String),
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
  permissions: Schema.optionalKey(Permissions),
  jobs: Schema.Record(Schema.String, Job),
});
const Lock = Schema.Struct({
  workflows: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  dependencies: Schema.Record(Schema.String, Schema.Unknown),
});
const Manifest = Schema.Struct({
  scripts: Schema.Struct({ check: Schema.String }),
});

type StepValue = typeof Step.Type;
type JobValue = typeof Job.Type;

const load = async (file: string) =>
  Schema.decodeUnknownSync(Workflow)(
    parse(await readFile(path.join(WORKFLOWS, file), "utf8")),
  );
const files = async () =>
  (await readdir(WORKFLOWS)).filter((file) => file.endsWith(".yml")).toSorted();
/** The lock names an action by repository, so `github/codeql-action/init@v4` is `github/codeql-action@v4`. */
const lockKey = (uses: string) =>
  uses.replace(/^([^/@]+\/[^/@]+)(?:\/[^@]*)?@/, "$1@");
const needs = (job: JobValue) =>
  typeof job.needs === "string" ? [job.needs] : (job.needs ?? []);
const runs = (job: JobValue) => job.steps.map((step) => step.run ?? "");
const runsStep = (step: StepValue, text: string) =>
  step.run?.includes(text) === true;
const jobsOf = async (file: string) => {
  const { jobs } = await load(file);
  return jobs;
};

await test("every action is pinned in actions.lock and no checkout keeps credentials", async () => {
  const lock = Schema.decodeUnknownSync(Lock)(
    parse(await readFile(path.join(WORKFLOWS, "actions.lock"), "utf8")),
  );
  for (const file of await files()) {
    const steps = Object.values(await jobsOf(file))
      .flatMap((job) => job.steps)
      .flatMap((step) => (step.uses === undefined ? [] : [step]));
    const keys = steps.map((step) => lockKey(step.uses ?? ""));
    expect(lock.workflows[`.github/workflows/${file}`]?.toSorted()).toEqual(
      [...new Set(keys)].toSorted(),
    );
    for (const key of keys) expect(lock.dependencies).toHaveProperty([key]);
    for (const step of steps)
      if (step.uses?.startsWith("actions/checkout@") === true)
        expect(step.with?.["persist-credentials"]).toBe(false);
  }
});

await test("only the release job holds a write or identity permission", async () => {
  for (const file of await files()) {
    const workflow = await load(file);
    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const elevated = Object.entries(job.permissions ?? {}).filter(
        ([, level]) => level === "write",
      );
      if (file === "release.yml" && name === "release")
        expect(job.permissions).toEqual({
          contents: "write",
          "id-token": "write",
        });
      else if (file === "codeql.yml" && name === "analyze")
        expect(elevated).toEqual([["security-events", "write"]]);
      else expect(elevated).toEqual([]);
    }
  }
});

await test("the release publishes the one tarball that was packed and then verified on Linux and macOS", async () => {
  const { plan, pack, verify, release } = await jobsOf("release.yml");
  if (
    plan === undefined ||
    pack === undefined ||
    verify === undefined ||
    release === undefined
  )
    throw new Error("release.yml lacks a plan, pack, verify or release job");

  expect(needs(pack)).toEqual(["plan"]);
  expect(needs(verify).toSorted()).toEqual(["pack", "plan"]);
  expect(needs(release).toSorted()).toEqual(["pack", "plan", "verify"]);
  expect(verify.strategy?.matrix.os.toSorted()).toEqual([
    "macos-latest",
    "ubuntu-latest",
  ]);

  expect(pack.steps.filter((step) => runsStep(step, "npm pack"))).toHaveLength(
    1,
  );
  expect(runs(pack).join("\n")).toContain(
    "artifact=package-$GITHUB_RUN_ATTEMPT",
  );
  expect(
    pack.steps.find(
      (step) => step.uses?.startsWith("actions/upload-artifact@") === true,
    )?.with?.["name"],
  ).toBe("${{ steps.pack.outputs.artifact }}");
  expect(
    [verify, release].some((job) =>
      job.steps.some((step) => runsStep(step, "npm pack")),
    ),
  ).toBe(false);

  const publishes = release.steps.filter((step) =>
    runsStep(step, 'npm "${args[@]}"'),
  );
  expect(publishes).toHaveLength(1);
  expect(publishes[0]?.run).toContain(
    'args=(publish "$TARBALL" --ignore-scripts)',
  );

  for (const job of [verify, release]) {
    expect(
      job.steps.find(
        (step) => step.uses?.startsWith("actions/download-artifact@") === true,
      )?.with?.["name"],
    ).toBe("${{ needs.pack.outputs.artifact }}");
    expect(runs(job).join("\n")).toContain("-c -");
  }
  expect(runs(release).join("\n")).toContain(
    'sha256sum "$TARBALL" > SHA256SUMS.txt',
  );
  expect(
    verify.steps.find((step) => step.run === "npm run check")?.env,
  ).toEqual({
    PSTACK_TEST_TARBALL:
      "${{ runner.temp }}/package/${{ needs.pack.outputs.tarball }}",
  });
  for (const action of [plan, pack, verify, release].flatMap((job) =>
    job.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses])),
  ))
    expect(action).toMatch(/@[a-f0-9]{40}$/);
});

await test("the release job runs no source scripts", async () => {
  const { release } = await jobsOf("release.yml");
  if (release === undefined) throw new Error("release.yml lacks a release job");
  expect(runs(release).join("\n")).not.toMatch(/npm (ci|run|install|test)\b/);
  const checkout = release.steps.find(
    (step) => step.uses?.startsWith("actions/checkout@") === true,
  );
  expect(checkout?.with?.["sparse-checkout"]).toBe(".node-version");
});

await test("a scheduled run keeps checking dependency advisories", async () => {
  const workflow = await load("quality.yml");
  expect(workflow.on).toHaveProperty("schedule");
  expect(
    workflow.jobs["quality"]?.steps.some(
      (step) => step.run === "npm run check",
    ),
  ).toBe(true);
  const manifest = Schema.decodeUnknownSync(Manifest)(
    JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")),
  );
  expect(manifest.scripts.check).toContain("npm run audit");
});
