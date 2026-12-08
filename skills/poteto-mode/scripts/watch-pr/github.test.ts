import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WatcherQueryError,
  buildReviewThreads,
  mapRollupNode,
  orderStack,
  parseFastCheck,
  parsePullRequest,
  parseReviewThreadPage,
  resolveChecks,
  resolveContext,
  resolveReviewThreads,
} from "./github.ts";
import {
  fakeReader,
  failedCheck,
  passingCheck,
  pendingCheck,
} from "./fakes.test-helper.ts";
import { parsePrNumber } from "./types.ts";

const context = {
  owner: "owner",
  repo: "repo",
  number: parsePrNumber(42),
};

describe("checks fallback chain", () => {
  it("uses a non-empty fast-path result without a rollup query", async () => {
    const reader = fakeReader({
      fastPath: { kind: "checks", checks: [passingCheck("fast")] },
    });
    const read = await resolveChecks(reader, context);
    expect(read.source).toBe("gh-pr-checks");
    expect(read.checks.map((check) => check.name)).toEqual(["fast"]);
    expect(reader.calls).toEqual(["checksFastPath"]);
  });

  it("paginates GraphQL when the fast path is unusable", async () => {
    const reader = fakeReader({
      fastPath: { kind: "unusable", exitCode: 8, stderr: "" },
      rollupPages: [
        { checks: [passingCheck("first")], endCursor: "next" },
        { checks: [failedCheck("second")], endCursor: null },
      ],
    });
    const read = await resolveChecks(reader, context);
    expect(read.source).toBe("graphql-rollup");
    expect(read.checks.map((check) => check.name)).toEqual(["first", "second"]);
    expect(reader.calls).toEqual([
      "checksFastPath",
      "checkRollupPage:null",
      "checkRollupPage:next",
    ]);
  });

  it("falls back when valid fast-path JSON represented an empty list", async () => {
    const reader = fakeReader({
      fastPath: { kind: "checks", checks: [] },
      rollupPages: [{ checks: [pendingCheck("fallback")], endCursor: null }],
    });
    expect((await resolveChecks(reader, context)).checks[0].name).toBe(
      "fallback"
    );
    expect(reader.calls).toEqual(["checksFastPath", "checkRollupPage:null"]);
  });

  it("reports zero checks when both paths are empty", async () => {
    const reader = fakeReader({
      fastPath: {
        kind: "unusable",
        exitCode: 1,
        stderr: "no checks reported on the 'feature' branch",
      },
    });
    expect((await resolveChecks(reader, context)).checks).toEqual([]);
    expect(reader.calls).toEqual(["checksFastPath", "checkRollupPage:null"]);
  });
});

describe("rollup node mapping", () => {
  it("maps terminal and non-terminal CheckRun states fail closed", () => {
    const cases = [
      ["IN_PROGRESS", null, "pending", "PENDING"],
      ["COMPLETED", "SUCCESS", "passed", "SUCCESS"],
      ["COMPLETED", "NEUTRAL", "skipped", "NEUTRAL"],
      ["COMPLETED", "SKIPPED", "skipped", "SKIPPED"],
      ["COMPLETED", "ACTION_REQUIRED", "failed", "ACTION_REQUIRED"],
      ["COMPLETED", "TIMED_OUT", "failed", "FAILURE"],
      ["COMPLETED", "FUTURE_VALUE", "failed", "FAILURE"],
    ] as const;
    for (const [status, conclusion, kind, reportedState] of cases) {
      expect(
        mapRollupNode({
          __typename: "CheckRun",
          name: "ci",
          status,
          conclusion,
        })
      ).toMatchObject({ kind, reportedState });
    }
  });

  it("classifies an in-progress Code Review Gate from the rollup as the gate", () => {
    expect(
      mapRollupNode({
        __typename: "CheckRun",
        name: "Code Review Gate",
        status: "IN_PROGRESS",
        conclusion: null,
      })
    ).toMatchObject({ kind: "code-review-gate" });
    expect(
      mapRollupNode({
        __typename: "StatusContext",
        context: "Code Review Gate",
        state: "PENDING",
      })
    ).toMatchObject({ kind: "code-review-gate" });
  });

  it("classifies a Code Review Gate waiting on an owner approval as the gate", () => {
    expect(
      mapRollupNode({
        __typename: "CheckRun",
        name: "Code Review Gate",
        status: "COMPLETED",
        conclusion: "ACTION_REQUIRED",
        description: "1 of 2 policies",
      })
    ).toMatchObject({
      kind: "code-review-gate",
      reportedState: "ACTION_REQUIRED",
    });
  });

  it("classifies a fast-path Code Review Gate waiting on an owner approval as the gate", () => {
    expect(
      parseFastCheck({
        name: "Code Review Gate",
        state: "ACTION_REQUIRED",
        bucket: "fail",
      })
    ).toMatchObject({
      kind: "code-review-gate",
      reportedState: "ACTION_REQUIRED",
    });
    expect(
      parseFastCheck({ name: "ci", state: "ACTION_REQUIRED", bucket: "fail" })
    ).toMatchObject({ kind: "failed", reportedState: "ACTION_REQUIRED" });
  });

  it("maps StatusContext states and drops unknown typenames", () => {
    expect(
      mapRollupNode({
        __typename: "StatusContext",
        context: "ci",
        state: "EXPECTED",
      })
    ).toMatchObject({ kind: "pending", reportedState: "PENDING" });
    expect(
      mapRollupNode({
        __typename: "StatusContext",
        context: "ci",
        state: "FUTURE_VALUE",
      })
    ).toMatchObject({ kind: "failed", reportedState: "FUTURE_VALUE" });
    expect(mapRollupNode({ __typename: "FutureNode" })).toBeNull();
  });
});

