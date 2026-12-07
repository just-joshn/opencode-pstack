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
    title: "PASS · 0123456 · manual",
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

await test("queued tasks are listed and counted on the mode row, even with no current run", () => {
  const rows = statusRows(
    {
      ...status,
      mode: null,
      run: null,
      queued: [
        {
          runID: "run_q",
          inboxID: "msg_1",
          status: "queued",
          goal: "next task",
          created: NOW - 60_000,
        },
        { runID: "run_gone" },
      ],
    },
    NONE,
    NOW,
    HERE,
  );
  const groups = byCategory(rows);
  expect(groups["Run"]?.[0]).toMatchObject({
    title: "Mode: off",
    description: "2 queued",
  });
  expect(groups["Queued (2)"]?.[0]).toMatchObject({
    title: "queued · run_q",
    description: "next task",
    footer: "1m ago",
  });
  expect(groups["Queued (2)"]?.[0]?.detail).toContain("Inbox: msg_1");
  expect(groups["Queued (2)"]?.[1]?.title).toBe("queued · run_gone");
});

await test("a verdict says whether the verifier recorded it or the owner did, and whether it counts", () => {
  const [manual, verified] = statusRows(
    {
      ...status,
      verdicts: [
        { result: "PASS", head: "a".repeat(40), verifier: "ses_owner" },
        {
          result: "PASS",
          head: "a".repeat(40),
          verifier: "ses_v",
          origin: "verifier",
        },
      ],
    },
    NONE,
    NOW,
    HERE,
  ).filter((row) => row.category === "Verdicts (2)");
  expect(manual?.title).toBe("PASS · aaaaaaa · manual");
  expect(manual?.detail).toContain("Origin: recorded manually");
  expect(manual?.detail).toContain("Gate: does not count");
  expect(verified?.title).toBe("PASS · aaaaaaa");
  expect(verified?.detail).toContain("Origin: recorded by the verifier");
  expect(verified?.detail).toContain("Gate: counts");
});

await test("hosted verifiers with no current receipt are listed apart from verdicts", () => {
  const groups = byCategory(
    statusRows(
      {
        ...status,
        verifierFailures: ["ses_v on box: it holds no current receipt", 7],
      },
      NONE,
      NOW,
      HERE,
    ),
  );
  const rows = groups["Verifier receipts unavailable (1)"] ?? [];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.description).toBe(
    "ses_v on box: it holds no current receipt",
  );
  expect(groups["Verdicts (1)"]).toHaveLength(1);
});

await test("approvals say when remote workers are outside their scope", () => {
  const remote = {
    ...status,
    workers: [
      { id: "ses_h1", state: "running", host: { name: "box" } },
      { id: "ses_h2", state: "idle", host: { name: "box" } },
    ],
  };
  const none = byCategory(statusRows(remote, NONE, NOW, HERE))[
    "Pending approvals (0)"
  ];
  expect(none?.map((row) => row.title)).toEqual([
    "None",
    "Remote workers not checked",
  ]);
  expect(none?.[1]?.description).toBe("2 on other hosts");
  expect(none?.[1]?.detail).toContain("2 remote workers");
  expect(
    byCategory(statusRows(status, NONE, NOW, HERE))["Pending approvals (0)"],
  ).toHaveLength(1);
  expect(
    new Set(statusRows(remote, NONE, NOW, HERE).map((row) => row.value)).size,
  ).toBe(statusRows(remote, NONE, NOW, HERE).length);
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
