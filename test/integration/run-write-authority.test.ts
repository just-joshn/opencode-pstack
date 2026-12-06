import {
  after as afterAll,
  before as beforeAll,
  test,
  describe,
} from "node:test";
import { expect } from "expect";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { at, eventually, type Server, startServer } from "./harness.ts";
import { REPO_ROOT } from "../paths.ts";

const object = <const P extends Record<string, { readonly type: string }>>(
  properties: P,
) =>
  ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  }) as const;
const text = { type: "string" } as const;
const count = { type: "number" } as const;

const contract = {
  id: "run-write-authority-probe",
  methods: {
    create: {
      input: object({}),
      output: object({ runID: text, revision: count }),
    },
    bump: { input: object({ runID: text }), output: object({ round: count }) },
    guarded: {
      input: object({ runID: text, revision: count }),
      output: object({ accepted: { type: "boolean" } }),
    },
    read: { input: object({ runID: text }), output: object({ round: count }) },
  },
  events: {},
} as const;
const probe = Rpc.define(contract);
const decodeRun = Schema.decodeUnknownSync(
  Schema.Struct({ runID: Schema.String, revision: Schema.Number }),
);
const decodeAccepted = Schema.decodeUnknownSync(
  Schema.Struct({ accepted: Schema.Boolean }),
);
const decodeRound = Schema.decodeUnknownSync(
  Schema.Struct({ round: Schema.Number }),
);

const runState = path.join(REPO_ROOT, "plugins/pstack/src/run-state.ts");

// Each location evaluates its own copy of run-state.ts (the query string stands in for a reload), over the plugin's one
// shared storage. The storage holds a read until the other location has also read, so both updates decide on the same
// revision unless the copies share a writer.
const plugin = `
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
const contract = ${JSON.stringify(contract)};
export default {
  id: contract.id,
  async setup(ctx) {
    const { RunStore } = await import(${JSON.stringify(runState)} + "?location=" + encodeURIComponent(ctx.location.directory));
    const gate = join(ctx.location.project.canonical, "gate");
    await mkdir(gate, { recursive: true });
    const self = ctx.location.directory.endsWith("sibling") ? "sibling" : "main";
    const peer = self === "main" ? "sibling" : "main";
    const storage = {
      get: async (key) => {
        const value = await ctx.storage.get(key);
        if (/^run:[^:]+$/.test(key)) {
          const runGate = join(gate, key.slice(4));
          await mkdir(runGate, { recursive: true });
          await writeFile(join(runGate, self), "read");
          const seen = () => access(join(runGate, peer)).then(() => true, () => false);
          for (let attempt = 0; attempt < 25 && !(await seen()); attempt++)
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return value;
      },
      set: (key, value) => ctx.storage.set(key, value),
      remove: (key) => ctx.storage.remove(key),
      scan: (options) => ctx.storage.scan(options),
    };
    const store = new RunStore(storage);
    await ctx.rpc.register(contract, {
      create: async () => {
        const run = await store.createRun("ses_owner");
        return { runID: run.id, revision: run.updated };
      },
      bump: async ({ runID }) => {
        const next = await store.updateRun(runID, (run) => ({
          ...run,
          wake: { ...run.wake, round: run.wake.round + 1 },
        }));
        return { round: next.wake.round };
      },
      guarded: async ({ runID, revision }) => {
        const next = await store.updateRun(runID, (run) => ({
          ...run,
          wake: { ...run.wake, round: run.wake.round + 1 },
        }), { updated: revision, status: "active" });
        return { accepted: next !== undefined };
      },
      read: async ({ runID }) => ({ round: (await store.getRun(runID)).wake.round }),
    });
  },
};
`;

let server: Server;
let sibling: string;

await describe("run write authority", async () => {
  beforeAll(
    async () => {
      server = await startServer({
        projectFiles: {
          ".opencode/plugins/run-write-authority-probe.js": plugin,
        },
      });
      sibling = path.join(server.project, "sibling");
      await mkdir(sibling);
    },
    { timeout: 120_000 },
  );

  afterAll(async () => {
    await server.stop();
  });

  await test(
    "two locations updating one run through separately evaluated modules both land",
    { timeout: 120_000 },
    async () => {
      const locations = [server.project, sibling];
      for (const directory of locations)
        await eventually(async () => {
          const active = (
            await server.client.plugin.list(at(server, directory))
          ).data;
          return active.some(
            (entry) =>
              entry.id === "run-write-authority-probe" &&
              entry.state.status === "active",
          )
            ? true
            : undefined;
        });
      const client = server.client.rpc(probe);
      const { runID } = decodeRun(
        await client.create({}, at(server, server.project)),
      );
      const rounds = await Promise.all(
        locations.map(async (directory) =>
          decodeRound(await client.bump({ runID }, at(server, directory))),
        ),
      );
      expect(rounds.map((entry) => entry.round).sort()).toEqual([1, 2]);
      expect(
        decodeRound(await client.read({ runID }, at(server, server.project)))
          .round,
      ).toBe(2);

      const guarded = decodeRun(
        await client.create({}, at(server, server.project)),
      );
      const competing = await Promise.all(
        locations.map(async (directory) =>
          decodeAccepted(await client.guarded(guarded, at(server, directory))),
        ),
      );
      expect(competing.filter((entry) => entry.accepted)).toHaveLength(1);
      expect(
        decodeRound(
          await client.read(
            { runID: guarded.runID },
            at(server, server.project),
          ),
        ).round,
      ).toBe(1);
    },
  );
});
