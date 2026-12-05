import { describe, test } from "node:test";
import { expect } from "expect";
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  mkdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import {
  BUDGETS,
  type Budget,
  type CatalogModel,
  catalogFrom,
  DEFAULTS,
  DEFAULTS_VERSION,
  familyOf,
  formatRef,
  isRejectedRef,
  type ModelInfoLike,
  PANEL_ROLES,
  parseRoleFile,
  parseValue,
  ResolveError,
  renderRoleFile,
  ROLES,
  type Role,
  resolveRole,
  roleFilePath,
  validateRoles,
  vendorOf,
  writeRoleFile,
} from "../../plugins/pstack/src/model-roles/models.ts";

const LADDER = ["low", "medium", "high", "xhigh", "max"];

function info(
  providerID: string,
  id: string,
  variants: readonly string[],
  extra: Partial<ModelInfoLike> = {},
): ModelInfoLike {
  return {
    providerID,
    id,
    name: id,
    type: "chat",
    capabilities: { tools: true },
    variants: variants.map((variant) => ({ id: variant })),
    enabled: true,
    ...extra,
  };
}

const FULL: CatalogModel[] = catalogFrom([
  info("anthropic", "claude-opus-5-5", LADDER),
  info("anthropic", "claude-opus-5-5-fast", LADDER, {
    experimental: {
      speed: { base: "claude-opus-5-5", id: "fast", faster: true },
    },
  }),
  info("anthropic", "claude-fable-5-2", ["low", "medium", "high", "xhigh"]),
  info("google", "gemini-4-neon", ["low", "medium", "high", "xhigh"]),
  info("openai", "gpt-6.1-sol", ["low", "medium", "high"]),
  info("openrouter", "claude-opus-5-5", ["high"], { canonical: "anthropic" }),
  info("openai", "gpt-image-2", [], { type: "image" }),
  info("local", "no-tools", [], { capabilities: { tools: false } }),
  info("anthropic", "claude-disabled", LADDER, { enabled: false }),
]);

const emptyFile = parseRoleFile("", "/tmp/pstack-models.md", false);
const roleFile = (text: string) => parseRoleFile(text, "/tmp/pstack-models.md");
const ref = (
  role: Role,
  options: Partial<Parameters<typeof resolveRole>[0]> = {},
) => {
  const resolved = resolveRole({
    role,
    roleFile: emptyFile,
    catalog: FULL,
    ...options,
  });
  return {
    ...resolved,
    text: resolved.ref ? formatRef(resolved.ref) : undefined,
  };
};

await describe("catalog", async () => {
  await test("keeps enabled chat models that run tools, and reads each model's vendor and family", () => {
    expect(FULL.map((model) => `${model.providerID}/${model.id}`)).toEqual([
      "anthropic/claude-opus-5-5",
      "anthropic/claude-opus-5-5-fast",
      "anthropic/claude-fable-5-2",
      "google/gemini-4-neon",
      "openai/gpt-6.1-sol",
      "openrouter/claude-opus-5-5",
    ]);
    expect(
      FULL.find((model) => model.providerID === "openrouter")?.vendor,
    ).toBe("anthropic");
    expect(FULL.find((model) => model.id === "claude-fable-5-2")).toMatchObject(
      {
        vendor: "anthropic",
        family: "claude-fable",
      },
    );
    expect(FULL.find((model) => model.id === "gemini-4-neon")).toMatchObject({
      vendor: "google",
      family: "gemini",
    });
  });

  await test("families follow upstream's arena rule: longest prefix, after a leading cursor-", () => {
    expect(familyOf("cursor-claude-fable-5-2-high")).toBe("claude-fable");
    expect(familyOf("claude-opus-5-5-xhigh-fast")).toBe("claude");
    expect(familyOf("anthropic/claude-sonnet-5")).toBe("claude");
    expect(familyOf("gemini-4-neon-xhigh")).toBe("gemini");
    expect(familyOf("gpt-6.1-sol")).toBe("gpt");
    expect(familyOf("grok")).toBe("grok");
  });

  await test("vendors: Fable counts as Claude, and an aggregator is not a vendor", () => {
    expect(vendorOf({ id: "claude-fable-5-2", providerID: "anthropic" })).toBe(
      "anthropic",
    );
    expect(vendorOf({ id: "gemini-4-neon", providerID: "google-vertex" })).toBe(
      "google",
    );
    expect(vendorOf({ id: "gpt-6.1-sol", providerID: "azure" })).toBe("openai");
    expect(vendorOf({ id: "grok-5", providerID: "xai" })).toBe("xai");
    expect(
      vendorOf({ id: "mystery", providerID: "openrouter", canonical: "acme" }),
    ).toBe("unknown");
    expect(vendorOf({ id: "mystery", providerID: "openrouter" })).toBe(
      "unknown",
    );
  });

  await test("vendors: `canonical` is the built-in provider whose catalog a custom provider inherits", () => {
    expect(
      vendorOf({
        id: "routed-model",
        providerID: "corp-gateway",
        canonical: "anthropic",
      }),
    ).toBe("anthropic");
    expect(
      vendorOf({
        id: "routed-model",
        providerID: "corp-gateway",
        canonical: "moonshotai",
      }),
    ).toBe("moonshot");
    // These platforms serve several makers' models, so inheriting their catalog does not name one.
    for (const canonical of [
      "google-vertex",
      "amazon-bedrock",
      "azure",
      "mistral",
      "alibaba",
    ])
      expect(
        vendorOf({ id: "routed-model", providerID: "corp-gateway", canonical }),
      ).toBe("unknown");
  });
});