describe("closed enum parsing", () => {
  const rawPullRequest = {
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    headRefOid: "head",
    headRefName: "feature",
    baseRefName: "main",
    state: "OPEN",
    mergedAt: null,
    isDraft: false,
  };

  it("accepts mergeStateStatus CONFLICTING", () => {
    expect(
      parsePullRequest(
        { ...rawPullRequest, mergeStateStatus: "CONFLICTING" },
        context
      ).mergeStateStatus
    ).toBe("CONFLICTING");
  });

  it("reads gh's empty reviewDecision as no decision rather than a parse failure", () => {
    expect(
      parsePullRequest({ ...rawPullRequest, reviewDecision: "" }, context)
        .reviewDecision
    ).toBeNull();
  });

  it("still rejects an unknown reviewDecision", () => {
    expect(() =>
      parsePullRequest({ ...rawPullRequest, reviewDecision: "MAYBE" }, context)
    ).toThrow(WatcherQueryError);
  });

  it("rejects unknown enum values as retryable errors carrying the raw value", () => {
    try {
      parsePullRequest(
        { ...rawPullRequest, mergeStateStatus: "FUTURE_STATE" },
        context
      );
      throw new Error("expected parser to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(WatcherQueryError);
      if (!(error instanceof WatcherQueryError)) throw error;
      expect(error.failure).toMatchObject({
        kind: "missing-key",
        retryable: true,
        rawValue: '"FUTURE_STATE"',
      });
    }
  });
});

it("annotates Bugbot threads with distinct review-pass counts", () => {
  const response = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "one",
                isResolved: false,
                comments: {
                  nodes: [
                    {
                      body: "RUN_ID: run-1",
                      createdAt: "now",
                      path: "a.ts",
                      line: 1,
                      author: { login: "bugbot" },
                    },
                  ],
                },
              },
              {
                id: "two",
                isResolved: false,
                comments: {
                  nodes: [
                    {
                      body: "CURSOR_AUTOMATION_ID: run-2 severity high",
                      createdAt: "now",
                      path: null,
                      line: null,
                      author: { login: "cursor" },
                    },
                  ],
                },
              },
              {
                id: "resolved",
                isResolved: true,
                comments: {
                  nodes: [
                    {
                      body: "RUN_ID: run-3",
                      createdAt: "now",
                      path: null,
                      line: null,
                      author: { login: "bugbot" },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  const threads = buildReviewThreads(parseReviewThreadPage(response).threads);
  expect(threads).toHaveLength(2);
  expect(threads.map((thread) => thread.isBugbot)).toEqual([true, true]);
  expect(threads.map((thread) => thread.bugbotReviewPasses)).toEqual([3, 3]);
});

describe("review thread pagination", () => {
  const thread = (id: string, resolved = false) => ({
    id,
    firstComment: {
      authorLogin: "someone",
      body: "please fix",
      path: "a.ts",
      line: 1,
      createdAt: "now",
    },
    resolved,
  });

  it("keeps walking pages until the cursor is exhausted", async () => {
    const reader = fakeReader({
      threadPages: [
        { threads: [thread("one")], endCursor: "next" },
        { threads: [thread("two")], endCursor: "last" },
        { threads: [thread("three")], endCursor: null },
      ],
    });
    const threads = await resolveReviewThreads(reader, context);
    expect(threads.map((item) => item.id)).toEqual(["one", "two", "three"]);
    expect(reader.calls).toEqual([
      "reviewThreadPage:null",
      "reviewThreadPage:next",
      "reviewThreadPage:last",
    ]);
  });

  it("sees an unresolved thread that sits past the first page", async () => {
    const reader = fakeReader({
      threadPages: [
        { threads: [thread("early", true)], endCursor: "next" },
        { threads: [thread("late")], endCursor: null },
      ],
    });
    const threads = await resolveReviewThreads(reader, context);
    expect(threads.map((item) => item.id)).toEqual(["late"]);
  });

  it("stops after a single page when the cursor is exhausted", async () => {
    const reader = fakeReader({
      threadPages: [{ threads: [thread("only")], endCursor: null }],
    });
    expect((await resolveReviewThreads(reader, context)).length).toBe(1);
    expect(reader.calls).toEqual(["reviewThreadPage:null"]);
  });

  it("counts Bugbot review passes across every page", async () => {
    const bugbot = (id: string, runId: string) => ({
      id,
      firstComment: {
        authorLogin: "bugbot",
        body: `RUN_ID: ${runId}`,
        path: "a.ts",
        line: 1,
        createdAt: "now",
      },
      resolved: false,
    });
    const reader = fakeReader({
      threadPages: [
        { threads: [bugbot("one", "run-1")], endCursor: "next" },
        { threads: [bugbot("two", "run-2")], endCursor: null },
      ],
    });
    const threads = await resolveReviewThreads(reader, context);
    expect(threads.map((item) => item.bugbotReviewPasses)).toEqual([2, 2]);
  });

  it("drops resolved threads from later pages too", async () => {
    const reader = fakeReader({
      threadPages: [
        { threads: [thread("one")], endCursor: "next" },
        { threads: [thread("two", true)], endCursor: null },
      ],
    });
    expect(
      (await resolveReviewThreads(reader, context)).map((item) => item.id)
    ).toEqual(["one"]);
  });

  it("rejects a page that omits pageInfo instead of assuming one page", async () => {
    const response = {
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [] } },
        },
      },
    };
    expect(() => parseReviewThreadPage(response)).toThrow(WatcherQueryError);
  });
});

