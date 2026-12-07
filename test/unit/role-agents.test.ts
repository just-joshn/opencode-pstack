import { test } from "node:test";
import { expect } from "expect";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AbsolutePath, Model, Provider } from "@opencode/schema";
import { parseRoleFile } from "../../plugins/pstack/src/models.ts";
import {
  computeVariants,
  RoleAgents,
  variantID,
} from "../../plugins/pstack/src/role-agents.ts";
import type { Ctx } from "../../plugins/pstack/src/host-session.ts";
import { fakeCtx } from "./fakes.ts";

type ModelInfo = Awaited<ReturnType<Ctx["model"]["list"]>>["data"][number];

const LADDER = ["low", "medium", "high", "xhigh"];

function info(
  providerID: string,
  id: string,
  variants: readonly string[],
  fastOf?: string,
): ModelInfo {
  return {
    ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
    variants: variants.map((variant) => ({
      id: Model.VariantID.make(variant),
    })),
    ...(fastOf === undefined
      ? {}
      : {
          experimental: {
            speed: { base: Model.ID.make(fastOf), id: "fast", faster: true },
          },
        }),
  };
}

const MODELS = [
  info("anthropic", "claude-opus-5-5", LADDER),
  info("anthropic", "claude-opus-5-5-fast", LADDER, "claude-opus-5-5"),
  info("anthropic", "claude-fable-5-2", LADDER),
  info("google", "gemini-4-neon", LADDER),
];

const emptyRoleFile = parseRoleFile("", "/nowhere/models.json", false);
const modelList = (data: ModelInfo[]) => ({
  location: { directory: AbsolutePath.make("/workspace") },
  data,
});

const roleFileOf = (roles: Record<string, unknown>) =>
  parseRoleFile(
    JSON.stringify({ defaults: 3, budget: "medium", roles }),
    "/nowhere/models.json",
  );

