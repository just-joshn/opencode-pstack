import { test } from "node:test";
import { expect } from "expect";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { gui } from "@opencode/plugin/gui/vite";
import { PACKAGE_ROOT } from "../paths.ts";
import { asRecord } from "./strict.ts";
import { FakeElement, host, isCallable, load, method } from "./gui-host.ts";

const BUNDLE = path.join(PACKAGE_ROOT, "bundle", "gui-experimental.cjs");

await test("the committed GUI bundle is what the preset builds from gui.ts", async () => {
  const result = await build({
    root: PACKAGE_ROOT,
    configFile: false,
    logLevel: "silent",
    plugins: gui({ entry: "gui.ts", outFile: "bundle/gui-experimental.cjs" }),
    build: { write: false },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const chunk = outputs
    .flatMap((entry) => ("output" in entry ? entry.output : []))
    .find((item) => item.type === "chunk");
  expect(chunk?.type === "chunk" ? chunk.code : undefined).toBe(
    await readFile(BUNDLE, "utf8"),
  );
});

await test("the status panel reads the mounted session's own server at its location and shows run, workers, verdicts and approvals", async () => {
  const { modules, settled, redraw } = host();
  const definition = load(await readFile(BUNDLE, "utf8"), modules);

  const added: { token: unknown; item: unknown }[] = [];
  const opened: unknown[] = [];
  const mounted = { id: "ses_main", directory: "/work/dir" };
  method(
    definition,
    "setup",
  )({
    id: "pstack",
    t: (key: string) => key,
    appearance: { font: () => "monospace" },
    sessions: { current: () => mounted },
    layout: { open: (...args: unknown[]) => opened.push(args) },
    add: (token: unknown, item: unknown) => {
      added.push({ token, item });
      return () => undefined;
    },
    client: {
      rpc: () => {
        throw new Error("the sidecar client must not be used");
      },
    },
  });
  expect(added.map((entry) => entry.token)).toEqual([
    "panel",
    "command",
    "menu",
  ]);

  const statusCalls: unknown[][] = [];
  const synced: string[] = [];
  const location = { directory: "/work/dir" };
  const session = {
    id: "ses_main",
    location,
    server: {
      name: "remote-box",
      client: {
        rpc: () => ({
          status: (...args: unknown[]) => {
            statusCalls.push(args);
            return Promise.resolve({
              mode: { mode: "persistent", runID: "run_1" },
              run: {
                id: "run_1",
                status: "active",
                goal: "ship the panel",
                predicate: "the panel renders",
                updated: Date.now(),
              },
              workers: [
                {
                  id: "ses_worker",
                  state: "running",
                  description: "build bundle",
                  agent: "poteto-agent",
                },
              ],
              automations: [],
              verdicts: [
                { result: "PASS", head: "abcdef123", evidence: "tests green" },
              ],
              collisions: {},
            });
          },
        }),
      },
      data: {
        on: () => () => undefined,
        session: {
          family: () => ["ses_main"],
          missing: (id: string) => id !== "ses_main",
          get: () => ({ location }),
          permission: {
            sync: (id: string) => {
              synced.push(id);
              return Promise.resolve();
            },
            list: (id: string) =>
              id === "ses_main"
                ? [
                    {
                      action: "bash",
                      resources: ["npm test"],
                      message: "run the tests",
                    },
                  ]
                : [],
          },
          form: { sync: () => Promise.resolve(), list: () => [] },
        },
      },
    },
  };

  const panel = asRecord(added[0]?.item);
  const props = { session };
  const root = method(panel, "render")(props);
  if (!(root instanceof FakeElement))
    throw new Error("render returned no node");
  expect(root.text()).toBe("loading");

  await Promise.all(settled);

  expect(statusCalls).toEqual([
    [{ sessionID: "ses_main" }, { location, signal: expect.anything() }],
  ]);
  expect(synced).toEqual(["ses_main", "ses_worker"]);
  const text = root.text();
  expect(text).toContain("remote-box · /work/dir");
  expect(text).toContain("Mode: persistent");
  expect(text).toContain("ship the panel");
  expect(text).toContain("running · build bundle");
  expect(text).toContain("PASS · abcdef1");
  expect(text).toContain("tests green");
  expect(text).toContain("permission · bash npm test");
  props.session = { ...session, location: { directory: "/new/worktree" } };
  redraw();
  expect(root.text()).toBe("loading");
  props.session = { ...session, id: "ses_next" };
  redraw();
  expect(root.text()).toBe("loading");
  props.session = {
    ...session,
    server: { ...session.server, client: { ...session.server.client } },
  };
  redraw();
  expect(root.text()).toBe("loading");

  const list = method(panel, "list");
  expect(list({ open: [] })).toEqual([]);
  expect(list({ open: ["status"] })).toHaveLength(1);

  const command = added[1]?.item;
  if (!isCallable(command)) throw new Error("command is not reactive");
  method(asRecord(command()), "run")();
  expect(opened).toEqual([["pstack:status", mounted]]);
});

await test("a failed status read shows the reason in the panel", async () => {
  const { modules, settled } = host();
  const definition = load(await readFile(BUNDLE, "utf8"), modules);
  const added: { item: unknown }[] = [];
  method(
    definition,
    "setup",
  )({
    id: "pstack",
    t: (key: string) => key,
    appearance: { font: () => "monospace" },
    add: (...args: unknown[]) => {
      added.push({ item: args[1] });
      return () => undefined;
    },
  });
  const session = {
    id: "ses_main",
    location: { directory: "/work/dir" },
    server: {
      name: "sidecar",
      client: {
        rpc: () => ({
          status: () => Promise.reject(new Error("RPC is unavailable")),
        }),
      },
      data: { on: () => () => undefined },
    },
  };
  const root = method(asRecord(added[0]?.item), "render")({ session });
  if (!(root instanceof FakeElement))
    throw new Error("render returned no node");
  await Promise.all(settled);
  expect(root.text()).toContain("pstack status unavailable");
  expect(root.text()).toContain("RPC is unavailable");
});

await test("a session without a location on its server reads nothing", async () => {
  const { modules, settled } = host();
  const definition = load(await readFile(BUNDLE, "utf8"), modules);
  const added: { item: unknown }[] = [];
  method(
    definition,
    "setup",
  )({
    id: "pstack",
    t: (key: string) => key,
    appearance: { font: () => "monospace" },
    add: (...args: unknown[]) => {
      added.push({ item: args[1] });
      return () => undefined;
    },
  });
  const session = {
    id: "ses_main",
    location: undefined,
    server: {
      name: "sidecar",
      client: {
        rpc: () => {
          throw new Error("no read without a location");
        },
      },
      data: { on: () => () => undefined },
    },
  };
  const root = method(asRecord(added[0]?.item), "render")({ session });
  if (!(root instanceof FakeElement))
    throw new Error("render returned no node");
  expect(root.text()).toBe("unavailable");
  expect(settled).toHaveLength(0);
});
