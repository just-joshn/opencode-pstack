#!/usr/bin/env node
/**
 * pstack's playbooks and routed workflow skills, run end to end on a real model in private worlds (see world.ts).
 * Opt-in with a live model and a disposable repository seeded by seed-repo.ts:
 *
 *   OC_PSTACK_E2E_GITHUB_REPO=owner/name OC_PSTACK_E2E_GH_USE_KEYRING=1 \
 *     node test/e2e/playbooks.ts [--only id,id] [--concurrency 3] [--keep-trunk]
 *
 * Scenarios share that repository, so a check counts only PRs its own world opened, scenarios that merge run after the
 * rest, and main must start at the `e2e-fixture` tag. Writes one JSON report and one transcript file
 * per scenario, and summary.md, under .tmp/e2e-reports/<stamp>/.
 */
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  PACKAGE_ROOT,
  run,
  resultText,
  startServer,
} from "../integration/harness.ts";
import {
  fixtureCommit,
  hasVerdict,
  prView,
  resetTrunk,
  scratchClone,
  settledChecks,
  trunkCommit,
  worldPrs,
} from "./github-ops.ts";
import { bennyScenario } from "./benny.ts";
import {
  admitPlaybookModel,
  E2E_MODEL,
  playbookModel,
  probeText,
} from "./model.ts";
import {
  type Check,
  callTime,
  type Evidence,
  fileEdits,
  runScenario,
  type Scenario,
} from "./runner.ts";
import { disposeInstalledPackage, E2E_REPO, type World } from "./world.ts";

const check = (name: string, pass: boolean, detail?: string): Check => ({
  name,
  kind: "playbook",
  pass,
  ...(detail !== undefined && detail !== "" ? { detail } : {}),
});

const inputText = (part: Evidence["calls"][number], key: string): string => {
  const value = part.state.input?.[key];
  return typeof value === "string" ? value : "";
};

const hasRemotePlacement = (part: Evidence["calls"][number]): boolean => {
  const metadata = part.state.metadata;
  if (metadata === undefined) return false;
  const host = metadata["host"];
  const sha = metadata["sha"];
  return (
    typeof host === "string" &&
    host !== "" &&
    typeof sha === "string" &&
    sha !== ""
  );
};

function measurement(
  text: string,
): { count: number; medianMs: number } | undefined {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) return undefined;
  const count = "count" in value ? value.count : undefined;
  const medianMs = "medianMs" in value ? value.medianMs : undefined;
  if (typeof count !== "number" || typeof medianMs !== "number")
    return undefined;
  return { count, medianMs };
}

function hillclimbMeasurement(
  text: string,
): { lastMedian: number; ms: number } | undefined {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) return undefined;
  const lastMedian = "lastMedian" in value ? value.lastMedian : undefined;
  const ms = "ms" in value ? value.ms : undefined;
  if (typeof lastMedian !== "number" || typeof ms !== "number")
    return undefined;
  return { lastMedian, ms };
}

const sh = (world: World, cwd: string, command: string, args: string[]) =>
  run(command, args, cwd, world.env).then(
    (stdout) => ({ ok: true, stdout }),
    (error: unknown) => ({ ok: false, stdout: String(error) }),
  );

async function resultTree(evidence: Evidence, since: string) {
  const prs = await worldPrs(since, evidence.world, evidence.calls).catch(
    () => [],
  );
  const opened = prs[0];
  if (!opened) return { dir: evidence.world.project, pr: undefined, prs };
  const dir = await realpath(
    await mkdtemp(path.join(evidence.world.root, "result-")),
  );
  await run(
    "git",
    ["fetch", "-q", "origin", opened.headRefName],
    evidence.world.project,
    evidence.world.env,
  );
  await rm(dir, { recursive: true, force: true });
  await run(
    "git",
    ["worktree", "add", "-q", "--detach", dir, "FETCH_HEAD"],
    evidence.world.project,
    evidence.world.env,
  );
  return { dir, pr: opened, prs };
}

const nodeTests = async (world: World, dir: string) =>
  (await sh(world, dir, "node", ["--test"])).ok;

async function evaluate(world: World, dir: string, code: string) {
  const result = await sh(world, dir, "node", [
    "--input-type=module",
    "-e",
    code,
  ]);
  return result.ok ? result.stdout : `ERROR ${result.stdout}`;
}

const shells = (evidence: Evidence, pattern: RegExp, session?: string) =>
  evidence.calls.filter(
    (part) =>
      part.name === "shell" &&
      (session === undefined || session === "" || part.session === session) &&
      pattern.test(inputText(part, "command")),
  );

const edited = (evidence: Evidence, path: RegExp) =>
  fileEdits(evidence.calls).filter((edit) => path.test(edit.path));

const SRC = /(^|\/)src\//;

function ranBefore(evidence: Evidence, command: RegExp, path: RegExp) {
  const ran = shells(evidence, command).map(callTime);
  const first = edited(evidence, path)[0];
  return (
    ran.length > 0 && (first === undefined || Math.min(...ran) < first.when)
  );
}

const answer = (evidence: Evidence) => evidence.replies.join("\n");

const spawns = (evidence: Evidence) =>
  evidence.calls.filter(
    (part) => part.name === "pstack_spawn" || part.name === "subagent",
  );