await describe("values", async () => {
  await test("parses aliases, references and upstream slugs", () => {
    expect(parseValue("inherit-parent")).toEqual({
      kind: "alias",
      alias: "inherit-parent",
    });
    expect(parseValue("auto")).toEqual({ kind: "alias", alias: "auto" });
    expect(parseValue("anthropic/claude-opus-5-5#xhigh")).toEqual({
      kind: "ref",
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "xhigh",
    });
    expect(parseValue("openrouter/anthropic/claude-opus-5-5")).toEqual({
      kind: "ref",
      providerID: "openrouter",
      id: "anthropic/claude-opus-5-5",
    });
    expect(parseValue("claude-opus-5-5-xhigh-fast")).toEqual({
      kind: "slug",
      slug: "claude-opus-5-5-xhigh-fast",
      base: "claude-opus-5-5",
      effort: "xhigh",
      fast: true,
    });
    expect(parseValue("cursor-gemini-4-neon-xhigh")).toEqual({
      kind: "slug",
      slug: "cursor-gemini-4-neon-xhigh",
      base: "gemini-4-neon",
      effort: "xhigh",
      fast: false,
    });
    expect(parseValue("gpt-6.1-sol")).toEqual({
      kind: "slug",
      slug: "gpt-6.1-sol",
      base: "gpt-6.1-sol",
      fast: false,
    });
    for (const bad of ["", "/model", "provider/", "a/b#", "a/b#c#d", "a#b/c"])
      expect(parseValue(bad)).toBeUndefined();
  });
});

