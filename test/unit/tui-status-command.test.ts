import { test } from "node:test";
import { expect } from "expect";
import { asRecord } from "./strict.ts";
import { method } from "./gui-host.ts";

// The terminal plugin pulls in OpenTUI's and Solid's DOM-dependent types, which the test project does not compile. A
// computed specifier loads the module without type-checking its dependencies.
const TUI = "../../plugins/pstack/tui.ts";
const loaded: unknown = await import(TUI);
const plugin = asRecord(asRecord(loaded)["default"]);

interface Command {
  readonly run: () => Promise<void>;
}

function isCommand(value: unknown): value is Command {
  return typeof asRecord(value)["run"] === "function";
}

async function openStatus(
  own: Record<string, unknown> | undefined,
  sessionDirectory = "/work/dir",
) {
  const calls: unknown[][] = [];
  let command: Command | undefined;
  const permissions = { sync: () => Promise.resolve(), list: () => [] };
  const forms = { sync: () => Promise.resolve(), list: () => [] };
  const context = {
    location: own,
    keymap: {
      layer: (build: () => unknown) => {
        const commands = asRecord(build())["commands"];
        const first: unknown = Array.isArray(commands)
          ? commands[0]
          : undefined;
        if (isCommand(first)) command = first;
        return () => undefined;
      },
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_1" }) },
      toast: { show: () => undefined },
      format: { path: (value: string) => value },
      dialog: {
        select: () => Promise.resolve(undefined),
        alert: () => Promise.resolve(),
        clear: () => undefined,
      },
    },
    data: {
      listen: () => () => undefined,
      session: {
        invalidate: () => undefined,
        sync: () => Promise.resolve(),
        get: () => ({ title: "t", location: { directory: sessionDirectory } }),
        family: () => [],
        permission: permissions,
        form: forms,
      },
    },
    client: {
      rpc: () => ({
        status: (...args: unknown[]) => {
          calls.push(args);
          return Promise.resolve({ mode: null, run: null });
        },
      }),
    },
  };
  method(plugin, "setup")(context);
  await command?.run();
  return calls;
}

await test("the terminal status reads a workspace session at the terminal's workspace, not the directory's default", async () => {
  const calls = await openStatus({
    directory: "/work/dir",
    workspaceID: "wrk_1",
  });
  expect(calls).toHaveLength(1);
  expect(asRecord(calls[0]?.[1])["location"]).toEqual({
    directory: "/work/dir",
    workspaceID: "wrk_1",
  });
});

await test("a terminal outside any workspace reads a directory-only location", async () => {
  const calls = await openStatus({ directory: "/work/dir" });
  expect(asRecord(calls[0]?.[1])["location"]).toEqual({
    directory: "/work/dir",
  });
});

await test("a session in another directory than the terminal's workspace is not read at that workspace", async () => {
  const calls = await openStatus(
    { directory: "/other", workspaceID: "wrk_1" },
    "/work/dir",
  );
  expect(asRecord(calls[0]?.[1])["location"]).toEqual({
    directory: "/work/dir",
  });
});