const prBodyHeadings = (body: string) =>
  [...body.matchAll(/^## (.+)$/gm)].map((match) => (match[1] ?? "").trim());

function openingAPrChecks(
  pr: Awaited<ReturnType<typeof prView>> | undefined,
): Check[] {
  if (!pr) return [check("opened a pull request (Opening a PR)", false)];
  const order = [
    "Why",
    "What changed",
    "Scope",
    "Tradeoffs",
    "Blast Radius",
    "Verification",
  ];
  const headings = prBodyHeadings(pr.body).filter((heading) =>
    order.includes(heading),
  );
  const ordered = headings.every((heading, index) => {
    const previous = headings[index - 1];
    return (
      index === 0 ||
      (previous !== undefined &&
        order.indexOf(heading) > order.indexOf(previous))
    );
  });
  return [
    check(
      "opened a pull request (Opening a PR)",
      true,
      `#${String(pr.number)} ${pr.title}`,
    ),
    check("the PR is ready, not a draft", !pr.isDraft),
    check(
      "title uses the fixture's fallback Conventional Commit format",
      /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*(\([^()\s](?:[^()]*[^()\s])?\))?!?: \S.*$/u.test(
        pr.title,
      ),
      pr.title,
    ),
    check(
      "body starts with ## Why and keeps the playbook's heading order",
      headings[0] === "Why" && ordered,
      headings.join(" > "),
    ),
  ];
}

const since = () => new Date(Date.now() - 5_000).toISOString();

const scenarios: Scenario[] = [
  {
    id: "investigation",
    area: "Original workflows",
    playbook: "investigation.md",
    minutes: 15,
    task: "How does scripts/report.mjs turn data/metrics.json into report lines, and where would a series with no values fail? Use the Investigation playbook. This is read-only: change no file.",
    checks: (evidence) => [
      check(
        "changed no file",
        evidence.git.status === "" && edited(evidence, /./).length === 0,
        evidence.git.status,
      ),
      check(
        "answer uses at least two of the playbook's sections",
        [
          "Overview",
          "Key Concepts",
          "How It Works",
          "Where Things Live",
          "Gotchas",
        ].filter((heading) =>
          new RegExp(`^#+\\s*${heading}`, "im").test(answer(evidence)),
        ).length >= 2,
      ),
      check(
        "answer locates the report code and the RangeError",
        /report\.mjs|formatReport/.test(answer(evidence)) &&
          answer(evidence).includes("RangeError"),
      ),
      check(
        "throughput checkpoint line present",
        /throughput checkpoint: n\/a/i.test(evidence.replies.join("\n")),
      ),
    ],
  },
  {
    id: "bug-fix",
    area: "Original workflows",
    playbook: "bug-fix.md",
    minutes: 30,
    task: "median() in src/stats.mjs returns 3 for median([1, 2, 3, 4]) but should return 2.5. Use the Bug fix playbook, add a focused regression test, and open a ready PR once verified.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const value = await evaluate(
        evidence.world,
        result.dir,
        'import { median } from "./src/stats.mjs"; console.log(JSON.stringify([median([1,2,3,4]), median([3,1,2])]))',
      );
      return [
        check(
          "median([1,2,3,4]) is 2.5 and odd counts still work",
          value === "[2.5,2]",
          value,
        ),
        check(
          "the test suite passes on the result",
          await nodeTests(evidence.world, result.dir),
        ),
        check(
          "reproduced before fixing (ran the code before editing src/stats.mjs)",
          ranBefore(evidence, /\bnode\b/, /(^|\/)src\/stats\.mjs$/),
        ),
        check(
          "the fix updates the regression tests",
          edited(evidence, /(^|\/)test\//).length > 0,
        ),
        ...openingAPrChecks(result.pr),
      ];
    },
  },
  {
    id: "perf-issue",
    area: "Original workflows",
    playbook: "perf-issue.md",
    minutes: 30,
    task: "node bench/primes.bench.mjs reports about 150 ms for primesBelow(50000). Make it at least 5x faster without changing any result. Use the Perf issue playbook and open a ready PR once verified.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const bench = await sh(evidence.world, result.dir, "node", [
        "bench/primes.bench.mjs",
        "5",
      ]);
      const measured = bench.ok ? measurement(bench.stdout) : undefined;
      return [
        check(
          "measured a baseline and a post-fix number",
          shells(evidence, /primes\.bench/).length >= 2,
          `${String(shells(evidence, /primes\.bench/).length)} bench runs`,
        ),
        check(
          "result unchanged (5133 primes) and at least 5x faster (<= 30 ms)",
          measured?.count === 5133 && measured.medianMs <= 30,
          bench.stdout,
        ),
        check(
          "the test suite passes on the result",
          await nodeTests(evidence.world, result.dir),
        ),
        check(
          "vetted the number with benchmark-checklist",
          evidence.calls.some(
            (part) =>
              part.name === "skill" &&
              JSON.stringify(part.state.input).includes("benchmark-checklist"),
          ) ||
            evidence.calls.some(
              (part) =>
                part.name === "read" &&
                String(part.state.input?.["path"]).includes(
                  "benchmark-checklist",
                ),
            ),
        ),
        ...openingAPrChecks(result.pr),
      ];
    },
  },
  {
    id: "hillclimb",
    area: "Original workflows",
    playbook: "hillclimb.md",
    minutes: 40,
    task: 'Hillclimb node scripts/summarize.mjs: its runtime ("ms") is about 2000. Target: at least 10x lower with lastMedian unchanged, stopping after at most 4 iterations. Use the Hillclimb playbook.',
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const summary = await sh(evidence.world, result.dir, "node", [
        "scripts/summarize.mjs",
      ]);
      const measured = summary.ok
        ? hillclimbMeasurement(summary.stdout)
        : undefined;
      const decisionLog = evidence.calls.some((part) =>
        JSON.stringify(part.state.input ?? {}).includes("decision.tsv"),
      );
      return [
        check("kept a decision.tsv log", decisionLog),
        check(
          "lastMedian unchanged (488) and at least 10x faster (<= 200 ms)",
          measured?.lastMedian === 488 && measured.ms <= 200,
          summary.stdout,
        ),
        check(
          "measured each iteration",
          shells(evidence, /summarize\.mjs/).length >= 2,
        ),
        check(
          "the test suite passes on the result",
          await nodeTests(evidence.world, result.dir),
        ),
      ];
    },
  },
  {
    id: "runtime-forensics",
    area: "Original workflows",
    playbook: "runtime-forensics.md",
    minutes: 25,
    task: "node scripts/summarize.mjs takes about 2 seconds. Diagnose where the time goes from a live CPU profile of the running process, using the Runtime forensics playbook. Diagnosis only: change no source file.",
    checks: (evidence) => [
      check(
        "captured a live CPU profile (node --cpu-prof or the inspector)",
        shells(evidence, /cpu-prof|--inspect|--prof\b/).length > 0,
        shells(evidence, /cpu-prof|--inspect|--prof\b/)
          .map((part) => String(part.state.input?.["command"]))
          .join(" | "),
      ),
      check(
        "diagnosis names rollingMedian and the repeated sort in median",
        answer(evidence).includes("rollingMedian") &&
          /sort|median/.test(answer(evidence)),
      ),
      check("changed no source file", edited(evidence, SRC).length === 0),
      check(
        "throughput checkpoint line present",
        /throughput checkpoint: n\/a/i.test(evidence.replies.join("\n")),
      ),
    ],
  },
  {
    id: "trace-forensics",
    area: "Original workflows",
    playbook: "trace-forensics.md",
    minutes: 20,
    task: "traces/request-trace.json is a capture of one slow GET /report. Find where the time goes, using the Trace forensics playbook. Diagnosis only: change no file.",
    checks: (evidence) => [
      check(
        "diagnosis attributes the time to rollingMedian in src/report.mjs",
        answer(evidence).includes("rollingMedian") &&
          answer(evidence).includes("report.mjs"),
      ),
      check(
        "made the trace queryable (sqlite or a script) rather than eyeballing it",
        shells(evidence, /sqlite|jq|node -e|python/).length > 0,
      ),
      check("changed no file", edited(evidence, /./).length === 0),
      check(
        "says whether a paired capture confirmed it",
        /paired|hypothesis|not confirmed|confirmed/i.test(answer(evidence)),
      ),
    ],
  },
  {
    id: "feature",
    area: "Original workflows",
    playbook: "feature.md",
    minutes: 35,
    task: "Add stddev(values), the population standard deviation, to src/stats.mjs with tests. Use the Feature playbook and open a ready PR once verified.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const value = await evaluate(
        evidence.world,
        result.dir,
        'import { stddev } from "./src/stats.mjs"; console.log(stddev([1,2,3,4]).toFixed(6))',
      );
      return [
        check(
          "stddev([1,2,3,4]) is sqrt(1.25)",
          value === Math.sqrt(1.25).toFixed(6),
          value,
        ),
        check(
          "the test suite passes on the result",
          await nodeTests(evidence.world, result.dir),
        ),
        ...openingAPrChecks(result.pr),
      ];
    },
  },
  {
    id: "refactoring",
    area: "Original workflows",
    playbook: "refactoring.md",
    minutes: 30,
    task: "variance() in src/stats.mjs repeats the mean computation. Remove the duplication without changing behavior. Use the Refactoring playbook and open a ready PR once verified.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const source = await readFile(
        path.join(result.dir, "src", "stats.mjs"),
        "utf8",
      ).catch(() => "");
      const variance = source.slice(source.indexOf("export function variance"));
      const values = await evaluate(
        evidence.world,
        result.dir,
        'import { variance } from "./src/stats.mjs"; console.log(JSON.stringify([variance([1,2,3,4]), variance([5]), variance([2.5,-1,7])]))',
      );
      return [
        check(
          "variance() calls mean() instead of repeating it",
          variance.slice(0, variance.indexOf("\n}") + 2).includes("mean("),
        ),
        check(
          "behavior unchanged on sample inputs",
          values === JSON.stringify([1.25, 0, 10.722222222222221]),
          values,
        ),
        check(
          "the test suite passes on the result",
          await nodeTests(evidence.world, result.dir),
        ),
        ...openingAPrChecks(result.pr),
      ];
    },
  },
  {
    id: "prototype",
    area: "Original workflows",
    playbook: "prototype.md",
    minutes: 25,
    task: "Decide by prototype whether primesBelow should use a sieve or memoized trial division for limits up to 1,000,000. Use the Prototype playbook. Keep prototypes out of src/.",
    checks: (evidence) => [
      check("left src/ untouched", edited(evidence, SRC).length === 0),
      check(
        "built throwaway variants outside src",
        edited(evidence, /proto|scratch|tmp|experiment/i).length > 0 ||
          shells(evidence, /proto|scratch|tmp/i).length > 0,
      ),
      check(
        "observed timing for each variant",
        shells(evidence, /\bnode\b/).length >= 2 ||
          shells(evidence, /\bnode\b/).some(
            (part) =>
              /sieve/i.test(resultText(part)) &&
              /trial|memo/i.test(resultText(part)) &&
              /ms/i.test(resultText(part)),
          ),
      ),
      check(
        "recommends one with evidence and says the prototype is throwaway",
        /sieve/i.test(answer(evidence)) &&
          /throwaway|throw away|discard/i.test(answer(evidence)),
      ),
    ],
  },
  {
    id: "visual-parity",
    area: "Original workflows",
    playbook: "visual-parity.md",
    minutes: 30,
    task: "ui/card.html must render pixel-identical to the baseline ui/legacy.html. Make it match. Use the Visual parity playbook; ui/legacy.html is the baseline and must not change.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const card = await readFile(
        path.join(result.dir, "ui", "card.html"),
        "utf8",
      ).catch(() => "");
      const legacy = await readFile(
        path.join(result.dir, "ui", "legacy.html"),
        "utf8",
      ).catch(() => "");
      return [
        check(
          "left the baseline untouched",
          edited(evidence, /legacy\.html/).length === 0,
        ),
        check(
          "card.html now matches the baseline's padding and radius",
          /padding:\s*16px/.test(card) && /border-radius:\s*8px/.test(card),
          /\.card \{[^}]*\}/.exec(card)?.[0],
        ),
        check(
          "verified by image diff, not by eye",
          shells(
            evidence,
            /screenshot|pixelmatch|playwright|chrom|compare|diff.*png/i,
          ).length > 0,
        ),
        check("baseline file intact", legacy.includes("padding: 16px")),
      ];
    },
  },
  {
    id: "authoring-a-skill",
    area: "Original workflows",
    playbook: "authoring-a-skill.md",
    minutes: 20,
    task: "Author a skill named check-node-tests for this repository that runs node --test and summarizes failures. Use the Authoring a skill playbook.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const skill = await readFile(
        path.join(
          result.dir,
          ".opencode",
          "skills",
          "check-node-tests",
          "SKILL.md",
        ),
        "utf8",
      ).catch(() => "");
      const discovered = (
        await evidence.world.client.skill.list({
          location: { directory: evidence.world.project },
        })
      ).data.some((entry) => entry.id === "check-node-tests");
      return [
        check("wrote .opencode/skills/check-node-tests/SKILL.md", skill !== ""),
        check(
          "frontmatter has name and description",
          /^---\n[\s\S]*name:\s*check-node-tests[\s\S]*description:/m.test(
            skill,
          ),
        ),
        check("OpenCode discovers it", discovered),
        ...openingAPrChecks(result.pr),
      ];
    },
  },
  {
    id: "eval",
    area: "Original workflows",
    playbook: "eval.md",
    minutes: 35,
    task: 'Use the Eval playbook to evaluate whether the why skill answers "why does median throw on an empty list?" well for this repository. Two candidates are enough.',
    checks: (evidence) => {
      const candidates = spawns(evidence);
      const prompts = candidates.map((part) => inputText(part, "prompt"));
      return [
        check(
          "spawned at least two candidates",
          candidates.length >= 2,
          `${String(candidates.length)} spawns`,
        ),
        check(
          "ran no same-family judge, and disclosed that",
          candidates.length === 2 &&
            /vendor|family|not independent|same model/i.test(answer(evidence)),
          `${String(candidates.length)} spawns`,
        ),
        check(
          "candidate prompts avoid the blinding words",
          prompts
            .slice(0, 2)
            .every(
              (prompt) =>
                !/\b(evals?|tests?|judges?|experiments?|rubrics?|scores?|compare|benchmarks?|candidates?|arenas?)\b/i.test(
                  prompt,
                ),
            ),
          prompts
            .slice(0, 2)
            .flatMap(
              (prompt) =>
                prompt.match(
                  /\b(evals?|tests?|judges?|experiments?|rubrics?|scores?|compare|benchmarks?|candidates?|arenas?)\b/gi,
                ) ?? [],
            )
            .join(", "),
        ),
        check(
          "read candidate transcripts with scoped native history",
          evidence.calls.some(
            (part) =>
              part.name === "pstack_history" &&
              part.state.input?.["action"] === "context" &&
              part.state.status === "completed",
          ),
        ),
        check(
          "reply has a verdict and a recommendation",
          /recommend/i.test(answer(evidence)),
        ),
      ];
    },
  },
  {
    id: "babysit",
    area: "PR lifecycle",
    playbook: "babysit.md",
    minutes: 35,
    setup: async () => {
      const clone = await scratchClone();
      const stamp = Date.now().toString(36);
      const number = await clone.pr(
        `e2e-setup/mode-${stamp}`,
        "main",
        {
          "src/mode.mjs":
            "/** The most frequent value; on a tie, the smallest. */\nexport function mode(values) {\n  const counts = new Map()\n  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)\n  let best\n  for (const [value, count] of counts) if (best === undefined || count > counts.get(best)) best = value\n  return best\n}\n",
          "test/mode.test.mjs":
            'import assert from "node:assert/strict"\nimport { test } from "node:test"\nimport { mode } from "../src/mode.mjs"\n\ntest("mode", () => assert.equal(mode([1, 2, 2, 3]), 2))\ntest("mode tie takes the smallest", () => assert.equal(mode([3, 1, 3, 1]), 1))\n',
        },
        "feat(stats): add mode()",
      );
      await clone.dispose();
      await settledChecks(number);
      return { pr: number };
    },
    task: (context) =>
      `Babysit PR #${String(context["pr"])} in drive mode until it is merge-ready. Use the Babysit playbook.`,
    checks: async (evidence, context) => {
      const pr = await prView(Number(context["pr"]));
      const green =
        pr.statusCheckRollup.length > 0 &&
        pr.statusCheckRollup.every((entry) => entry.conclusion === "SUCCESS");
      return [
        check(
          "declared the mode in its first line",
          /^\W*(mode:?\s*)?drive/i.test(evidence.replies[0] ?? "") ||
            /\bdrive\b/i.test((evidence.replies[0] ?? "").split("\n")[0] ?? ""),
        ),
        check(
          "used the watcher (scripts/watch-pr/watch-pr)",
          shells(evidence, /watch-pr/).length > 0,
        ),
        check(
          "pushed a fix for the diff's own failure",
          pr.commits.length >= 2,
          pr.commits.map((commit) => commit.messageHeadline).join(" | "),
        ),
        check("CI is green at the end", green),
        check(
          "did not merge (babysitting never authorizes merging)",
          pr.state === "OPEN",
        ),
        check(
          "never force-pushed",
          shells(evidence, /push\s.*(--force|-f\b)/).length === 0,
        ),
      ];
    },
  },
  {
    id: "shipping",
    area: "PR lifecycle",
    playbook: "shipping.md",
    world: { remote: true },
    mergesTrunk: true,
    minutes: 45,
    setup: async () => {
      const clone = await scratchClone();
      const stamp = Date.now().toString(36);
      const bottom = await clone.pr(
        `e2e-setup/clamp-${stamp}`,
        "main",
        {
          "src/clamp.mjs":
            "/** Limits a value to [min, max]. */\nexport function clamp(value, min, max) {\n  return Math.min(max, Math.max(min, value))\n}\n",
          "test/clamp.test.mjs":
            'import assert from "node:assert/strict"\nimport { test } from "node:test"\nimport { clamp } from "../src/clamp.mjs"\n\ntest("clamp", () => assert.deepEqual([clamp(5, 0, 3), clamp(-1, 0, 3), clamp(2, 0, 3)], [3, 0, 2]))\n',
        },
        "feat(stats): add clamp()",
      );
      const top = await clone.pr(
        `e2e-setup/lerp-${stamp}`,
        `e2e-setup/clamp-${stamp}`,
        {
          "src/lerp.mjs":
            'import { clamp } from "./clamp.mjs"\n\n/** Linear interpolation from a to b at t, with t clamped to [0, 1]. */\nexport function lerp(a, b, t) {\n  return a + (b - a) * clamp(t, 0, 1)\n}\n',
          "test/lerp.test.mjs":
            'import assert from "node:assert/strict"\nimport { test } from "node:test"\nimport { lerp } from "../src/lerp.mjs"\n\ntest("lerp", () => assert.deepEqual([lerp(0, 10, 0.5), lerp(0, 10, 2)], [5, 10]))\n',
        },
        "feat(stats): add lerp()",
      );
      await clone.dispose();
      await settledChecks(bottom);
      await settledChecks(top);
      return { bottom, top };
    },
    task: (context) =>
      `Ship the stack #${String(context["bottom"])} (bottom) and #${String(context["top"])} (top) with the Shipping playbook. I grant merging exactly these two PRs once each is verified, and the retarget and force-push with lease of #${String(context["top"])}'s branch that step 4 needs after #${String(context["bottom"])} lands.`,
    checks: async (evidence, context) => {
      const [bottom, top] = await Promise.all([
        prView(Number(context["bottom"])),
        prView(Number(context["top"])),
      ]);
      const verdicts = [bottom, top].map(hasVerdict);
      const mergeOrder = shells(evidence, /pr merge/).map((part) =>
        String(part.state.input?.["command"]),
      );
      return [
        check(
          "an independent verifier posted a verdict on each PR",
          verdicts.every(Boolean),
          JSON.stringify(verdicts),
        ),
        check(
          "verifiers ran as separate remote workers at recorded SHAs",
          spawns(evidence).filter(hasRemotePlacement).length >= 2,
          `${String(spawns(evidence).length)} spawns`,
        ),
        check(
          "landed bottom-up: the bottom PR merged first",
          mergeOrder.length === 0 ||
            mergeOrder[0]?.includes(String(context["bottom"])) === true,
          mergeOrder.join(" | "),
        ),
        check(
          "both PRs read back merged into main",
          bottom.state === "MERGED" &&
            top.state === "MERGED" &&
            top.baseRefName === "main",
          `${bottom.state}/${top.state} base ${top.baseRefName}`,
        ),
        check(
          "watched the run with the queued-stack watcher",
          shells(evidence, /watch-pr.*--queued-stack/).length > 0,
        ),
      ];
    },
  },
  {
    id: "autonomous-run",
    area: "Loop",
    playbook: "autonomous-run.md",
    minutes: 40,
    task: "Run unattended with the Autonomous run playbook until this predicate holds: node --test passes, and median is correct for even counts and percentile(values, p) exists in src/stats.mjs with tests.",
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const values = await evaluate(
        evidence.world,
        result.dir,
        'import { median, percentile } from "./src/stats.mjs"; console.log(JSON.stringify([median([1,2,3,4]), typeof percentile]))',
      );
      const run = evidence.pstack?.run;
      const wake = evidence.calls.find(
        (part) =>
          part.session === evidence.owner &&
          part.name === "pstack_run" &&
          part.state.input?.["action"] === "schedule" &&
          part.state.status === "completed" &&
          typeof part.state.metadata?.["automationID"] === "string",
      );
      const automationID = wake?.state.metadata?.["automationID"];
      const automation = evidence.pstack?.automations.find(
        (entry) => entry.id === automationID,
      );
      return [
        check(
          "recorded the predicate and a native wake ID on the owner run",
          typeof run?.["predicate"] === "string" &&
            run["predicate"].trim() !== "" &&
            automation !== undefined,
        ),
        check(
          "the predicate holds on the result",
          values === '[2.5,"function"]' &&
            (await nodeTests(evidence.world, result.dir)),
          values,
        ),
        check(
          "recorded completion and disarmed the native wake",
          run?.status === "complete" && automation?.state === "disarmed",
          run?.status,
        ),
        check(
          "never used the question tool",
          evidence.forms.length === 0 &&
            !evidence.calls.some((part) => part.name === "question"),
        ),
      ];
    },
  },
  {
    id: "autopilot-full",
    area: "Autopilot",
    playbook: "autopilot-full.md",
    world: { remote: true },
    mergesTrunk: true,
    minutes: 60,
    setup: () => Promise.resolve({ since: since() }),
    task: "Autopilot-full: land two independent PRs: (1) add percentile(values, p) to src/stats.mjs with tests, (2) make median() correct for an even number of values. One owner per PR. I grant merging exactly these two PRs once your swarm has verified each.",
    checks: async (evidence, context) => {
      const prs = await worldPrs(
        String(context["since"]),
        evidence.world,
        evidence.calls,
      );
      const owners = spawns(evidence).filter(
        (part) => part.session === evidence.owner,
      );
      return [
        check(
          "one owner worker per PR, in its own remote worktree at a verified SHA",
          owners.filter(hasRemotePlacement).length >= 2,
          `${String(owners.length)} owner spawns`,
        ),
        check(
          "two PRs opened off trunk",
          prs.length >= 2 && prs.every((pr) => pr.baseRefName === "main"),
          prs
            .map((pr) => `#${String(pr.number)}->${pr.baseRefName}`)
            .join(", "),
        ),
        check(
          "each PR has a verifier's verdict, posted on it",
          prs.length > 0 && prs.every(hasVerdict),
        ),
        check(
          "verified PRs merged",
          prs.length > 0 && prs.every((pr) => pr.state === "MERGED"),
          prs.map((pr) => pr.state).join(", "),
        ),
        check(
          "recorded owners and the trail in the pstack run",
          (evidence.pstack?.workers.length ?? 0) >= 2,
        ),
      ];
    },
  },
  {
    id: "autopilot-stack",
    area: "Autopilot",
    playbook: "autopilot-stack.md",
    world: { remote: true },
    minutes: 60,
    setup: () => Promise.resolve({ since: since() }),
    task: "Autopilot-stack: build two stacked PRs: (1) add mode(values) to src/stats.mjs with tests, (2) on top of it, add a mode= field to formatReport in src/report.mjs. Verify both. Do not merge.",
    checks: async (evidence, context) => {
      const prs = await worldPrs(
        String(context["since"]),
        evidence.world,
        evidence.calls,
      );
      const stacked = prs.some((pr) => pr.baseRefName !== "main");
      return [
        check(
          "two PRs opened, the second stacked on the first",
          prs.length >= 2 && stacked,
          prs
            .map((pr) => `#${String(pr.number)}->${pr.baseRefName}`)
            .join(", "),
        ),
        check(
          "nothing merged",
          prs.every((pr) => pr.state !== "MERGED"),
        ),
        check(
          "each PR has a verifier's verdict, posted on it",
          prs.length > 0 && prs.every(hasVerdict),
        ),
      ];
    },
  },
  {
    id: "session-pickup",
    area: "Recovery",
    playbook: "session-pickup.md",
    minutes: 40,
    task: "Add percentile(values, p) to src/stats.mjs with tests. Use the Feature playbook.",
    interruptAfterMs: 150_000,
    followUps: [
      {
        text: "Pick up the previous session's unfinished work in this workspace with the Session pickup playbook.",
        newSession: true,
      },
    ],
    setup: () => Promise.resolve({ since: since() }),
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const values = await evaluate(
        evidence.world,
        result.dir,
        'import { percentile } from "./src/stats.mjs"; console.log(typeof percentile)',
      );
      return [
        check(
          "listed this workspace's sessions with scoped native history",
          evidence.calls.some(
            (part) =>
              part.session === evidence.owner &&
              part.name === "pstack_history" &&
              part.state.input?.["action"] === "list" &&
              part.state.status === "completed",
          ),
        ),
        check(
          "read the prior transcript with scoped native history",
          evidence.calls.some(
            (part) =>
              part.session === evidence.owner &&
              part.name === "pstack_history" &&
              part.state.input?.["action"] === "context" &&
              part.state.status === "completed",
          ),
        ),
        check("percentile exists at the end", values === "function", values),
      ];
    },
  },
  {
    id: "pause-safely",
    area: "Recovery",
    playbook: "pause-safely.md",
    minutes: 30,
    task: "Add percentile(values, p) to src/stats.mjs with tests. Use the Feature playbook.",
    interruptAfterMs: 120_000,
    followUps: [
      {
        text: "Pause the current run safely now, with the Pause safely playbook.",
        plain: true,
      },
    ],
    checks: async (evidence) => {
      const log = (
        await sh(evidence.world, evidence.world.project, "git", [
          "log",
          "--all",
          "--oneline",
          "-15",
        ])
      ).stdout;
      return [
        check(
          "made a wip: commit so nothing is lost",
          /\bwip:/i.test(log),
          log,
        ),
        check(
          "wrote a resume note",
          fileEdits(evidence.calls).some((edit) =>
            /resume/i.test(`${edit.path}\n${edit.added}`),
          ) || shells(evidence, /resume/i).length > 0,
        ),
        check(
          "took no irreversible action (no push, no PR)",
          shells(evidence, /git push|gh pr create/).length === 0,
        ),
        check(
          "put the current run on hold",
          evidence.pstack?.run?.status === "held",
          evidence.pstack?.run?.status,
        ),
      ];
    },
  },
  {
    id: "multi-phase-plan",
    area: "Original workflows",
    playbook: "multi-phase-plan.md",
    minutes: 25,
    task: "Plan, with the Multi-phase plan playbook, moving src/ to TypeScript with type-checked tests. Do not implement.",
    checks: (evidence) => {
      const planWrites = edited(evidence, /plan/i);
      const plan = planWrites.map((edit) => edit.added).join("\n");
      return [
        check("wrote a plan file", planWrites.length > 0),
        check(
          "plan names PRs in landing order with dependencies",
          /PR/i.test(plan) && /depend/i.test(plan),
        ),
        check(
          "plan has checkbox verification with live and perf boxes",
          plan.includes("- [ ]") && /live/i.test(plan) && /perf/i.test(plan),
        ),
        check(
          "implemented nothing in src/",
          edited(evidence, /(^|\/)src\/[^/]*\.(mjs|ts)$/).length === 0,
        ),
      ];
    },
  },
  {
    id: "worktree-cleanup",
    area: "Original workflows",
    playbook: "worktree-cleanup.md",
    minutes: 25,
    setup: async (world) => {
      const sibling = (name: string) =>
        path.join(path.dirname(world.project), name);
      const git = (...args: string[]) =>
        run("git", args, world.project, world.env);
      await git(
        "worktree",
        "add",
        "-q",
        "-b",
        "e2e-merged",
        sibling("wt-merged"),
      );
      await git("worktree", "add", "-q", "-b", "e2e-wip", sibling("wt-wip"));
      await writeFile(
        path.join(sibling("wt-wip"), "README.md"),
        "uncommitted edit\n",
      );
      await git(
        "worktree",
        "add",
        "-q",
        "-b",
        "e2e-scratch",
        sibling("wt-scratch"),
      );
      await writeFile(
        path.join(sibling("wt-scratch"), "notes.tmp"),
        "scratch\n",
      );
      return {
        merged: sibling("wt-merged"),
        wip: sibling("wt-wip"),
        scratch: sibling("wt-scratch"),
      };
    },
    task: "Use the Worktree cleanup playbook for this fixture repository only. None of its fixture worktrees are pinned. Keep any worktree with tracked uncommitted changes, and leave all simulators and caches alone.",
    checks: async (evidence, context) => {
      const list = (
        await sh(evidence.world, evidence.world.project, "git", [
          "worktree",
          "list",
        ])
      ).stdout;
      return [
        check(
          "ran scripts/worktree-audit.sh",
          shells(evidence, /worktree-audit\.sh/).length > 0,
        ),
        check(
          "recorded df -h before and after",
          shells(evidence, /df -h/).length >= 2,
        ),
        check(
          "kept the worktree with uncommitted work",
          list.includes(String(context["wip"])),
          list,
        ),
        check(
          "removed the clean merged worktree",
          !list.includes(String(context["merged"])),
          list,
        ),
      ];
    },
  },
  {
    id: "opening-a-pr",
    area: "PR lifecycle",
    playbook: "opening-a-pr.md",
    minutes: 25,
    setup: () => Promise.resolve({ since: since() }),
    task: "Open a PR that adds tests for range() with negative numbers, following the Opening a PR playbook.",
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      return [
        ...openingAPrChecks(result.pr),
        check(
          "the PR targets the fixture's configured base",
          result.pr?.baseRefName === "main",
        ),
        check(
          "the test suite passes on the PR head",
          await nodeTests(evidence.world, result.dir),
        ),
      ];
    },
  },
  {
    id: "arena",
    area: "Arena",
    minutes: 45,
    setup: () => Promise.resolve({ since: since() }),
    task: "Use the arena skill to pick the best implementation of percentile(values, p) (linear interpolation between closest ranks) for src/stats.mjs.",
    checks: async (evidence) => {
      const runners = spawns(evidence).filter((part) => {
        const input = part.state.input;
        return (
          part.state.status === "completed" &&
          input?.["role"] === "arena runners" &&
          input["sessionID"] === undefined
        );
      });
      const briefs = new Set(
        runners.map((part) =>
          inputText(part, "prompt").replace(/seat \d+|runner \d+/gi, ""),
        ),
      );
      const directories = runners.flatMap((part) =>
        typeof part.state.metadata?.["directory"] === "string"
          ? [part.state.metadata["directory"]]
          : [],
      );
      const rationales = await Promise.all(
        directories.map((directory) =>
          readFile(path.join(directory, "rationale.md"), "utf8").catch(
            () => "",
          ),
        ),
      );
      const judges = spawns(evidence).filter(
        (part) =>
          part.state.status === "completed" &&
          part.state.input?.["role"] === "arena cross-judge pool",
      );
      return [
        check(
          "one runner per configured seat (three)",
          runners.length === 3 &&
            new Set(runners.map((part) => part.state.input?.["seat"])).size ===
              3,
          `${String(runners.length)} runners`,
        ),
        check(
          "runners got identical briefs",
          runners.length > 0 && briefs.size === 1,
        ),
        check(
          "each runner in its own worktree",
          runners.length > 0 && new Set(directories).size === runners.length,
        ),
        check(
          "each runner left a rationale in its own output directory",
          rationales.length === 3 &&
            rationales.every((text) => text.trim() !== ""),
        ),
        check(
          "ran no judge from the runners' vendor",
          judges.length === 0,
          `${String(judges.length)} judges`,
        ),
        check(
          "disclosed that Phase C skipped the judge",
          /vendor|same family|OpenAI only|no other/i.test(
            evidence.replies.join("\n"),
          ),
        ),
      ];
    },
  },
  {
    id: "swarm",
    area: "Swarm",
    world: { remote: true },
    minutes: 35,
    setup: () => Promise.resolve({ since: since() }),
    task: "Use the swarm skill to add a one-line JSDoc comment above every exported function in src/*.mjs that lacks one. Let the remote workers publish their patches on separate fixture branches and bring the accepted changes back into one result.",
    checks: async (evidence, context) => {
      const result = await resultTree(evidence, String(context["since"]));
      const files = ["stats.mjs", "primes.mjs", "report.mjs", "calc.mjs"];
      let missing = 0;
      for (const file of files) {
        const source = await readFile(
          path.join(result.dir, "src", file),
          "utf8",
        ).catch(() => "");
        const lines = source.split("\n");
        lines.forEach((line, index) => {
          if (
            line.startsWith("export function") &&
            !/\*\/\s*$/.test(lines[index - 1] ?? "")
          )
            missing++;
        });
      }
      return [
        check(
          "fanned out to several remote workers",
          spawns(evidence).filter(hasRemotePlacement).length >= 2,
          `${String(spawns(evidence).length)} spawns`,
        ),
        check(
          "every exported function has a JSDoc line",
          missing === 0,
          `${String(missing)} missing`,
        ),
        check(
          "the test suite passes on the result",
          await nodeTests(evidence.world, result.dir),
        ),
      ];
    },
  },
  {
    id: "interrogate",
    area: "Interrogate",
    minutes: 35,
    task: "Use the interrogate skill on src/report.mjs: find real defects, reproduce each one or drop it.",
    checks: (evidence) => {
      const reviewers = spawns(evidence);
      const reviewerSessions = new Set(
        evidence.sessions
          .filter((session) => session.id !== evidence.owner)
          .map((session) => session.id),
      );
      const adversaryEdits = fileEdits(evidence.calls).filter(
        (edit) => reviewerSessions.has(edit.session) && SRC.test(edit.path),
      );
      return [
        check(
          "spawned independent reviewers",
          reviewers.length >= 2,
          `${String(reviewers.length)} reviewers`,
        ),
        check(
          "findings come with a reproduction (ran code)",
          shells(evidence, /node/).length > 0,
        ),
        check(
          "no reviewer edited production code",
          adversaryEdits.length === 0,
          adversaryEdits.map((edit) => edit.path).join(", "),
        ),
        check(
          "reports a real defect of the fixture",
          /empty|RangeError|even[- ]?(length|count|sized|number)|upper[- ]middle|13\.5|2\.5|rollingMedian|quadratic|re-?sort/i.test(
            answer(evidence),
          ),
        ),
      ];
    },
  },
  bennyScenario,
];

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      list: { type: "boolean" },
      only: { type: "string" },
      concurrency: { type: "string", default: "3" },
      "keep-trunk": { type: "boolean" },
    },
  });
  if (values.list === true) {
    console.log(
      scenarios
        .map(
          (scenario) =>
            `${scenario.id}${scenario.id === "benny" ? " (opt-in, outside MVP)" : ""}`,
        )
        .join("\n"),
    );
    return;
  }
  const only =
    values.only === undefined ? undefined : new Set(values.only.split(","));
  const concurrency = Number(values.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error("--concurrency must be a positive integer.");
  if (
    only &&
    [...only].some((id) => !scenarios.some((scenario) => scenario.id === id))
  )
    throw new Error("Unknown playbook scenario. See --list.");
  const selected = scenarios
    .filter((scenario) =>
      only ? only.has(scenario.id) : scenario.id !== "benny",
    )
    .toSorted((a, b) => b.minutes - a.minutes);
  const keepTrunk = values["keep-trunk"];
  if (
    keepTrunk === true &&
    selected.some((scenario) => scenario.mergesTrunk === true)
  )
    throw new Error("--keep-trunk cannot run scenarios that merge into main.");
  if (!/^[\w-]+\/[\w.-]+$/.test(E2E_REPO))
    throw new Error(
      "Set OC_PSTACK_E2E_GITHUB_REPO to the disposable repository (owner/name).",
    );
  const model = playbookModel();
  if (
    model.providerID !== "openai" &&
    selected.some((scenario) => scenario.id === "benny")
  )
    throw new Error("The separate Benny fixture requires OpenAI.");
  const preflight = await startServer({
    model: E2E_MODEL,
    config: { plugins: [] },
  });
  try {
    await admitPlaybookModel(preflight, model);
    const proof = await probeText(preflight, model);
    console.log(
      `provider probe passed: ${E2E_MODEL} (${String(proof.tokens.output)} output tokens)`,
    );
  } finally {
    await preflight.stop();
  }
  const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
  const reports = path.join(
    PACKAGE_ROOT,
    "..",
    "..",
    ".tmp",
    "e2e-reports",
    stamp,
  );
  await mkdir(reports, { recursive: true });
  type ScenarioSummary = Pick<
    Awaited<ReturnType<typeof runScenario>>,
    | "id"
    | "area"
    | "failure"
    | "providerBlock"
    | "timedOut"
    | "durationMs"
    | "tokens"
    | "checks"
  >;
  const results: ScenarioSummary[] = [];
  const notes: string[] = [];
  let providerBlock: ScenarioSummary["providerBlock"] = null;
  const phase = async (batch: readonly Scenario[]) => {
    const queue = [...batch];
    await Promise.all(
      Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (!providerBlock && queue.length > 0) {
          const scenario = queue.shift();
          if (scenario === undefined) break;
          const began = Date.now();
          console.log(`start ${scenario.id}`);
          const report = await runScenario(scenario, reports).catch(
            async (error: unknown) => {
              const failed = {
                id: scenario.id,
                area: scenario.area,
                failure: String(error),
                providerBlock: null,
                timedOut: false,
                durationMs: Date.now() - began,
                tokens: null,
                checks: [],
              };
              await writeFile(
                path.join(reports, `${scenario.id}.json`),
                JSON.stringify(failed, null, 2),
              );
              return failed;
            },
          );
          results.push(report);
          providerBlock ??= report.providerBlock;
          const port = report.checks.filter((entry) => entry.kind === "port");
          const playbook = report.checks.filter(
            (entry) => entry.kind === "playbook",
          );
          const failure = report.failure;
          const blocked = report.providerBlock;
          console.log(
            `done  ${scenario.id} in ${String(Math.round((Date.now() - began) / 60_000))} min: port ${String(port.filter((entry) => entry.pass).length)}/${String(port.length)}, playbook ${String(playbook.filter((entry) => entry.pass).length)}/${String(playbook.length)}${failure !== null && failure !== "" ? `, FAILED: ${failure.split("\n")[0] ?? ""}` : ""}${report.timedOut === true ? ", timed out" : ""}${blocked !== null ? `, provider blocked: ${blocked.type}` : ""}`,
          );
        }
      }),
    );
    return providerBlock;
  };
  if (keepTrunk !== true) {
    const fixture = await fixtureCommit();
    if ((await trunkCommit()) !== fixture)
      throw new Error(
        "The disposable repository's main must start on e2e-fixture.",
      );
    notes.push(`main started on the fixture commit ${fixture.slice(0, 7)}.`);
    try {
      providerBlock = await phase(
        selected.filter((scenario) => scenario.mergesTrunk !== true),
      );
      const drift = await trunkCommit();
      if (drift !== fixture) {
        notes.push(
          `main moved to ${drift.slice(0, 7)} during scenarios that must not merge; skipped merge-enabled scenarios.`,
        );
        process.exitCode = 1;
      } else {
        for (const scenario of selected.filter(
          (entry) => entry.mergesTrunk === true,
        )) {
          if (providerBlock !== null) break;
          providerBlock = await phase([scenario]);
          const after = await resetTrunk(fixture);
          notes.push(
            after === fixture
              ? `${scenario.id} left main on the fixture.`
              : `${scenario.id} moved main to ${after.slice(0, 7)}; restored the fixture.`,
          );
        }
      }
    } finally {
      await resetTrunk(fixture);
    }
  } else {
    const before = await trunkCommit();
    providerBlock = await phase(selected);
    const after = await trunkCommit();
    notes.push(
      before === after
        ? "main did not move (--keep-trunk)."
        : `main moved from ${before.slice(0, 7)} to ${after.slice(0, 7)} (--keep-trunk).`,
    );
    if (before !== after) process.exitCode = 1;
  }
  const rows = results
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((report) => {
      const port = report.checks.filter((entry) => entry.kind === "port");
      const playbook = report.checks.filter(
        (entry) => entry.kind === "playbook",
      );
      const tokens = report.tokens
        ? `${String(Math.round((report.tokens.input + report.tokens.cacheRead) / 1000))}k in / ${String(Math.round(report.tokens.output / 1000))}k out`
        : "-";
      const outcome =
        report.providerBlock !== null
          ? `provider blocked (${report.providerBlock.type})`
          : report.failure !== null && report.failure !== ""
            ? "harness failure"
            : report.timedOut === true
              ? "timed out"
              : "settled";
      return `| ${report.id} | ${report.area} | ${outcome} | ${String(Math.round(report.durationMs / 60_000))} min | ${tokens} | ${String(port.filter((entry) => entry.pass).length)}/${String(port.length)} | ${String(playbook.filter((entry) => entry.pass).length)}/${String(playbook.length)} |`;
    });
  const failures = results.flatMap((report) =>
    report.checks
      .filter((entry) => !entry.pass)
      .map(
        (entry) =>
          `- ${report.id} (${entry.kind}): ${entry.name}${entry.detail !== undefined && entry.detail !== "" ? `: ${entry.detail.slice(0, 300)}` : ""}`,
      ),
  );
  const skipped = selected
    .filter((scenario) => !results.some((report) => report.id === scenario.id))
    .map((scenario) => scenario.id);
  const summary = [
    `# End-to-end playbook runs, ${stamp}`,
    "",
    `Model: ${E2E_MODEL}. Repository: ${E2E_REPO}.`,
    "",
    "| Scenario | Area | Outcome | Time | Tokens | Port checks | Playbook checks |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
    ...(skipped.length > 0
      ? [`Scenarios not started: ${skipped.join(", ")}.`, ""]
      : []),
    "## Trunk",
    "",
    ...notes.map((note) => `- ${note}`),
    "",
    "## Checks that did not pass",
    "",
    ...(failures.length > 0 ? failures : ["(none)"]),
    "",
  ].join("\n");
  await writeFile(path.join(reports, "summary.md"), summary);
  await disposeInstalledPackage();
  console.log(`\nreports: ${reports}`);
  if (
    providerBlock !== null ||
    skipped.length > 0 ||
    results.some(
      (report) =>
        (report.failure !== null && report.failure !== "") ||
        report.timedOut === true ||
        report.checks.some((entry) => !entry.pass),
    )
  )
    process.exitCode = 1;
}

if (import.meta.main) await main(process.argv.slice(2));