describe("context and stack discovery", () => {
  it("returns a fully explicit context without any reader call", async () => {
    const reader = fakeReader();
    expect(
      await resolveContext({
        reader,
        owner: "explicit",
        repo: "repo",
        pr: context.number,
      })
    ).toEqual({ owner: "explicit", repo: "repo", number: context.number });
    expect(reader.calls).toEqual([]);
  });

  it("fills one missing half of an explicit context from gh's repository without looking up the PR there", async () => {
    for (const [owner, repo, expected] of [
      ["other", null, { owner: "other", repo: "repo" }],
      [null, "fork", { owner: "owner", repo: "fork" }],
    ] as const) {
      const reader = fakeReader();
      const pr = parsePrNumber(7);
      expect(await resolveContext({ reader, owner, repo, pr })).toEqual({ ...expected, number: pr });
      expect(reader.calls).toEqual(["defaultRepository"]);
    }
  });

  it("resolves an explicit number in the repository gh resolves, not the fork origin", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-fork-clone-"));
    try {
      const bin = join(directory, "bin");
      const clone = join(directory, "clone");
      spawnSync("mkdir", ["-p", bin, clone]);
      for (const args of [
        ["init", "-q"],
        ["remote", "add", "origin", "https://github.com/me/r.git"],
        ["remote", "add", "upstream", "https://github.com/up/r.git"],
        ["config", "remote.upstream.gh-resolved", "base"],
      ])
        spawnSync("git", args, { cwd: clone });
      writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  "repo view"*) echo '{"name":"r","owner":{"login":"up"}}' ;;
  "pr view 5 --json number,url") echo '{"number":5,"url":"https://github.com/up/r/pull/5"}' ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`, { mode: 0o755 });
      const program = `import { GhGitHubReader, resolveContext } from ${JSON.stringify(import.meta.dir + "/github.ts")};
        console.log(JSON.stringify(await resolveContext({ reader: new GhGitHubReader(), owner: null, repo: null, pr: 5 })));`;
      const child = spawnSync(process.execPath, ["-e", program], {
        cwd: clone, encoding: "utf8", timeout: 5000,
        env: { ...process.env, PATH: bin + ":" + process.env.PATH },
      });
      expect(child.error).toBeUndefined();
      expect(JSON.parse(child.stdout)).toEqual({ owner: "up", repo: "r", number: 5 });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports a branch without a PR as not found instead of retrying", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-no-pr-"));
    try {
      writeFileSync(join(directory, "gh"), `#!/bin/sh
echo 'no pull requests found for branch "feature"' >&2
exit 1
`, { mode: 0o755 });
      const program = `import { GhGitHubReader } from ${JSON.stringify(import.meta.dir + "/github.ts")};
        try { await new GhGitHubReader().currentPr(null); } catch (error) { console.log(JSON.stringify(error.failure)); }`;
      const child = spawnSync(process.execPath, ["-e", program], {
        cwd: directory, encoding: "utf8", timeout: 5000,
        env: { ...process.env, PATH: directory + ":" + process.env.PATH },
      });
      expect(JSON.parse(child.stdout)).toMatchObject({ kind: "not-found", retryable: false });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("orders the connected stack bottom-to-top", () => {
    const ordered = orderStack(context, [
      {
        number: parsePrNumber(41),
        headRefName: "base-feature",
        isCrossRepository: false,
        baseRefName: "main",
      },
      {
        number: context.number,
        headRefName: "feature",
        isCrossRepository: false,
        baseRefName: "base-feature",
      },
      {
        number: parsePrNumber(43),
        headRefName: "upstack",
        isCrossRepository: false,
        baseRefName: "feature",
      },
    ]);
    expect(ordered.map((item) => Number(item.number))).toEqual([41, 42, 43]);
  });
  it("returns the same connected stack from every seed", () => {
    const open = [
      { number: parsePrNumber(3), headRefName: "b", baseRefName: "parent", isCrossRepository: false },
      { number: parsePrNumber(1), headRefName: "parent", baseRefName: "main", isCrossRepository: false },
      { number: parsePrNumber(4), headRefName: "c", baseRefName: "a", isCrossRepository: false },
      { number: parsePrNumber(2), headRefName: "a", baseRefName: "parent", isCrossRepository: false },
      { number: parsePrNumber(9), headRefName: "other", baseRefName: "main", isCrossRepository: false },
    ];
    for (const seed of [1, 2, 3, 4])
      expect(
        orderStack({ ...context, number: parsePrNumber(seed) }, open).map(
          (item) => Number(item.number)
        )
      ).toEqual([1, 2, 4, 3]);
  });
  it("includes both shared-head parents of a dependent PR from every seed", () => {
    const open = [
      { number: parsePrNumber(1), headRefName: "parent", baseRefName: "main", isCrossRepository: false },
      { number: parsePrNumber(2), headRefName: "child", baseRefName: "parent", isCrossRepository: false },
      { number: parsePrNumber(3), headRefName: "parent", baseRefName: "release", isCrossRepository: false },
      { number: parsePrNumber(9), headRefName: "other", baseRefName: "main", isCrossRepository: false },
    ];
    for (const seed of [1, 2, 3])
      expect(
        orderStack({ ...context, number: parsePrNumber(seed) }, open).map(
          (item) => Number(item.number)
        )
      ).toEqual([1, 3, 2]);
  });
  it("returns the same order from every seed of a branch cycle", () => {
    const open = [
      { number: parsePrNumber(1), headRefName: "a", baseRefName: "b", isCrossRepository: false },
      { number: parsePrNumber(2), headRefName: "b", baseRefName: "a", isCrossRepository: false },
      { number: parsePrNumber(3), headRefName: "c", baseRefName: "b", isCrossRepository: false },
    ];
    for (const seed of [1, 2, 3])
      expect(
        orderStack({ ...context, number: parsePrNumber(seed) }, open).map(
          (item) => Number(item.number)
        )
      ).toEqual([1, 2, 3]);
  });
  it("does not use a fork's same-named head as a stack parent", () => {
    const ordered = orderStack(context, [
      { number: parsePrNumber(41), headRefName: "base-feature", baseRefName: "main", isCrossRepository: true },
      { number: context.number, headRefName: "feature", baseRefName: "base-feature", isCrossRepository: false },
    ]);
    expect(ordered.map((item) => Number(item.number))).toEqual([42]);
  });

  it("does not attach upstream branch children to a fork head", () => {
    const ordered = orderStack(context, [
      { number: context.number, headRefName: "feature", baseRefName: "main", isCrossRepository: true },
      { number: parsePrNumber(43), headRefName: "upstack", baseRefName: "feature", isCrossRepository: false },
    ]);
    expect(ordered.map((item) => Number(item.number))).toEqual([42]);
  });

  it("terminates when an unrelated fork opens main against main", () => {
    // Bound the subprocess so this regression reports a failure instead of hanging the suite.
    const program = `import { orderStack } from ${JSON.stringify(import.meta.dir + "/github.ts")};
      console.log(JSON.stringify(orderStack(${JSON.stringify(context)}, [
        { number: 41, headRefName: "main", baseRefName: "main", isCrossRepository: true },
        { number: 42, headRefName: "feature", baseRefName: "main", isCrossRepository: false }
      ])));`;
    const child = spawnSync(process.execPath, ["-e", program], { encoding: "utf8", timeout: 2000 });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout).map((item: { number: number }) => item.number)).toEqual([42]);
  });

  it("requests and parses fork identity from gh before stack discovery", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-fork-"));
    try {
      writeFileSync(join(directory, "gh"), `#!/bin/sh
case "$*" in
  *number,headRefName,baseRefName,isCrossRepository*) ;;
  *) exit 2 ;;
