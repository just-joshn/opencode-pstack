import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliRuntime, main, parseArgs } from "./cli.ts";
import {
  failedCheck,
  fakeReader,
  passingCheck,
  pendingCheck,
} from "./fakes.test-helper.ts";
import { WatcherQueryError } from "./github.ts";
import { renderJson, renderPretty } from "./render.ts";
import type { GitHubReader, WatcherVerdict } from "./types.ts";
import { parsePrNumber } from "./types.ts";

const silentIo = { stdout: () => {}, stderr: () => {} };

function testRuntime(reader: GitHubReader): {
  readonly runtime: CliRuntime;
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    runtime: {
      reader,
      clock: {
        now: () => 0,
        observedAt: () => "2026-07-26T00:00:00.000Z",
        async sleep() {
          throw new Error("test unexpectedly slept");
        },
      },
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
    },
  };
}

describe("parseArgs", () => {
  it("uses the specified defaults", () => {
    expect(parseArgs([], silentIo)).toMatchObject({
      owner: null,
      repo: null,
      pr: null,
      mode: "single",
      stackPrs: [],
      statusOnly: false,
      pretty: false,
      polling: {
        interval: 60,
        sweepInterval: 300,
        timeout: 0,
        maxQueryErrors: 5,
        allowDraft: false,
      },
    });
  });

  it("parses a frozen queued stack bottom-to-top", () => {
    const parsed = parseArgs(
      [
        "--queued-stack",
        "--stack-prs",
        "#10, 11,#12",
        "--interval",
        "2.5",
        "--sweep-interval",
        "30",
        "--timeout",
        "0",
        "--max-query-errors",
        "3",
        "--allow-draft",
        "--pretty",
      ],
      silentIo
    );
    expect(parsed.mode).toBe("queued-stack");
    expect(parsed.stackPrs.map(Number)).toEqual([10, 11, 12]);
    expect(parsed.polling).toEqual({
      interval: 2.5,
      sweepInterval: 30,
      timeout: 0,
      maxQueryErrors: 3,
      allowDraft: true,
    });
    expect(parsed.pretty).toBe(true);
  });

  it("rejects every invalid mode and numeric shape as usage", async () => {
    const invalid = [
      ["--unknown"],
      ["--interval", "0"],
      ["--sweep-interval", "-1"],
      ["--timeout", "-1"],
      ["--max-query-errors", "1.5"],
      ["--stack", "--queued-stack"],
      ["--stack-prs", "1,2"],
      ["--queued-stack", "--stack-prs", "1,1"],
    ];
    for (const argv of invalid) {
      const harness = testRuntime(fakeReader());
      expect(await main(argv, harness.runtime)).toBe(64);
      expect(harness.stdout).toEqual([]);
      expect(harness.stderr.join("")).toContain("error:");
    }
  });
});

describe("rendering", () => {
  const context = {
    owner: "owner",
    repo: "repo",
    number: parsePrNumber(1),
  };
  const status = {
    schemaVersion: 1,
    sequence: 1,
    observedAt: "2026-07-26T00:00:00.000Z",
    mode: "single",
    kind: "STATUS",
    terminal: true,
    exitCode: 0,
    reason: "status-only",
    rows: [
      {
        kind: "merged",
        context,
        facts: {
          context,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          headRefOid: "head",
          headRefName: "feature",
          baseRefName: "main",
          state: "MERGED",
          mergedAt: "now",
          isDraft: false,
        },
      },
    ],
  } satisfies WatcherVerdict;

  it("emits compact valid JSON by default", () => {
    const rendered = renderJson(status);
    expect(rendered.endsWith("\n")).toBe(true);
    expect(JSON.parse(rendered)).toEqual(status);
  });

  it("renders the Markdown table from the same verdict only", () => {
    const rendered = renderPretty(status);
    expect(rendered).toContain("| PR | CI | Review | Merge |");
    expect(rendered).toContain(
      "| [#1](https://github.com/owner/repo/pull/1) | \u2014 | \u2014 | ✅ merged |"
    );
  });
});

