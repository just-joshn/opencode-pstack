import { test } from "node:test";
import { expect } from "expect";
import {
  type Approvals,
  failureRow,
  statusRows,
  workerSessionIDs,
} from "../../plugins/pstack/src/tui-status.ts";

const NOW = 1_000_000;
const HERE = "~/repo";
const NONE: Approvals = { ok: true, items: [] };

const status = {
  mode: { mode: "persistent", runID: "run_1", revision: "r", updated: 1 },
  run: {
    id: "run_1",
    sessionID: "ses_1",
    status: "active",
    goal: "Ship the\nstatus view",
    predicate: "tests pass",
    phase: "build",
    checkpoint: "abc123",
    wake: { idle: true, round: 2 },
    updated: NOW - 90_000,
  },
  workers: [
    {
      id: "ses_w1",
      description: "write the patch",
      agent: "poteto-agent",
      model: "anthropic/claude",
      state: "running",
      placement: "worktree",
      branch: "pstack/w1",
      updated: NOW - 5_000,
    },
    "not a worker",
    { state: "idle" },
  ],
  automations: [
    { id: "aut_1", purpose: "babysit", state: "armed", trigger: "timer" },
  ],
  verdicts: [
    {
      id: "v1",
      result: "PASS",
      head: "0123456789abcdef",
      patch: "p",
      verifier: "ses_v",
      evidence: "ran npm test, 12 passed",
      created: NOW - 3_600_000,
    },
  ],
  collisions: {},
};

const byCategory = (rows: ReturnType<typeof statusRows>) =>
  Object.groupBy(rows, (row) => row.category);

await test("a run shows its mode, status, progress, workers, verdicts and automations", () => {
  const groups = byCategory(statusRows(status, NONE, NOW, HERE));
  expect(Object.keys(groups)).toEqual([
    "Run",
    "Workers (2)",
    "Verdicts (1)",
    "Automations (1)",
    "Pending approvals (0)",
  ]);
  const run = groups["Run"] ?? [];
  expect(run.map((row) => row.title)).toEqual([
    "Mode: persistent",
    "Run · active",
    "Done when",
    "Progress",
    "Location",
  ]);
  expect(run[1]).toMatchObject({
    description: "Ship the status view",
    footer: "2m ago",
  });
  expect(run[1]?.detail).toContain("Run: run_1");
  expect(run[1]?.detail).toContain("Wake: idle continuation armed, round 2");
  expect(run[3]?.description).toBe("build — abc123");
  expect(run[4]).toMatchObject({ title: "Location", description: HERE });
  expect(groups["Workers (2)"]?.[0]).toMatchObject({
    title: "running · write the patch",
    description: "poteto-agent · pstack/w1",
    footer: "5s ago",
  });
  expect(groups["Verdicts (1)"]?.[0]).toMatchObject({
    title: "PASS · 0123456",
    description: "ran npm test, 12 passed",
    footer: "1h ago",
  });
  expect(groups["Automations (1)"]?.[0]?.title).toBe("armed · babysit");
});

await test("row values are unique so the dialog can map a pick to its detail", () => {
  const rows = statusRows(status, NONE, NOW, HERE);
  expect(new Set(rows.map((row) => row.value)).size).toBe(rows.length);
});

await test("a session without a run says so and hides the empty sections", () => {
  const rows = statusRows(
    {
      ...status,
      mode: null,
      run: null,
      workers: [],
      verdicts: [],
      automations: [],
    },
    NONE,
    NOW,
    HERE,
  );
  expect(rows.map((row) => row.title)).toEqual([
    "Mode: off",
    "No pstack run in this session",
    "Location",
    "None",
  ]);
});

await test("a run with no workers says so", () => {
  const rows = statusRows({ ...status, workers: [] }, NONE, NOW, HERE);
  expect(rows.map((row) => row.title)).toContain("No workers recorded");
});

await test("pending approvals and an unreadable approvals read are shown", () => {
  const approvals = statusRows(
    status,
    {
      ok: true,
      items: [
        {
          sessionID: "ses_w1",
          kind: "permission",
          title: "edit src/a.ts",
          detail: "Action: edit",
        },
      ],
    },
    NOW,
    HERE,
  );
  expect(byCategory(approvals)["Pending approvals (1)"]?.[0]).toMatchObject({
    title: "permission · edit src/a.ts",
    detail: "Action: edit",
  });
  expect(Object.keys(byCategory(approvals)).slice(0, 2)).toEqual([
    "Run",
    "Pending approvals (1)",
  ]);
  const failed = statusRows(
    status,
    { ok: false, reason: "offline" },
    NOW,
    HERE,
  );
  expect(byCategory(failed)["Pending approvals"]?.[0]).toMatchObject({
    title: "Approvals unavailable",
    description: "offline",
  });
});

await test("an unexpected result is reported instead of read", () => {
  expect(statusRows(null, NONE, NOW, HERE).map((row) => row.title)).toEqual([
    "Unreadable pstack status",
  ]);
  expect(workerSessionIDs(null)).toEqual([]);
});

await test("only local workers contribute to this client's permission and form reads", () => {
  expect(workerSessionIDs(status)).toEqual(["ses_w1"]);
  expect(
    workerSessionIDs({
      ...status,
      workers: [
        { id: "ses_local" },
        { id: "ses_hosted", host: { name: "box" } },
      ],
    }),
  ).toEqual(["ses_local"]);
});

await test("a failed read becomes one row with the reason", () => {
  expect(failureRow("RPC is unavailable")).toMatchObject({
    title: "pstack status unavailable",
    description: "RPC is unavailable",
    detail: "RPC is unavailable",
  });
});

await test("long text is cut to one line in the list and kept in the detail", () => {
  const long = "word ".repeat(60);
  const [, run] = statusRows(
    { ...status, run: { ...status.run, goal: long } },
    NONE,
    NOW,
    HERE,
  );
  expect(run?.description?.length).toBeLessThanOrEqual(90);
  expect(run?.description?.endsWith("…")).toBe(true);
  expect(run?.detail).toContain(long.trim());
});
