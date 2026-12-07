import { after, before, test } from "node:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "expect";
import {
  at,
  call,
  PACKAGE_ROOT,
  promptAndWait,
  promptAnswering,
  resultText,
  run,
  type Server,
  settle,
  startServer,
  toolCalls,
} from "./harness.ts";

const gh = `#!/usr/bin/env node
const fs = require("node:fs");
const fixture = process.env.PSTACK_MERGE_FIXTURE;
const { head, base } = JSON.parse(fs.readFileSync(fixture, "utf8"));
const endpoint = process.argv[7];
const method = process.argv[6];
fs.appendFileSync(fixture + ".log", JSON.stringify(process.argv.slice(2)) + "\\n");
let response;
if (method === "GET" && endpoint === "repos/example/fixture/pulls/8") {
  response = {
    number: 8, state: "open", merged: false, draft: false,
    mergeable: true, mergeable_state: "clean",
    head: { sha: head }, base: { ref: "main", repo: { full_name: "example/fixture" } },
    user: { id: 11 },
  };
} else if (method === "POST" && endpoint === "repos/example/fixture/pulls/8/reviews") {
  const body = process.argv.find((arg) => arg.startsWith("body=")).slice(5);
  if (!process.argv.includes("commit_id=" + head)) process.exit(1);
  response = { id: 123, commit_id: head, user: { id: 22 }, body, state: "COMMENTED" };
  fs.writeFileSync(fixture + ".review", JSON.stringify(response));
} else if (method === "GET" && endpoint === "repos/example/fixture/pulls/8/reviews/123") {
  response = JSON.parse(fs.readFileSync(fixture + ".review", "utf8"));
} else if (method === "GET" && endpoint === "repos/example/fixture/git/ref/heads/main") {
  response = { object: { sha: base } };
} else process.exit(1);
console.log(JSON.stringify(response));
`;

let server: Server;
let host: Server;
let stop: (() => Promise<void>) | undefined;
let stopHost: (() => Promise<void>) | undefined;
let head: string;
let fixture: string;
const base = "b".repeat(40);

before(async () => {
  host = await startServer({
    projectFiles: { gh },
    config: {
      permissions: [{ action: "pstack_review", resource: "*", effect: "ask" }],
    },
    env: (root) => ({
      PATH: `${path.join(root, "project")}${path.delimiter}${process.env["PATH"] ?? ""}`,
      PSTACK_MERGE_FIXTURE: path.join(root, "forge.json"),
    }),
  });
  stopHost = host.stop;
  await chmod(path.join(host.project, "gh"), 0o755);
  const remote = path.join(host.root, "shared.git");
  const git = (...args: string[]) => run("git", args, host.project, host.env);
  await git("init", "--bare", "--initial-branch=main", remote);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  head = await git("rev-parse", "HEAD");
  fixture = path.join(host.root, "forge.json");
  server = await startServer({
    clone: remote,
    plugin: {
      package: PACKAGE_ROOT,
      options: {
        hosts: [
          {
            name: "verifier",
            url: host.baseUrl,
            directory: host.project,
            headers: {
              authorization: `Basic ${btoa(`opencode:${host.password}`)}`,
            },
          },
        ],
      },
    },
    env: () => ({
      PATH: `${host.project}${path.delimiter}${process.env["PATH"] ?? ""}`,
      PSTACK_MERGE_FIXTURE: fixture,
    }),
  });
  stop = server.stop;
  await writeFile(`${fixture}.log`, "");
});

after(async () => Promise.all([stop?.(), stopHost?.()]));