describe("main", () => {
  it("returns EX_USAGE 64 and writes usage errors only to stderr", async () => {
    const harness = testRuntime(fakeReader());
    expect(await main(["--interval", "0"], harness.runtime)).toBe(64);
    expect(harness.stdout).toEqual([]);
    expect(harness.stderr.join("")).toContain(
      "option '--interval <seconds>' argument '0' is invalid"
    );
  });

  it("bypasses the queue machine for queued-stack status-only", async () => {
    const reader = fakeReader();
    const harness = testRuntime(reader);
    const code = await main(
      [
        "--owner",
        "owner",
        "--repo",
        "repo",
        "--queued-stack",
        "--stack-prs",
        "1",
        "--status-only",
      ],
      harness.runtime
    );
    expect(code).toBe(0);
    expect(harness.stdout).toHaveLength(1);
    const verdict: unknown = JSON.parse(harness.stdout[0]);
    expect(verdict).toMatchObject({
      kind: "STATUS",
      terminal: true,
      exitCode: 0,
      mode: "queued-stack",
    });
    expect(harness.stdout[0]).not.toContain('"kind":"QUEUE"');
  });

  it("returns exit 4 for a hidden GitHub-side CI refusal", async () => {
    const reader = fakeReader({
      facts: { mergeStateStatus: "BLOCKED" },
      fastPath: { kind: "checks", checks: [passingCheck()] },
      commitRollups: [{ oid: "head", state: "FAILURE" }],
    });
    const harness = testRuntime(reader);
    const code = await main(
      ["--owner", "owner", "--repo", "repo", "--pr", "1"],
      harness.runtime
    );
    expect(code).toBe(4);
    expect(harness.stdout).toHaveLength(1);
    expect(JSON.parse(harness.stdout[0])).toMatchObject({
      kind: "BLOCKER",
      exitCode: 4,
      blocker: {
        kind: "failing-checks",
        ci: { kind: "ci-github-rejected" },
      },
    });
  });

  it("retries a passing failure while resolving the PR in drive mode but not in --status-only", async () => {
    for (const [argv, code, kinds] of [
      [["--pr", "1"], 0, ["RETRY", "READY"]],
      [["--pr", "1", "--status-only"], 7, ["BLOCKER"]],
    ] as const) {
      const reader = fakeReader();
      let attempts = 0;
      const harness = testRuntime({
        ...reader,
        async currentPr(pr) {
          attempts += 1;
          if (attempts === 1)
            throw new WatcherQueryError({ kind: "command-exit", retryable: true, code: 1, detail: "error connecting to api.github.com" });
          return reader.currentPr(pr);
        },
      });
      const runtime = { ...harness.runtime, clock: { ...harness.runtime.clock, async sleep() {} } };
      expect(await main([...argv], runtime)).toBe(code);
      const events = harness.stdout.map((line) => JSON.parse(line));
      expect(events.map((event) => event.kind)).toEqual([...kinds]);
      expect(events.map((event) => event.sequence)).toEqual(kinds.map((_, index) => index + 1));
    }
  });

  it("watches the whole connected stack when seeded from a tip", async () => {
    const reader = fakeReader({
      openPullRequests: [
        { number: parsePrNumber(1), headRefName: "parent", baseRefName: "main", isCrossRepository: false },
        { number: parsePrNumber(2), headRefName: "a", baseRefName: "parent", isCrossRepository: false },
        { number: parsePrNumber(3), headRefName: "b", baseRefName: "parent", isCrossRepository: false },
      ],
    });
    const failing = fakeReader({
      fastPath: { kind: "checks", checks: [failedCheck()] },
    });
    const harness = testRuntime({
      ...reader,
      checksFastPath: (pr) =>
        Number(pr.number) === 3
          ? failing.checksFastPath(pr)
          : reader.checksFastPath(pr),
    });
    const code = await main(
      ["--owner", "owner", "--repo", "repo", "--stack", "--pr", "2"],
      harness.runtime
    );
    expect(code).toBe(4);
    const verdicts = harness.stdout.map((line) => JSON.parse(line));
    expect(
      verdicts[0].rows.map((row: { context: { number: number } }) => row.context.number)
    ).toEqual([1, 2, 3]);
    expect(verdicts.at(-1)).toMatchObject({
      kind: "BLOCKER",
      blocker: { kind: "failing-checks", pr: { number: 3 } },
    });
  });

  it("shows help without touching the reader", async () => {
    const reader = fakeReader();
    const harness = testRuntime(reader);
    expect(await main(["--help"], harness.runtime)).toBe(0);
    expect(harness.stdout.join("")).toContain("JSON (NDJSON while polling)");
    expect(reader.calls).toEqual([]);
  });
});

