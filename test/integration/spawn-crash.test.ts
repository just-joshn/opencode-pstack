import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { expect } from "expect";
import {
  at,
  call,
  eventually,
  PACKAGE_ROOT,
  promptAndWait,
  pstackStatus,
  run,
  startServer,
} from "./harness.ts";

const haltBeforeSessionCreate = `
import { writeFile } from "node:fs/promises";
import base from ${JSON.stringify(path.join(PACKAGE_ROOT, "index.ts"))};

export default {
  ...base,
  setup(ctx) {
    return base.setup({
      ...ctx,
      session: {
        ...ctx.session,
        async create(input, options) {
          if (input.title === "crash before native child creation") {
            await writeFile(process.env.CRASH_MARKER, input.id);
            process.kill(process.pid, "SIGKILL");
          }
          return ctx.session.create(input, options);
        },
      },
    });
  },
};
`;

await test("restarting after a crash during spawn removes the pending worker's worktree", async () => {
  let server = await startServer({
    projectFiles: {
      ".opencode/plugins/crash-probe.js": haltBeforeSessionCreate,
    },
    config: { plugins: [] },
    env: (root) => ({ CRASH_MARKER: path.join(root, "spawn-marker") }),
  });
  try {
    const worktrees = () =>
      run(
        "git",
        ["worktree", "list", "--porcelain"],
        server.project,
        server.env,
      );
    const before = await worktrees();
    const { id: sessionID } = await server.client.session.create(at(server));
    await server.client.session.prompt({
      sessionID,
      text: call("pstack_spawn", {
        agent: "general",
        description: "crash before native child creation",
        worktree: true,
        prompt: "REPLY must-not-run",
      }),
    });
    const child = await eventually(async () =>
      readFile(path.join(server.root, "spawn-marker"), "utf8").catch(
        () => undefined,
      ),
    );
    expect(child).toMatch(/^ses_/);
    expect(await worktrees()).not.toBe(before);
    server = await server.restart();
    await promptAndWait(server, sessionID, "REPLY restarted");
    const state = await eventually(async () => {
      const status = await pstackStatus(server, sessionID);
      const worker = status.workers.find(({ id }) => id === child);
      return worker && worker.state !== "pending" ? worker.state : undefined;
    }, 10_000);
    expect(state).toBe("removed");
    expect(await worktrees()).toBe(before);
    await expect(
      server.client.session.get({ sessionID: child }),
    ).rejects.toMatchObject({
      _tag: "SessionNotFoundError",
    });
  } finally {
    await server.stop();
  }
});

const haltAfterWorktreeCreate = `
import { writeFile } from "node:fs/promises";
import base from ${JSON.stringify(path.join(PACKAGE_ROOT, "index.ts"))};

export default {
  ...base,
  setup(ctx) {
    return base.setup({
      ...ctx,
      worktree: {
        ...ctx.worktree,
        async create(input, options) {
          const created = await ctx.worktree.create(input, options);
          await writeFile(process.env.CRASH_MARKER, created.directory);
          process.kill(process.pid, "SIGKILL");
        },
      },
    });
  },
};
`;

await test("restarting after a crash right after the host created the worktree removes it, though no worker had been recorded with its directory", async () => {
  let server = await startServer({
    projectFiles: {
      ".opencode/plugins/crash-probe.js": haltAfterWorktreeCreate,
    },
    config: { plugins: [] },
    env: (root) => ({ CRASH_MARKER: path.join(root, "worktree-marker") }),
  });
  try {
    const worktrees = () =>
      run(
        "git",
        ["worktree", "list", "--porcelain"],
        server.project,
        server.env,
      );
    const before = await worktrees();
    const { id: sessionID } = await server.client.session.create(at(server));
    await server.client.session.prompt({
      sessionID,
      text: call("pstack_spawn", {
        agent: "general",
        description: "crash after worktree creation",
        worktree: true,
        prompt: "REPLY must-not-run",
      }),
    });
    const created = await eventually(async () =>
      readFile(path.join(server.root, "worktree-marker"), "utf8").catch(
        () => undefined,
      ),
    );
    expect(created).toMatch(/^\//);
    expect(await worktrees()).toContain(created);
    server = await server.restart();
    await promptAndWait(server, sessionID, "REPLY restarted");
    const state = await eventually(async () => {
      const status = await pstackStatus(server, sessionID);
      const [worker] = status.workers;
      return worker && worker.state !== "pending" ? worker.state : undefined;
    }, 10_000);
    expect(state).toBe("removed");
    expect(await worktrees()).toBe(before);
  } finally {
    await server.stop();
  }
});