await describe("resolution", async () => {
  await test("each role's upstream default resolves on a full catalog, Opus on its fast tier", () => {
    for (const role of ROLES.filter(
      (entry) => !PANEL_ROLES.has(entry) && entry !== "swarm workers",
    ))
      expect(ref(role)).toMatchObject({
        source: "default",
        text: "anthropic/claude-opus-5-5-fast#xhigh",
        notes: [],
      });
    expect(ref("swarm workers")).toMatchObject({
      source: "default",
      text: "anthropic/claude-opus-5-5-fast#high",
    });
    expect(
      [1, 2, 3].map((seat) => ref("arena runners", { seat }).text),
    ).toEqual([
      "anthropic/claude-fable-5-2#high",
      "anthropic/claude-opus-5-5-fast#high",
      "google/gemini-4-neon#xhigh",
    ]);
    expect(
      [1, 2].map((seat) => ref("arena cross-judge pool", { seat }).text),
    ).toEqual([
      "anthropic/claude-opus-5-5-fast#high",
      "google/gemini-4-neon#xhigh",
    ]);
    expect(ref("interrogate reviewers", { seat: 3 }).text).toBe(
      "google/gemini-4-neon#xhigh",
    );
  });

  await test("outside a panel, Fable needs an explicit request, whether through Anthropic's API or Claude Agent", () => {
    // Claude Agent lists Claude Code's own model names, with effort levels as variants (`claude-agent/opus#high`).
    const catalog = [
      ...FULL,
      ...catalogFrom([info("claude-agent", "fable", ["high", "xhigh"])]),
    ];
    for (const value of [
      "anthropic/claude-fable-5-2#xhigh",
      "claude-agent/fable#xhigh",
    ]) {
      const resolved = resolveRole({
        role: "bug-fix",
        roleFile: roleFile(`bug-fix: ${value}\n`),
        catalog,
      });
      expect(resolved.notes.join("\n")).toContain(
        `${value}: outside a panel, Fable requires an explicit request`,
      );
      expect(resolved.ref && formatRef(resolved.ref)).toBe(
        "anthropic/claude-opus-5-5-fast#xhigh",
      );
    }
  });

  await test("a slug prefers the vendor's own provider over an aggregator's copy", () => {
    expect(
      ref("bug-fix", { roleFile: roleFile("bug-fix: claude-opus-5-5-high\n") })
        .text,
    ).toBe("anthropic/claude-opus-5-5#high");
  });

  await test("the three budgets and a job's level: the level applies to the role's model, never above xhigh", () => {
    expect(BUDGETS).toEqual({
      large: "xhigh",
      medium: "high",
      small: "medium",
    });
    for (const level of Object.values(BUDGETS))
      expect(ref("bug-fix", { effort: level }).text).toBe(
        `anthropic/claude-opus-5-5-fast#${level}`,
      );
    expect(ref("bug-fix", { effort: "low" }).text).toBe(
      "anthropic/claude-opus-5-5-fast#low",
    );
    const capped = ref("bug-fix", {
      roleFile: roleFile("bug-fix: openai/gpt-6.1-sol#high\n"),
      effort: "xhigh",
    });
    expect(capped.text).toBe("openai/gpt-6.1-sol#high");
    expect(capped.notes.join()).toContain(
      "xhigh is not available, so it runs at high, the highest level at or below it",
    );
    const panel = ref("arena runners", { seat: 1, effort: "low" });
    expect(panel.text).toBe("anthropic/claude-fable-5-2#high");
    expect(panel.notes).toContain(
      "panel seats keep their listed level, so effort was not applied",
    );
  });

  await test("a budget renders into the role file and reads back", () => {
    const budgets = Object.keys(BUDGETS).filter((budget): budget is Budget =>
      Object.hasOwn(BUDGETS, budget),
    );
    for (const budget of budgets) {
      const roles = Object.fromEntries(
        ROLES.map((role) => [
          role,
          [`anthropic/claude-opus-5-5#${BUDGETS[budget]}`],
        ]),
      );
      const parsed = parseRoleFile(
        renderRoleFile(budget, roles),
        "/tmp/models.json",
      );
      expect(parsed).toMatchObject({
        defaults: DEFAULTS_VERSION,
        budget,
        retired: [],
        invalid: [],
      });
      for (const role of ROLES)
        expect(parsed.roles[role]).toEqual([
          `anthropic/claude-opus-5-5#${BUDGETS[budget]}`,
        ]);
    }
  });

  await test("an older role file still applies; it is flagged and its retired roles are dropped", () => {
    const old = roleFile(
      "---\nalwaysApply: true\n---\nbug-fix: openai/gpt-6.1-sol#medium\nhardest tasks: claude-opus-4-7-thinking-max\nnot a line\n",
    );
    expect(old.defaults).toBeUndefined();
    expect(old.retired).toEqual([
      "hardest tasks: claude-opus-4-7-thinking-max",
    ]);
    expect(old.invalid).toEqual(["not a line"]);
    expect(ref("bug-fix", { roleFile: old })).toMatchObject({
      source: "role file",
      text: "openai/gpt-6.1-sol#medium",
    });
    expect(ref("perf-issue", { roleFile: old })).toMatchObject({
      source: "default",
      text: "anthropic/claude-opus-5-5-fast#xhigh",
    });
  });

  await test("aliases fix no model, so the child inherits the parent's, which cannot be above the ceiling", () => {
    const parent = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" };
    const file = roleFile(
      "judgment and prose: inherit-parent\narena runners: auto, inherit-parent\n",
    );
    expect(ref("judgment and prose", { roleFile: file, parent })).toMatchObject(
      {
        source: "parent",
        value: "inherit-parent",
        text: undefined,
      },
    );
    expect(
      ref("arena runners", { roleFile: file, seat: 1, parent }),
    ).toMatchObject({ source: "parent", value: "auto" });
    expect(
      ref("arena runners", { roleFile: file, seat: 2, parent }).text,
    ).toBeUndefined();
    expect(ref("judgment and prose", { roleFile: file })).toMatchObject({
      source: "parent",
      text: undefined,
    });
    expect(() =>
      ref("judgment and prose", {
        roleFile: file,
        parent: {
          providerID: "anthropic",
          id: "claude-opus-5-5",
          variant: "max",
        },
      }),
    ).toThrow("The parent runs at max, above the xhigh ceiling");
  });

  await test("an unsupported variant falls back to the role default, with the reason", () => {
    const resolved = ref("bug-fix", {
      roleFile: roleFile("bug-fix: openai/gpt-6.1-sol#xhigh\n"),
    });
    expect(resolved).toMatchObject({
      source: "fallback",
      text: "anthropic/claude-opus-5-5-fast#xhigh",
    });
    expect(resolved.notes.join("\n")).toContain(
      "openai/gpt-6.1-sol#xhigh: variant xhigh is not available (it offers low, medium, high)",
    );
    expect(resolved.notes.join("\n")).toContain(
      "used the bug-fix default claude-opus-5-5-xhigh-fast in place of openai/gpt-6.1-sol#xhigh",
    );
  });

  await test("a value above the xhigh ceiling is never run", () => {
    const resolved = ref("hillclimb", {
      roleFile: roleFile("hillclimb: anthropic/claude-opus-5-5#max\n"),
    });
    expect(resolved.text).toBe("anthropic/claude-opus-5-5-fast#xhigh");
    expect(resolved.notes.join()).toContain(
      "anthropic/claude-opus-5-5#max is above the xhigh ceiling",
    );
  });

  await test("the fast tier maps through the catalog's speed link, and a missing link is reported", () => {
    const noFast = catalogFrom([info("anthropic", "claude-opus-5-5", LADDER)]);
    const resolved = resolveRole({
      role: "bug-fix",
      roleFile: emptyFile,
      catalog: noFast,
    });
    expect(resolved.ref && formatRef(resolved.ref)).toBe(
      "anthropic/claude-opus-5-5#xhigh",
    );
    expect(resolved.source).toBe("fallback");
    expect(resolved.notes.join("\n")).toContain(
      "the catalog links no fast speed model to anthropic/claude-opus-5-5",
    );
    expect(resolved.notes.join("\n")).toContain(
      "fell back to anthropic/claude-opus-5-5#xhigh, the nearest available model of the same family",
    );
  });

  await test("OpenCode 2.4.3's Claude mode needs the underlying model and fast request overlay", () => {
    const base = info("anthropic", "claude-opus-5-5", LADDER, {
      modelID: "claude-opus-5-5",
    });
    const nameOnly = info("anthropic", "claude-opus-5-5-fast", LADDER, {
      modelID: base.id,
    });
    const advertised = { ...nameOnly, body: { speed: "fast" } };
    expect(
      ref("bug-fix", { catalog: catalogFrom([base, nameOnly]) }),
    ).toMatchObject({
      source: "fallback",
      text: "anthropic/claude-opus-5-5#xhigh",
    });
    const catalog = catalogFrom([base, advertised]);
    expect(ref("bug-fix", { catalog })).toMatchObject({
      source: "default",
      text: "anthropic/claude-opus-5-5-fast#xhigh",
    });
    expect(ref("arena runners", { catalog, seat: 2 })).toMatchObject({
      source: "default",
      text: "anthropic/claude-opus-5-5-fast#high",
    });
  });

  await test("a rejected model falls back to the default, then the same family, then omits the model", () => {
    const missing = ref("feature, refactoring", {
      roleFile: roleFile(
        "feature, refactoring: anthropic/claude-opus-9#xhigh\n",
      ),
    });
    expect(missing).toMatchObject({
      source: "fallback",
      text: "anthropic/claude-opus-5-5-fast#xhigh",
    });
    expect(missing.notes.join()).toContain(
      "anthropic/claude-opus-9#xhigh is not an available chat model on this server",
    );

    const onlyGpt = catalogFrom([
      info("openai", "gpt-6.1-sol", ["low", "medium", "high"]),
    ]);
    const parent = {
      providerID: "openai",
      id: "gpt-6.1-sol",
      variant: "medium",
    };
    const last = resolveRole({
      role: "arena runners",
      seat: 3,
      roleFile: emptyFile,
      catalog: onlyGpt,
      parent,
    });
    expect(last).toMatchObject({
      source: "none",
      value: "gemini-4-neon-xhigh",
    });
    expect(last.ref).toBeUndefined();
    expect(last.notes.join("\n")).toContain(
      "gemini-4-neon-xhigh: this server has no gemini-4-neon model",
    );
    expect(last.notes.join("\n")).toContain(
      "no confirmed model for arena runners, so the model is omitted",
    );
  });

  await test("an explicit model wins over the role and must exist", () => {
    expect(
      ref("bug-fix", { model: "openai/gpt-6.1-sol#medium" }),
    ).toMatchObject({
      source: "explicit",
      text: "openai/gpt-6.1-sol#medium",
    });
    expect(
      ref("bug-fix", { model: "openai/gpt-6.1-sol", effort: "high" }).text,
    ).toBe("openai/gpt-6.1-sol#high");
    expect(
      ref("bug-fix", { model: "openai/gpt-6.1-sol#medium", effort: "high" })
        .text,
    ).toBe("openai/gpt-6.1-sol#medium");
    expect(() => ref("bug-fix", { model: "openai/gpt-9" })).toThrow(
      ResolveError,
    );
    expect(() => ref("bug-fix", { model: "not a ref/#" })).toThrow(
      ResolveError,
    );
  });

  await test("seats exist only on panel roles and only as far as the list goes", () => {
    expect(() => ref("bug-fix", { seat: 2 })).toThrow(
      "bug-fix is not a panel role",
    );
    expect(() => ref("arena runners", { seat: 4 })).toThrow(
      "arena runners lists 3 entries, so seat 4 does not exist",
    );
    expect(() => ref("arena runners", { seat: 0 })).toThrow(
      "seat must be a whole number from 1",
    );
    expect(
      ref("arena runners", {
        roleFile: roleFile("arena runners: openai/gpt-6.1-sol#high\n"),
      }).text,
    ).toBe("openai/gpt-6.1-sol#high");
  });

  await test("no role means the native default: the agent's model, else the parent's", () => {
    expect(resolveRole({ roleFile: emptyFile, catalog: FULL })).toMatchObject({
      source: "none",
    });
  });

  await test("the defaults are upstream's version 3 table", () => {
    expect(DEFAULTS_VERSION).toBe(3);
    expect(Object.keys(DEFAULTS)).toEqual([...ROLES]);
  });

  await test("regional Bedrock prefixes preserve vendor identity and Fable panel restrictions", () => {
    const bedrock = catalogFrom([
      {
        providerID: "amazon-bedrock",
        id: "us.anthropic.claude-opus-5-5",
        name: "Bedrock Opus",
        capabilities: { tools: true },
        variants: [{ id: "high" }, { id: "xhigh" }],
        enabled: true,
      },
      {
        providerID: "amazon-bedrock",
        id: "us.anthropic.claude-fable-5-2",
        name: "Bedrock Fable",
        capabilities: { tools: true },
        variants: [{ id: "high" }],
        enabled: true,
      },
    ]);
    expect(
      bedrock.map((model) => [model.id, model.vendor, model.family]),
    ).toEqual([
      ["us.anthropic.claude-opus-5-5", "anthropic", "claude"],
      ["us.anthropic.claude-fable-5-2", "anthropic", "claude-fable"],
    ]);
    const roleFile = parseRoleFile(
      "bug-fix: amazon-bedrock/us.anthropic.claude-fable-5-2#high\n",
      "/x/models.md",
    );
    const resolved = resolveRole({
      role: "bug-fix",
      roleFile,
      catalog: bedrock,
    });
    expect(resolved.ref?.id).toBe("us.anthropic.claude-opus-5-5");
    expect(resolved.notes.join("\n")).toContain(
      "outside a panel, Fable requires",
    );
  });

  await test("rejected references are never retried across the fallback chain", () => {
    const roleFile = parseRoleFile(
      "bug-fix: anthropic/claude-opus-5-5-fast#xhigh\n",
      "/x/models.md",
    );
    const resolved = resolveRole({
      role: "bug-fix",
      roleFile,
      catalog: FULL,
      rejected: new Set(["anthropic/claude-opus-5-5-fast#xhigh"]),
    });
    expect(resolved.ref).toEqual({
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "xhigh",
    });
    expect(resolved.notes.join("\n")).toContain("already rejected in this run");
    expect(() =>
      resolveRole({
        model: "anthropic/claude-opus-5-5#xhigh",
        roleFile: parseRoleFile("", "/x/models.md", false),
        catalog: FULL,
        rejected: new Set(["anthropic/claude-opus-5-5#xhigh"]),
      }),
    ).toThrow("already rejected");
  });

  await test("excluded parent models are rejected on aliases and skipped in role fallbacks", () => {
    const parent = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" };
    const rejected = new Set(["openai/gpt-6.1-sol#high"]);
    expect(() =>
      resolveRole({
        model: "inherit-parent",
        roleFile: emptyFile,
        catalog: FULL,
        parent,
        rejected,
      }),
    ).toThrow("already rejected");
    expect(() =>
      resolveRole({
        model: "auto",
        roleFile: emptyFile,
        catalog: FULL,
        parent,
        rejected,
      }),
    ).toThrow("already rejected");

    const roleAlias = resolveRole({
      role: "bug-fix",
      roleFile: roleFile("bug-fix: inherit-parent\n"),
      catalog: FULL,
      parent,
      rejected,
    });
    expect(roleAlias.ref && formatRef(roleAlias.ref)).toBe(
      "anthropic/claude-opus-5-5-fast#xhigh",
    );
    expect(roleAlias.notes.join("\n")).toContain(
      "already rejected in this run",
    );
  });

  await test("bare provider/model exclusions block every variant of that model while #variant excludes only that variant", () => {
    const xhigh = {
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "xhigh",
    };
    const high = {
      providerID: "anthropic",
      id: "claude-opus-5-5",
      variant: "high",
    };
    expect(
      isRejectedRef(xhigh, new Set(["anthropic/claude-opus-5-5#xhigh"])),
    ).toBe(true);
    expect(
      isRejectedRef(high, new Set(["anthropic/claude-opus-5-5#xhigh"])),
    ).toBe(false);
    expect(isRejectedRef(xhigh, new Set(["anthropic/claude-opus-5-5"]))).toBe(
      true,
    );
    expect(isRejectedRef(high, new Set(["anthropic/claude-opus-5-5"]))).toBe(
      true,
    );
  });

  await test("a toggle-only thinking model does not require a variant in the role file", () => {
    const toggleCatalog = catalogFrom([
      {
        providerID: "custom",
        id: "toggle-model",
        name: "Toggle",
        capabilities: { tools: true },
        variants: [{ id: "thinking" }],
        enabled: true,
      },
    ]);
    const roles = Object.fromEntries(
      ROLES.map((role) => [role, ["custom/toggle-model"]]),
    );
    expect(validateRoles(roles, toggleCatalog)).toEqual([]);
    expect(
      validateRoles(
        { ...roles, "bug-fix": ["custom/toggle-model#thinking"] },
        toggleCatalog,
      ),
    ).toEqual([
      {
        role: "bug-fix",
        value: "custom/toggle-model#thinking",
        problem:
          "uses variant thinking, which cannot be checked against the xhigh ceiling",
      },
    ]);
  });
});