esac
printf '%s\\n' '[{"number":42,"headRefName":"feature","baseRefName":"main","isCrossRepository":true}]'
`, { mode: 0o755 });
      const program = `import { GhGitHubReader } from ${JSON.stringify(import.meta.dir + "/github.ts")};
        console.log(JSON.stringify(await new GhGitHubReader().openPullRequests({ owner: "owner", repo: "repo" })));`;
      const child = spawnSync(process.execPath, ["-e", program], {
        encoding: "utf8", timeout: 2000,
        env: { ...process.env, PATH: directory + ":" + process.env.PATH },
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([
        { number: 42, headRefName: "feature", baseRefName: "main", isCrossRepository: true },
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

});

describe("gh failures that retrying cannot fix", () => {
  const readOpenPrs = (path: string) => {
    const program = `import { GhGitHubReader } from ${JSON.stringify(import.meta.dir + "/github.ts")};
      try { await new GhGitHubReader().openPullRequests({ owner: "o", repo: "r" }); }
      catch (e) { console.log(JSON.stringify(e.failure)); }`;
    const child = spawnSync(process.execPath, ["-e", program], {
      encoding: "utf8", timeout: 5000, env: { ...process.env, PATH: path },
    });
    expect(child.error).toBeUndefined();
    return JSON.parse(child.stdout);
  };

  it("treats an unauthenticated gh as non-retryable", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-auth-"));
    try {
      writeFileSync(join(directory, "gh"), `#!/bin/sh
