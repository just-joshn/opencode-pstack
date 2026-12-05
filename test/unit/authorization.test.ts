import { test } from "node:test";
import { expect } from "expect";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Authorization,
  BLINDING_READ_ACTIONS,
  type PermissionEvaluation,
  UNCHECKED_WRITE_ACTIONS,
} from "../../plugins/pstack/src/authorization.ts";
import {
  RELEASE_ACTION,
  RunStore,
  type RunStatus,
} from "../../plugins/pstack/src/run-state.ts";
import { decide, setupWorkerRun } from "./authorization-fixtures.ts";
import { fakeCtx, MemoryStorage } from "./fakes.ts";

async function setup(status: RunStatus = "active") {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const run = await setupWorkerRun(store, status);
  const { ctx } = fakeCtx({
    storage,
    sessions: [
      { id: "ses_owner" },
      { id: "ses_worker", parentID: "ses_owner" },
      { id: "ses_child", parentID: "ses_worker" },
      { id: "ses_plain" },
    ],
  });
  return { authorization: new Authorization(ctx, store), store, run };
}

await test("a release always asks the operator, whatever the rules say, and a worker cannot ask for one", async () => {
  const { authorization } = await setup();
  expect(
    (await decide(authorization, "ses_owner", RELEASE_ACTION, "allow")).effect,
  ).toBe("ask");
  expect(
    (await decide(authorization, "ses_plain", RELEASE_ACTION, "allow")).effect,
  ).toBe("ask");
  for (const sessionID of ["ses_worker", "ses_child"]) {
    const result = await decide(
      authorization,
      sessionID,
      RELEASE_ACTION,
      "allow",
    );
    expect(result.effect).toBe("deny");
    expect(result.message).toContain("cannot ask the operator for a release");
  }
});

await test("a worker never shows the operator a question; the owner and unrelated sessions keep their rules", async () => {
  const { authorization } = await setup();
  expect(
    await decide(authorization, "ses_worker", "question", "ask"),
  ).toMatchObject({ effect: "deny" });
  expect(
    await decide(authorization, "ses_child", "question", "ask"),
  ).toMatchObject({ effect: "deny" });
  expect(
    await decide(authorization, "ses_owner", "question", "ask"),
  ).toMatchObject({ effect: "ask" });
  expect(
    await decide(authorization, "ses_plain", "question", "ask"),
  ).toMatchObject({ effect: "ask" });
});

for (const status of ["held", "stopped"] as const)
  await test(`a ${status} run's workers may only read and report; its owner is unrestricted`, async () => {
    const { authorization, run } = await setup(status);
    for (const action of [
      "edit",
      "shell",
      "subagent",
      "pstack_spawn",
      "execute",
      "generate_image",
      "github_create_pull_request",
    ]) {
      const result = await decide(authorization, "ses_worker", action);
      expect(result.effect).toBe("deny");
      expect(result.message).toBe(
        `pstack run ${run.id} is ${status}: zero writes until the operator releases it. Report where you stand and keep your brief.`,
      );
    }
    for (const action of [
      "read",
      "glob",
      "grep",
      "skill",
      "todowrite",
      "pstack_run",
    ])
      expect((await decide(authorization, "ses_worker", action)).effect).toBe(
        "allow",
      );
    for (const action of ["edit", "shell", "pstack_spawn"])
      expect((await decide(authorization, "ses_owner", action)).effect).toBe(
        "allow",
      );
  });

await test("an active or paused run leaves every worker rule alone, and a session outside any run is untouched", async () => {
  for (const status of ["active", "paused", "blocked"] as const) {
    const { authorization } = await setup(status);
    expect((await decide(authorization, "ses_worker", "edit")).effect).toBe(
      "allow",
    );
    expect(
      (await decide(authorization, "ses_worker", "shell", "ask")).effect,
    ).toBe("ask");
  }
  const { authorization } = await setup("held");
  expect((await decide(authorization, "ses_plain", "edit")).effect).toBe(
    "allow",
  );
});

await test("a hold reaches a worker whose run was cached as active", async () => {
  const { authorization, store, run } = await setup("active");
  expect((await decide(authorization, "ses_worker", "edit")).effect).toBe(
    "allow",
  );
  await store.updateRun(run.id, (current) => ({ ...current, status: "held" }));
  expect((await decide(authorization, "ses_worker", "edit")).effect).toBe(
    "deny",
  );
});