await describe("writing", async () => {
  await test("validation names every problem and passes aliases", () => {
    const problems = validateRoles(
      {
        "feature, refactoring": ["anthropic/claude-opus-5-5#max"],
        "bug-fix": ["claude-opus-5-5-xhigh-fast"],
        "perf-issue": ["anthropic/claude-opus-5-5"],
        hillclimb: ["anthropic/claude-opus-5-5#ultra"],
        "judgment and prose": ["inherit-parent"],
        "arena runners": ["auto", "anthropic/claude-opus-5-5#high"],
        "arena cross-judge pool": ["anthropic/nope#high"],
        "swarm workers": [
          "anthropic/claude-opus-5-5#high",
          "anthropic/claude-opus-5-5#low",
        ],
        "hardest tasks": ["auto"],
      },
      FULL,
    );
    expect(problems).toEqual([
      { role: "hardest tasks", problem: "is not a pstack role" },
      {
        role: "feature, refactoring",
        value: "anthropic/claude-opus-5-5#max",
        problem: "is above the xhigh ceiling",
      },
      {
        role: "bug-fix",
        value: "claude-opus-5-5-xhigh-fast",
        problem: "is a slug, not a detected provider/model#variant reference",
      },
      {
        role: "perf-issue",
        value: "anthropic/claude-opus-5-5",
        problem: "needs a variant, one of low, medium, high, xhigh, max",
      },
      {
        role: "hillclimb",
        value: "anthropic/claude-opus-5-5#ultra",
        problem:
          "has no variant ultra; it offers low, medium, high, xhigh, max",
      },
      {
        role: "arena cross-judge pool",
        value: "anthropic/nope#high",
        problem: "is not an available chat model on this server",
      },
      {
        role: "swarm workers",
        problem: "takes exactly one value; only panel roles take a list",
      },
      {
        role: "interrogate reviewers",
        problem: "has no value. Write one line per role",
      },
    ]);
  });

  await test("the role file lives in the directory `opencode debug paths config` reports", () => {
    expect(roleFilePath({ XDG_CONFIG_HOME: "/x/config" })).toBe(
      "/x/config/opencode/pstack/models.json",
    );
    expect(roleFilePath({ XDG_CONFIG_HOME: "relative" })).toBe(
      path.resolve("relative", "opencode", "pstack", "models.json"),
    );
    expect(
      roleFilePath({
        OPENCODE_CONFIG_DIR: "/y/oc",
        XDG_CONFIG_HOME: "/x/config",
      }),
    ).toBe("/y/oc/pstack/models.json");
    expect(roleFilePath({})).toBe(
      path.join(os.homedir(), ".config", "opencode", "pstack", "models.json"),
    );
  });

  await test("the write replaces the file in one rename, leaves no temporary file, and refuses a symlink", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "pstack-models-"));
    const file = path.join(directory, "opencode", "pstack-models.md");
    await writeRoleFile(file, "one\n");
    await writeRoleFile(file, "two\n");
    expect(await readFile(file, "utf8")).toBe("two\n");
    expect(await readdir(path.dirname(file))).toEqual(["pstack-models.md"]);
    expect((await lstat(file)).isFile()).toBe(true);

    const elsewhere = path.join(directory, "target.md");
    await writeFile(elsewhere, "keep\n");
    const linked = path.join(directory, "linked", "pstack-models.md");
    await mkdir(path.dirname(linked), { recursive: true });
    await symlink(elsewhere, linked);
    await expect(writeRoleFile(linked, "evil\n")).rejects.toThrow(
      "is a symbolic link",
    );
    expect(await readFile(elsewhere, "utf8")).toBe("keep\n");
  });

  await test("parseRoleFile fails fast on malformed models.json", () => {
    expect(() => parseRoleFile("{not json", "/tmp/models.json")).toThrow(
      "is not valid JSON",
    );
    expect(() =>
      parseRoleFile('{"budget":"small"}', "/tmp/models.json"),
    ).toThrow("must contain a roles object");
  });
});