echo "To get started with GitHub CLI, please run:  gh auth login" >&2
exit 4
`, { mode: 0o755 });
      const failure = readOpenPrs(directory + ":" + process.env.PATH);
      expect(failure.retryable).toBe(false);
      expect(failure.detail).toContain("gh auth login");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps other gh exits retryable", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-flaky-"));
    try {
      writeFileSync(join(directory, "gh"), `#!/bin/sh
echo "HTTP 502: Bad Gateway" >&2
exit 1
`, { mode: 0o755 });
      expect(readOpenPrs(directory + ":" + process.env.PATH).retryable).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("treats a missing gh as non-retryable instead of crashing", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-nogh-"));
    try {
      const failure = readOpenPrs(directory);
      expect(failure.retryable).toBe(false);
      expect(failure.code).toBe(127);
      expect(failure.detail).toContain("gh not found");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const failureFrom = (stderr: string, call: string) => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-missing-"));
    try {
      writeFileSync(join(directory, "gh"), `#!/bin/sh\necho ${JSON.stringify(stderr)} >&2\nexit 1\n`, { mode: 0o755 });
      const program = `import { GhGitHubReader } from ${JSON.stringify(import.meta.dir + "/github.ts")};
        try { await new GhGitHubReader().${call}; }
        catch (e) { console.log(JSON.stringify(e.failure)); }`;
      const child = spawnSync(process.execPath, ["-e", program], {
        encoding: "utf8", timeout: 5000,
        env: { ...process.env, PATH: directory + ":" + process.env.PATH },
      });
      expect(child.error).toBeUndefined();
      return JSON.parse(child.stdout);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  it("treats a pull request GitHub cannot resolve as final and names it", () => {
    const failure = failureFrom(
      "GraphQL: Could not resolve to a PullRequest with the number of 99999. (repository.pullRequest)",
      `pullRequest({ owner: "o", repo: "r", number: 99999 })`
    );
    expect(failure.retryable).toBe(false);
    expect(failure.detail).toContain("o/r#99999");
  });

  it("treats a repository GitHub cannot resolve as final and names it", () => {
    const failure = failureFrom(
      "GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)",
      `openPullRequests({ owner: "o", repo: "r" })`
    );
    expect(failure.retryable).toBe(false);
    expect(failure.detail).toContain("o/r");
  });
});