await test("Shipping checks the hosted review and both refs, and never requests a merge", async () => {
  const { id: owner } = await server.client.session.create(at(server));
  const target = {
    forge: "github",
    repository: "example/fixture",
    pullRequest: 8,
    baseRef: "main",
    baseHead: base,
  };
  const ownerCall = async (input: Record<string, unknown>) => {
    await promptAndWait(server, owner, call("pstack_run", input));
    const result = (await toolCalls(server, owner, "pstack_run")).at(-1);
    if (!result) throw new Error("Expected a run tool result.");
    return resultText(result);
  };
  await ownerCall({
    action: "start",
    playbook: "playbooks/autopilot-stack.md",
    verify: { head, check: "git rev-parse HEAD", target },
  });
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    "Only Shipping and Autopilot-full check merge readiness",
  );
  expect(
    await ownerCall({ action: "update", playbook: "playbooks/shipping.md" }),
  ).toContain("cannot change");
  await ownerCall({ action: "stop" });
  await ownerCall({
    action: "start",
    playbook: "playbooks/shipping.md",
  });
  expect(
    await ownerCall({ action: "complete", reason: "Done by assertion" }),
  ).toContain("requires independent verification before completion");
  await ownerCall({
    action: "update",
    verify: { head, check: "git rev-parse HEAD", target },
  });
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    "Shipping requires verification on a separate host",
  );
  await ownerCall({
    action: "update",
    verify: { head, check: "git rev-parse HEAD", target, remote: true },
  });
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    "needs an independent passing GitHub review",
  );
  expect(await readFile(`${fixture}.log`, "utf8")).toBe("");

  await promptAndWait(
    server,
    owner,
    call("pstack_spawn", {
      agent: "general",
      description: "GitHub verifier",
      verifier: true,
      host: "verifier",
      ref: "main",
      sha: head,
      model: "scripted/tiered#high",
      prompt: call("shell", { command: "git rev-parse HEAD" }),
    }),
  );
  const [spawn] = await toolCalls(server, owner, "pstack_spawn");
  const verifier = spawn?.state.metadata?.["sessionID"];
  if (typeof verifier !== "string")
    throw new Error("Expected a verifier session ID.");
  await settle(host, [verifier]);
  const [check] = await toolCalls(host, verifier, "shell");
  if (!check) throw new Error("Expected a verifier shell check.");
  await writeFile(fixture, JSON.stringify({ head, base }));
  const submit = (result: "PASS" | "FAIL", decision: "once" | "reject") =>
    promptAnswering(
      host,
      verifier,
      call("pstack_run", {
        action: "verdict",
        head,
        patch: "fixture patch",
        result,
        evidence: check.id,
        review: "Observed result",
      }),
      () => decision,
    );
  await submit("PASS", "once");
  expect(
    (await toolCalls(host, verifier, "pstack_run")).at(-1)?.state.status,
  ).toBe("completed");
  const beforeFailure = await readFile(`${fixture}.log`, "utf8");
  const refused = await submit("FAIL", "reject");
  expect(refused.map(({ action }) => action)).toContain("pstack_review");
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    "A verifier reported FAIL",
  );
  expect(await readFile(`${fixture}.log`, "utf8")).toBe(beforeFailure);
  await submit("PASS", "once");
  const published = await readFile(`${fixture}.log`, "utf8");
  expect(published).toContain(`"commit_id=${head}"`);
  await ownerCall({
    action: "update",
    verify: {
      head,
      check: "git rev-parse HEAD",
      target: { ...target, baseHead: "e".repeat(40) },
      remote: true,
    },
  });
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    "needs an independent passing GitHub review",
  );
  expect(await readFile(`${fixture}.log`, "utf8")).toBe(published);
  await ownerCall({
    action: "update",
    verify: { head, check: "git rev-parse HEAD", target, remote: true },
  });
  await writeFile(fixture, JSON.stringify({ head, base: "e".repeat(40) }));
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    "The base branch moved since verification.",
  );
  await writeFile(fixture, JSON.stringify({ head, base }));
  expect(await ownerCall({ action: "merge-ready" })).toContain(
    `Merge-ready for operator handoff: example/fixture#8 at ${head} into main at ${base}. No merge was requested.`,
  );
  const checked = await readFile(`${fixture}.log`, "utf8");
  expect(await ownerCall({ action: "merge" })).toContain(
    "GitHub cannot pin the verified base on the write.",
  );
  expect(await readFile(`${fixture}.log`, "utf8")).toBe(checked);
  expect(checked).not.toContain('"PUT"');
});