await test("held workers cannot use unchecked write tools and read-only judges cannot read other sessions", async () => {
  const held = await setup("held");
  for (const tool of UNCHECKED_WRITE_ACTIONS)
    await expect(
      held.authorization.checkTool("ses_worker", tool, {}),
    ).rejects.toThrow("zero writes");
  await expect(
    held.authorization.checkTool("ses_owner", "opencode_worktree_create", {}),
  ).resolves.toBeUndefined();

  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  const { ctx } = fakeCtx({
    storage,
    sessions: [
      { id: "ses_owner" },
      {
        id: "ses_judge",
        parentID: "ses_owner",
        metadata: { pstack: { parentID: "ses_owner", readOnly: true } },
      },
    ],
  });
  const auth = new Authorization(ctx, store);
  for (const tool of [...UNCHECKED_WRITE_ACTIONS, ...BLINDING_READ_ACTIONS])
    await expect(auth.checkTool("ses_judge", tool, {})).rejects.toThrow(
      "read-only",
    );
});

await test("tools requiring a worker boundary fail closed when the session lookup fails", async () => {
  const { ctx } = fakeCtx({});
  const failure = new Error("session service unavailable");
  ctx.session.get = () => {
    throw failure;
  };
  const authorization = new Authorization(ctx, new RunStore(ctx.storage));
  for (const tool of [
    "shell",
    "cd",
    "automation_create",
    "opencode_session_read",
  ])
    await expect(
      authorization.checkTool("ses_worker", tool, { workdir: "/tmp" }),
    ).rejects.toBe(failure);
  await expect(
    authorization.checkTool("ses_worker", "read", {}),
  ).resolves.toBeUndefined();
});

await test("checkout fence blocks symlink edit escapes, remote machine paths, and cd outside the worker worktree", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "pstack-auth-")),
  );
  const worktree = path.join(root, "wt");
  const outside = path.join(root, "outside");
  try {
    await mkdir(worktree, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "nope\n");
    await symlink(
      path.join(outside, "secret.txt"),
      path.join(worktree, "escape.txt"),
    );
    const storage = new MemoryStorage();
    const store = new RunStore(storage);
    const { ctx } = fakeCtx({
      storage,
      sessions: [
        {
          id: "ses_placed",
          location: { directory: worktree },
          metadata: {
            pstack: {
              parentID: "ses_owner",
              directory: worktree,
              readOnly: false,
            },
          },
        },
      ],
    });
    const auth = new Authorization(ctx, store);
    const symlinkEdit: PermissionEvaluation = {
      sessionID: "ses_placed",
      action: "edit",
      resources: [path.join(worktree, "escape.txt")],
      effect: "allow",
    };
    await auth.evaluate(symlinkEdit);
    expect(symlinkEdit.effect).toBe("deny");

    const machineEdit: PermissionEvaluation = {
      sessionID: "ses_placed",
      action: "edit",
      resources: ["gpu:/etc/hosts"],
      effect: "allow",
    };
    await auth.evaluate(machineEdit);
    expect(machineEdit.effect).toBe("deny");

    await expect(
      auth.checkTool("ses_placed", "cd", { path: outside }),
    ).rejects.toThrow("own checkout");
    await expect(
      auth.checkTool("ses_placed", "cd", { path: worktree }),
    ).resolves.toBeUndefined();
    await expect(
      auth.checkTool("ses_placed", "shell", { workdir: "gpu:/tmp" }),
    ).rejects.toThrow("own checkout");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("evaluate and isWorker fail closed when session lookup fails with a transient error", async () => {
  const { ctx } = fakeCtx({});
  const failure = new Error("session service unavailable");
  ctx.session.get = () => {
    throw failure;
  };
  const auth = new Authorization(ctx, new RunStore(ctx.storage));
  const event: PermissionEvaluation = {
    sessionID: "ses_worker",
    action: "edit",
    resources: ["README.md"],
    effect: "allow",
  };
  await expect(auth.evaluate(event)).rejects.toBe(failure);
  await expect(auth.isWorker("ses_worker")).rejects.toBe(failure);
});
