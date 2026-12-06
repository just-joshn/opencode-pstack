import { test } from "node:test";
import { expect } from "expect";
import {
  at,
  enablePersistentMode,
  eventually,
  startServer,
} from "./harness.ts";
import { asRecord } from "../unit/strict.ts";
import { FakeElement, host, load, method } from "../unit/gui-host.ts";

await test(
  "the GUI bundle OpenCode serves reads the pstack status of a session through the server it runs on",
  { timeout: 120_000 },
  async () => {
    const running = await startServer({ service: true });
    try {
      await eventually(async () =>
        (await running.client.plugin.list(at(running))).data.find(
          (entry) => entry.id === "pstack" && entry.state.status === "active",
        ),
      );
      const served = await running.client.plugin.gui({
        ...at(running),
        id: "pstack",
      });
      const session = await running.client.session.create({
        ...at(running),
        title: "gui",
      });
      await enablePersistentMode(running, session.id);
      await eventually(async () =>
        (
          await running.client.experimental.session.instructions.entry.list({
            sessionID: session.id,
          })
        ).find((item) => item.key === "pstack-mode"),
      );

      const { modules, settled } = host();
      const definition = load(served.data.code, modules);
      const added: unknown[] = [];
      method(
        definition,
        "setup",
      )({
        id: "pstack",
        t: (key: string) => key,
        appearance: { font: () => "monospace" },
        add: (...args: unknown[]) => {
          added.push(args[1]);
          return () => undefined;
        },
      });
      const root = method(
        asRecord(added[0]),
        "render",
      )({
        session: {
          id: session.id,
          location: { directory: running.project },
          server: {
            name: "private service",
            client: running.client,
            data: {
              on: () => () => undefined,
              session: {
                family: () => [session.id],
                missing: () => true,
                permission: { sync: () => Promise.resolve(), list: () => [] },
                form: { sync: () => Promise.resolve(), list: () => [] },
              },
            },
          },
        },
      });
      if (!(root instanceof FakeElement))
        throw new Error("render returned no node");
      await Promise.all(settled);
      const text = root.text();
      expect(text).toContain("Mode: persistent");
      expect(text).toContain(`private service · ${running.project}`);
      expect(text).toContain("No pstack run in this session");
      expect(text).toContain("Pending approvals (0)");
    } finally {
      await running.stop();
    }
  },
);