async function withConfigDirectory<T>(
  files: Record<string, string>,
  body: () => Promise<T>,
) {
  const configDirectory = await mkdtemp(path.join(tmpdir(), "pstack-roles-"));
  const previous = process.env["OPENCODE_CONFIG_DIR"];
  process.env["OPENCODE_CONFIG_DIR"] = configDirectory;
  try {
    for (const [relative, content] of Object.entries(files)) {
      const file = path.join(configDirectory, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    return await body();
  } finally {
    if (previous === undefined) delete process.env["OPENCODE_CONFIG_DIR"];
    else process.env["OPENCODE_CONFIG_DIR"] = previous;
    await rm(configDirectory, { recursive: true, force: true });
  }
}

await test("variant IDs name the base, the role slug, and the seat or effort", () => {
  expect(variantID("poteto-agent", "bug-fix")).toBe("poteto-agent-bug-fix");
  expect(variantID("poteto-agent", "bug-fix", { effort: "high" })).toBe(
    "poteto-agent-bug-fix-high",
  );
  expect(variantID("general", "feature, refactoring")).toBe(
    "general-feature-refactoring",
  );
  expect(variantID("general", "arena runners")).toBe("general-arena-runners-1");
  expect(variantID("general", "arena runners", { seat: 3 })).toBe(
    "general-arena-runners-3",
  );
});

await test("computeVariants derives a model-pinned variant per role, effort and seat from the catalog", async () => {
  const variants = await computeVariants(fakeCtx({}).ctx, {
    roleFile: emptyRoleFile,
    models: modelList(MODELS),
  });
  const byID = new Map(variants.map((variant) => [variant.id, variant]));

  expect(byID.get("poteto-agent-bug-fix")).toMatchObject({
    base: "poteto-agent",
    role: "bug-fix",
    model: {
      providerID: "anthropic",
      id: "claude-opus-5-5-fast",
      variant: "xhigh",
    },
  });
  expect(byID.get("general-bug-fix-low")).toMatchObject({
    base: "general",
    effort: "low",
    model: { providerID: "anthropic", variant: "low" },
  });
  expect(byID.get("poteto-agent-arena-runners-1")?.model).toMatchObject({
    id: "claude-fable-5-2",
    variant: "high",
  });
  expect(byID.get("poteto-agent-arena-runners-2")?.model).toMatchObject({
    id: "claude-opus-5-5-fast",
    variant: "high",
  });
  expect(byID.get("poteto-agent-arena-runners-3")?.model).toMatchObject({
    providerID: "google",
    id: "gemini-4-neon",
  });
  expect(byID.has("poteto-agent-arena-runners-4")).toBe(false);
  expect(byID.get("general-arena-cross-judge-pool-2")?.seat).toBe(2);
  expect(byID.has("general-arena-cross-judge-pool-3")).toBe(false);
  expect(variants.every((variant) => variant.model !== undefined)).toBe(true);
  expect(new Set(variants.map((variant) => variant.id)).size).toBe(
    variants.length,
  );
});

await test("a role file with extra panel seats and an inherit-parent role shapes the variants", async () => {
  const roleFile = roleFileOf({
    "bug-fix": "inherit-parent",
    "arena runners": [
      "claude-fable-5-2-high",
      "claude-opus-5-5-high-fast",
      "gemini-4-neon-xhigh",
      "claude-opus-5-5-low",
    ],
  });
  const variants = await computeVariants(fakeCtx({}).ctx, {
    roleFile,
    models: modelList(MODELS),
  });
  const ids = new Set(variants.map((variant) => variant.id));
  expect(ids.has("poteto-agent-arena-runners-4")).toBe(true);
  expect(ids.has("poteto-agent-arena-runners-5")).toBe(false);
  const inherited = variants.filter((variant) => variant.role === "bug-fix");
  expect(inherited.length).toBeGreaterThan(0);
  expect(inherited.every((variant) => variant.model === undefined)).toBe(true);
});

await test("computeVariants reads the role file from the config directory and the model list from the context when nothing is preloaded", async () => {
  await withConfigDirectory(
    {
      "pstack/models.json": JSON.stringify({
        defaults: 3,
        budget: "small",
        roles: { hillclimb: "gemini-4-neon-low" },
      }),
    },
    async () => {
      let listed = 0;
      const ctx = Object.assign(fakeCtx({}).ctx, {
        model: {
          list: () => {
            listed += 1;
            return Promise.resolve(modelList(MODELS));
          },
        },
      });
      const variants = await computeVariants(ctx);
      expect(listed).toBe(1);
      expect(
        variants.find((variant) => variant.id === "poteto-agent-hillclimb")
          ?.model,
      ).toMatchObject({ providerID: "google", id: "gemini-4-neon" });
    },
  );
});

interface FakeEditor {
  get: (id: string) => Record<string, unknown> | undefined;
  update: (id: string, change: (info: Record<string, unknown>) => void) => void;
}

function fakeAgentCtx(initial: Record<string, Record<string, unknown>>) {
  const agents = new Map(Object.entries(initial));
  let reloads = 0;
  const ctx: Ctx = Object.assign(fakeCtx({}).ctx, {
    model: { list: () => Promise.resolve(modelList(MODELS)) },
    agent: {
      reload: () => {
        reloads += 1;
        return Promise.resolve();
      },
      transform: (apply: (editor: FakeEditor) => void) => {
        apply({
          get: (id) => agents.get(id),
          update: (id, change) => {
            const entry = agents.get(id) ?? {};
            change(entry);
            agents.set(id, entry);
          },
        });
        return Promise.resolve();
      },
    },
  });
  return { ctx, agents, reloads: () => reloads };
}

await test("refresh publishes variants once, reloads agents, and skips an unchanged catalog", async () => {
  const { ctx, reloads } = fakeAgentCtx({});
  const roleAgents = new RoleAgents(ctx);
  expect(roleAgents.get("poteto-agent-bug-fix")).toBeUndefined();

  const preloaded = { roleFile: emptyRoleFile, models: modelList(MODELS) };
  expect(await roleAgents.refresh(preloaded)).toBe(true);
  expect(reloads()).toBe(1);
  expect(roleAgents.get("poteto-agent-bug-fix")).toMatchObject({
    base: "poteto-agent",
    role: "bug-fix",
  });

  expect(await roleAgents.refresh(preloaded)).toBe(false);
  expect(reloads()).toBe(1);

  const narrowed = {
    roleFile: emptyRoleFile,
    models: modelList(MODELS.filter((model) => model.providerID !== "google")),
  };
  expect(await roleAgents.refresh(narrowed)).toBe(true);
  expect(reloads()).toBe(2);
  expect(roleAgents.get("poteto-agent-arena-runners-3")?.model).toBeUndefined();
});

await test("a failed agent reload is retried by the next refresh of the same catalog", async () => {
  const { ctx: base, reloads } = fakeAgentCtx({});
  let failures = 1;
  const ctx: Ctx = {
    ...base,
    agent: {
      ...base.agent,
      reload: () => {
        if (failures-- > 0)
          return Promise.reject(new Error("transient reload"));
        return base.agent.reload();
      },
    },
  };
  const roleAgents = new RoleAgents(ctx);
  const preloaded = { roleFile: emptyRoleFile, models: modelList(MODELS) };

  await expect(roleAgents.refresh(preloaded)).rejects.toThrow(
    "transient reload",
  );
  expect(roleAgents.get("poteto-agent-bug-fix")).toBeUndefined();
  expect(reloads()).toBe(0);

  expect(await roleAgents.refresh(preloaded)).toBe(true);
  expect(reloads()).toBe(1);
  expect(roleAgents.get("poteto-agent-bug-fix")).toBeDefined();
  expect(await roleAgents.refresh(preloaded)).toBe(false);
});

await test("refresh without preloaded inputs lists the catalog from the context", async () => {
  await withConfigDirectory({}, async () => {
    const { ctx, reloads } = fakeAgentCtx({});
    const roleAgents = new RoleAgents(ctx);
    expect(await roleAgents.refresh()).toBe(true);
    expect(reloads()).toBe(1);
    expect(roleAgents.get("general-bug-fix")?.model?.id).toBe(
      "claude-opus-5-5-fast",
    );
  });
});

await test("register derives a hidden subagent from its base without the base's id, name or model", async () => {
  const base = {
    id: "poteto-agent",
    name: "poteto-agent",
    description: "Delegate agent",
    mode: "primary",
    hidden: false,
    model: { providerID: "base", id: "base-model" },
    permissions: [{ action: "question", resource: "*", effect: "deny" }],
    system: "Be careful.",
  };
  const { ctx, agents } = fakeAgentCtx({ "poteto-agent": base });
  const roleAgents = new RoleAgents(ctx);
  await roleAgents.refresh({
    roleFile: emptyRoleFile,
    models: modelList(MODELS),
  });
  await roleAgents.register();

  const derived = agents.get("poteto-agent-bug-fix-high");
  expect(derived).toMatchObject({
    mode: "subagent",
    hidden: true,
    description: "Delegate agent (pstack bug-fix at high)",
    system: "Be careful.",
    permissions: base.permissions,
  });
  expect(derived?.["id"]).toBeUndefined();
  expect(derived?.["name"]).toBeUndefined();
  expect(derived?.["model"]).toMatchObject({
    providerID: "anthropic",
    id: "claude-opus-5-5-fast",
  });
  expect(agents.get("poteto-agent-arena-runners-2")?.["description"]).toBe(
    "Delegate agent (pstack arena runners seat 2)",
  );
  expect(agents.get("poteto-agent")).toBe(base);
  expect(agents.has("general-bug-fix")).toBe(false);
  expect(derived?.["permissions"]).not.toBe(base.permissions);
});

await test("register drops the base model for a variant with no model and keeps an existing variant", async () => {
  const inherit = roleFileOf({ "bug-fix": "inherit-parent" });
  const claimed = { description: "user defined" };
  const { ctx, agents } = fakeAgentCtx({
    general: {
      id: "general",
      name: "general",
      model: { providerID: "base", id: "base-model" },
    },
    "general-bug-fix": claimed,
  });
  const roleAgents = new RoleAgents(ctx);
  await roleAgents.refresh({ roleFile: inherit, models: modelList(MODELS) });
  await roleAgents.register();

  expect(agents.get("general-bug-fix")).toBe(claimed);
  const effort = agents.get("general-bug-fix-low");
  expect(effort).toBeDefined();
  expect(effort).not.toHaveProperty("model");
  expect(effort?.["description"]).toBe("general (pstack bug-fix at low)");
});