describe("--timeout end-to-end deadline", () => {
  const never = <V>(): Promise<V> => new Promise<V>(() => {});
  const lines = (stdout: readonly string[]) =>
    stdout.map((line) => JSON.parse(line));

  it("times out while stack discovery is in flight", async () => {
    const harness = testRuntime({ ...fakeReader(), openPullRequests: never });
    const code = await main(
      ["--owner", "o", "--repo", "r", "--stack", "--pr", "1", "--timeout", "0.05"],
      harness.runtime
    );
    expect(code).toBe(5);
    expect(lines(harness.stdout)).toEqual([
      expect.objectContaining({
        kind: "TIMEOUT",
        mode: "stack",
        exitCode: 5,
        reason: { kind: "no-status" },
      }),
    ]);
  });

  it("times out while a status read is in flight", async () => {
    const harness = testRuntime({ ...fakeReader(), pullRequest: never });
    const code = await main(
      ["--owner", "o", "--repo", "r", "--pr", "1", "--status-only", "--timeout", "0.05"],
      harness.runtime
    );
    expect(code).toBe(5);
    expect(lines(harness.stdout)).toEqual([
      expect.objectContaining({ kind: "TIMEOUT", reason: { kind: "no-status" } }),
    ]);
  });

  it("keeps the pending reason when the deadline cuts a re-poll short", async () => {
    const pending = fakeReader({
      fastPath: { kind: "checks", checks: [pendingCheck()] },
    });
    let reads = 0;
    const harness = testRuntime({
      ...pending,
      pullRequest: (pr) => (++reads === 1 ? pending.pullRequest(pr) : never()),
    });
    const runtime = {
      ...harness.runtime,
      clock: { ...harness.runtime.clock, sleep: async () => {} },
    };
    const code = await main(
      ["--owner", "o", "--repo", "r", "--pr", "1", "--interval", "1", "--timeout", "0.05"],
      runtime
    );
    expect(code).toBe(5);
    const verdicts = lines(harness.stdout);
    expect(verdicts.map((verdict) => verdict.kind)).toEqual(["WAITING", "TIMEOUT"]);
    expect(verdicts[1].reason).toMatchObject({
      kind: "pending-checks",
      pending: [{ name: "ci" }],
    });
  });

  it("reports a READY observed after the deadline as TIMEOUT", async () => {
    let now = 0;
    const reader = fakeReader();
    const harness = testRuntime({
      ...reader,
      async pullRequest(pr) {
        now = 10;
        return reader.pullRequest(pr);
      },
    });
    const runtime = {
      ...harness.runtime,
      clock: { ...harness.runtime.clock, now: () => now },
    };
    const code = await main(
      ["--owner", "o", "--repo", "r", "--pr", "1", "--timeout", "5"],
      runtime
    );
    expect(code).toBe(5);
    expect(lines(harness.stdout)).toEqual([
      expect.objectContaining({ kind: "TIMEOUT", reason: { kind: "no-status" } }),
    ]);
  });

  it("keeps a prompt auth failure as a query blocker", async () => {
    const harness = testRuntime({
      ...fakeReader(),
      async pullRequest() {
        throw new WatcherQueryError({
          kind: "command-exit",
          retryable: false,
          code: 4,
          detail: "gh is not authenticated; run `gh auth login`",
        });
      },
    });
    const code = await main(
      ["--owner", "o", "--repo", "r", "--pr", "1", "--timeout", "5"],
      harness.runtime
    );
    expect(code).toBe(7);
    expect(lines(harness.stdout)).toEqual([
      expect.objectContaining({
        kind: "BLOCKER",
        blocker: expect.objectContaining({ kind: "status-query" }),
      }),
    ]);
  });

  it("does not immediately expire a timeout longer than a single timer", async () => {
    const reader = fakeReader();
    const harness = testRuntime({
      ...reader,
      async pullRequest(pr) {
        await Bun.sleep(10);
        return reader.pullRequest(pr);
      },
    });
    const code = await main(
      ["--owner", "o", "--repo", "r", "--pr", "1", "--timeout", "3000000"],
      harness.runtime
    );
    expect(code).toBe(0);
    expect(lines(harness.stdout)).toEqual([expect.objectContaining({ kind: "READY" })]);
  });

  it("aborts a slow gh subprocess and exits at the deadline", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-deadline-"));
    try {
      const calls = join(directory, "calls");
      writeFileSync(
        join(directory, "gh"),
        `#!/bin/sh\ntrap '' TERM\necho "$*" >> "${calls}"\nexec sleep 30\n`,
        { mode: 0o755 }
      );
      const started = performance.now();
      const child = spawnSync(
        join(import.meta.dir, "watch-pr"),
        ["--owner", "o", "--repo", "r", "--pr", "2", "--timeout", "0.3"],
        {
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
        }
      );
      const elapsed = (performance.now() - started) / 1_000;
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(5);
      expect(elapsed).toBeLessThan(3);
      expect(readFileSync(calls, "utf8")).toContain("pr view 2");
      expect(lines(child.stdout.trim().split("\n"))).toEqual([
        expect.objectContaining({ kind: "TIMEOUT", reason: { kind: "no-status" } }),
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("exits at the deadline when a gh wrapper's helper still holds its pipes", () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-pr-deadline-"));
    const helperPid = join(directory, "helper.pid");
    try {
      writeFileSync(
        join(directory, "gh"),
        `#!/bin/sh\nsleep 8 &\nprintf '%s\\n' "$!" > "$HELPER_PID_FILE"\nwait\n`,
        { mode: 0o755 }
      );
      const started = performance.now();
      const child = spawnSync(
        join(import.meta.dir, "watch-pr"),
        ["--owner", "o", "--repo", "r", "--pr", "2", "--timeout", "0.3"],
        {
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, HELPER_PID_FILE: helperPid },
        }
      );
      const elapsed = (performance.now() - started) / 1_000;
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(5);
      expect(readFileSync(helperPid, "utf8")).toMatch(/^\d+\n$/);
      expect(elapsed).toBeLessThan(3);
      expect(lines(child.stdout.trim().split("\n"))).toEqual([
        expect.objectContaining({ kind: "TIMEOUT", reason: { kind: "no-status" } }),
      ]);
    } finally {
      try {
        const pid = Number(readFileSync(helperPid, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
      } catch {}
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("--status-only is one pass", () => {
  it("prints a table with no checks for a repository without CI", async () => {
    const reader = fakeReader({
      fastPath: { kind: "unusable", exitCode: 1, stderr: "no checks reported on the 'feature' branch" },
    });
    const harness = testRuntime(reader);
    const code = await main(["--owner", "o", "--repo", "r", "--pr", "1", "--status-only"], harness.runtime);
    expect(code).toBe(0);
    expect(harness.stdout).toHaveLength(1);
    const verdict = JSON.parse(harness.stdout[0]);
    expect(verdict).toMatchObject({ kind: "STATUS", exitCode: 0 });
    expect(verdict.rows[0].ci.all).toEqual([]);
    const pretty = testRuntime(reader);
    expect(await main(["--owner", "o", "--repo", "r", "--pr", "1", "--status-only", "--pretty"], pretty.runtime)).toBe(0);
    expect(pretty.stdout.join("")).toContain("| [#1](https://github.com/o/r/pull/1) | no checks |");
  });

  it("ends at the first query failure instead of backing off", async () => {
    const harness = testRuntime({
      ...fakeReader(),
      async pullRequest() {
        throw new WatcherQueryError({
          kind: "command-exit",
          retryable: true,
          code: 1,
          detail: "error connecting to api.github.com",
        });
      },
    });
    const code = await main(["--owner", "o", "--repo", "r", "--pr", "1", "--status-only"], harness.runtime);
    expect(code).toBe(7);
    expect(harness.stdout.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        kind: "BLOCKER",
        blocker: expect.objectContaining({ kind: "status-query", failures: 1 }),
      }),
    ]);
  });
});
