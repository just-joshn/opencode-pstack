import { test } from "node:test";
import { expect } from "expect";
import { ModeController, MODELS_ENTRY } from "../../plugins/pstack/src/mode.ts";
import type { Ctx } from "../../plugins/pstack/src/host-session.ts";
import { RunStore } from "../../plugins/pstack/src/run-state.ts";
import { fakeCtx, MemoryStorage } from "./fakes.ts";

function modeCtx(
  storage: MemoryStorage,
  onPut: (input: {
    sessionID: string;
    key: string;
    value: string;
  }) => Promise<void>,
): Ctx {
  const { ctx } = fakeCtx({ storage });
  Object.assign(ctx.session, {
    instructions: {
      entry: {
        put: onPut,
        remove: () => Promise.resolve(),
      },
    },
  });
  return ctx;
}

const sessionNotFound = (sessionID: string) =>
  Object.assign(new Error(`Session not found: ${sessionID}`), {
    _tag: "SessionNotFoundError",
    sessionID,
  });

function setupMode(
  onPut: (input: {
    sessionID: string;
    key: string;
    value: string;
  }) => Promise<void>,
) {
  const storage = new MemoryStorage();
  const store = new RunStore(storage);
  let models = "initial models";
  const mode = new ModeController(modeCtx(storage, onPut), {
    store,
    modelsText: () => Promise.resolve(models),
    onRunClosed: () => Promise.resolve(),
  });
  return {
    storage,
    store,
    mode,
    setModels: (next: string) => {
      models = next;
    },
  };
}

await test("refreshModelsEntries retains enrollment and surfaces actual errors on transient failures", async () => {
  const puts: { sessionID: string; value: string }[] = [];
  const transient = Object.assign(new Error("temporarily unavailable"), {
    _tag: "ServiceUnavailableError",
  });
  let failSkillSession = false;

  const { mode, setModels } = setupMode(({ sessionID, key, value }) => {
    expect(key).toBe(MODELS_ENTRY);
    if (sessionID === "ses_skill" && failSkillSession) throw transient;
    puts.push({ sessionID, value });
    return Promise.resolve();
  });

  await mode.ensureModelsEntry("ses_skill");
  await mode.ensureModelsEntry("ses_healthy");
  puts.length = 0;

  failSkillSession = true;
  setModels("v2 models");
  await expect(mode.refreshModelsEntries()).rejects.toBe(transient);
  expect(puts).toEqual([{ sessionID: "ses_healthy", value: "v2 models" }]);

  failSkillSession = false;
  puts.length = 0;
  setModels("v3 models");
  await mode.refreshModelsEntries();
  expect(
    puts.toSorted((a, b) => a.sessionID.localeCompare(b.sessionID)),
  ).toEqual([
    { sessionID: "ses_healthy", value: "v3 models" },
    { sessionID: "ses_skill", value: "v3 models" },
  ]);
});

await test("refreshModelsEntries unenrolls sessions confirmed SessionNotFoundError without failing", async () => {
  const puts: { sessionID: string; value: string }[] = [];
  let gone = false;

  const { mode, setModels } = setupMode(({ sessionID, value }) => {
    if (sessionID === "ses_gone" && gone) throw sessionNotFound(sessionID);
    puts.push({ sessionID, value });
    return Promise.resolve();
  });

  await mode.ensureModelsEntry("ses_gone");
  await mode.ensureModelsEntry("ses_alive");
  puts.length = 0;

  gone = true;
  setModels("v2 models");
  await mode.refreshModelsEntries();
  expect(puts).toEqual([{ sessionID: "ses_alive", value: "v2 models" }]);

  puts.length = 0;
  setModels("v3 models");
  await mode.refreshModelsEntries();
  expect(puts).toEqual([{ sessionID: "ses_alive", value: "v3 models" }]);
});

await test("refreshModelsEntries surfaces non-not-found failures for stored mode sessions and ignores SessionNotFoundError", async () => {
  const nonTagged = new Error("Session not found without tag");
  let failure: unknown = nonTagged;
  const { store, mode, setModels } = setupMode(({ sessionID }) => {
    if (sessionID === "ses_mode") throw failure;
    return Promise.resolve();
  });
  await store.putMode("ses_mode", { mode: "persistent" });
  setModels("v2 models");

  await expect(mode.refreshModelsEntries()).rejects.toBe(nonTagged);

  failure = sessionNotFound("ses_mode");
  await expect(mode.refreshModelsEntries()).resolves.toBeUndefined();
});

await test("refreshModelsEntries surfaces AggregateError when multiple sessions fail transiently and keeps all enrolled", async () => {
  const errA = Object.assign(new Error("timeout A"), {
    _tag: "ServiceUnavailableError",
  });
  const errB = new Error("network B");
  let fail = false;
  const puts: string[] = [];
  const { mode, setModels } = setupMode(({ sessionID }) => {
    if (fail && sessionID === "ses_a") throw errA;
    if (fail && sessionID === "ses_b") throw errB;
    puts.push(sessionID);
    return Promise.resolve();
  });

  await mode.ensureModelsEntry("ses_a");
  await mode.ensureModelsEntry("ses_b");
  puts.length = 0;

  fail = true;
  setModels("v2 models");
  const caught = await mode
    .refreshModelsEntries()
    .catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError))
    throw new Error("expected an AggregateError");
  expect(caught.errors).toEqual([errA, errB]);

  fail = false;
  setModels("v3 models");
  await mode.refreshModelsEntries();
  expect(puts).toEqual(["ses_a", "ses_b"]);
});

await test("a session given the role entry is still refreshed by the next process after a restart", async () => {
  const puts: { sessionID: string; value: string }[] = [];
  const before = setupMode(({ sessionID, value }) => {
    puts.push({ sessionID, value });
    return Promise.resolve();
  });
  await before.mode.ensureModelsEntry("ses_skill_only");
  expect(await before.store.getMode("ses_skill_only")).toBeUndefined();

  const after = new ModeController(
    modeCtx(before.storage, (input) => {
      puts.push({ sessionID: input.sessionID, value: input.value });
      return Promise.resolve();
    }),
    {
      store: new RunStore(before.storage),
      modelsText: () => Promise.resolve("v2 models"),
      onRunClosed: () => Promise.resolve(),
    },
  );
  puts.length = 0;
  await after.refreshModelsEntries();
  expect(puts).toEqual([{ sessionID: "ses_skill_only", value: "v2 models" }]);
});
