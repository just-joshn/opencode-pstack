import { test } from "node:test";
import { expect } from "expect";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import {
  canonicalPath,
  catalogFrom,
  configDirectory,
  DEFAULTS_VERSION,
  type ModelInfoLike,
  parseRoleFile,
  readRoleFile,
  registerModelsTool,
  requireTodo,
  resolveRole,
  roleFilePath,
  validateRoles,
  writeRoleFile,
} from "../../plugins/pstack/src/models.ts";
import type { Ctx } from "../../plugins/pstack/src/run-state.ts";
import { MODEL_EFFORTS as LADDER, modelInfo as info } from "./fakes.ts";
import { asRecord, errorMessage, io, must, stub } from "./strict.ts";

const temporary = async () =>
  realpath(await mkdtemp(path.join(tmpdir(), "oc-pstack-models-tool-")));

async function withEnv<T>(
  env: Record<string, string | undefined>,
  run: () => Promise<T>,
) {
  const saved = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  for (const [key, value] of Object.entries(env))
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
  }
}

interface Assertion {
  readonly action: string;
  readonly resources: readonly string[];
}

async function modelsTool(options: {
  readonly directory: string;
  readonly projectDirectory?: string;
  readonly models?: readonly ModelInfoLike[];
  readonly tools?: readonly string[];
  readonly sessionModel?: {
    providerID: string;
    id: string;
    variant?: string;
  };
  readonly notes?: readonly string[];
  readonly denyExternal?: boolean;
  readonly onPermission?: (input: Assertion) => void;
  readonly signal?: AbortSignal;
}) {
  const assertions: Assertion[] = [];
  const written: number[] = [];
  let execute:
    | ((
        input: unknown,
        context: ToolContext,
      ) => Promise<{
        content: string;
        metadata: Record<string, unknown>;
      }>)
    | undefined;
  const tools = options.tools ?? [
    "todowrite",
    "subagent",
    "question",
    "automation_create",
  ];
  const rawCtx = {
    location: {
      directory: options.directory,
      project: { directory: options.projectDirectory ?? "/" },
    },
    model: { list: io(() => ({ data: options.models ?? [] })) },
    tool: {
      list: io(() => tools.map((id) => ({ id }))),
      transform: (apply: (editor: unknown) => void) => {
        apply({
          add: (definition: { execute: NonNullable<typeof execute> }) => {
            execute = definition.execute;
          },
        });
      },
    },
    session: {
      get: io(() => ({
        id: "ses_caller",
        ...(options.sessionModel ? { model: options.sessionModel } : {}),
      })),
    },
    permission: {
      assert: io((input: Assertion) => {
        if (
          options.denyExternal === true &&
          input.action === "external_directory"
        )
          throw new Error("external directory denied");
        assertions.push({ action: input.action, resources: input.resources });
        options.onPermission?.(input);
      }),
    },
  };
  const ctx = stub<Ctx>(rawCtx, [
    "location",
    "model",
    "tool",
    "session",
    "permission",
  ]);
  await registerModelsTool(ctx, {
    written: io(() => {
      written.push(written.length);
    }),
    ...(options.notes ? { notes: io(() => must(options.notes)) } : {}),
  });
  const context = stub<ToolContext>(
    {
      sessionID: "ses_caller",
      agent: "build",
      messageID: "msg_1",
      id: "call_1",
      signal: options.signal ?? new AbortController().signal,
    },
    ["sessionID", "agent", "messageID", "id", "signal"],
  );
  return {
    assertions,
    written,
    run: (input: Record<string, unknown>) => must(execute)(input, context),
    ctx,
  };
}

const FULL_CATALOG = [
  info("anthropic", "claude-opus-5-5", LADDER),
  info("anthropic", "claude-opus-5-5-fast", LADDER, {
    modelID: "claude-opus-5-5",
    body: { speed: "fast" },
  }),
  info("anthropic", "claude-fable-5-2", LADDER),
  info("google", "gemini-4-neon", LADDER),
];

const VALID_ROLES = {
  "feature, refactoring": "anthropic/claude-opus-5-5-fast#xhigh",
  "bug-fix": "anthropic/claude-opus-5-5-fast#xhigh",
  "perf-issue": "anthropic/claude-opus-5-5-fast#xhigh",
  hillclimb: "anthropic/claude-opus-5-5-fast#xhigh",
  "judgment and prose": "anthropic/claude-opus-5-5-fast#xhigh",
  "arena runners": [
    "anthropic/claude-fable-5-2#high",
    "google/gemini-4-neon#xhigh",
  ],
  "arena cross-judge pool": "google/gemini-4-neon#xhigh",
  "swarm workers": "inherit-parent",
  "interrogate reviewers": "auto, google/gemini-4-neon#high",
};

await test("cancelling model setup during approval leaves the role file in place", async () => {
  const directory = await temporary();
  const controller = new AbortController();
  try {
    await withEnv({ OPENCODE_CONFIG_DIR: directory }, async () => {
      const file = roleFilePath();
      const original = '{"budget":"small"}\n';
      await writeRoleFile(file, original);
      const { run, written } = await modelsTool({
        directory,
        models: FULL_CATALOG,
        signal: controller.signal,
        onPermission: ({ action }) => {
          if (action === "edit") controller.abort();
        },
      });
      await expect(
        run({ action: "write", budget: "medium", roles: VALID_ROLES }),
      ).rejects.toHaveProperty("name", "AbortError");
      expect(await readFile(file, "utf8")).toBe(original);
      expect(written).toEqual([]);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test("the config directory follows OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME, then the home directory", () => {
  const cwd = process.cwd();
  expect(
    configDirectory({
      OPENCODE_CONFIG_DIR: "relative/dir",
      XDG_CONFIG_HOME: "/x",
    }),
  ).toBe(path.resolve(cwd, "relative/dir"));
  expect(configDirectory({ OPENCODE_CONFIG_DIR: "/abs/dir" })).toBe("/abs/dir");
  expect(configDirectory({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/opencode");
  expect(
    configDirectory({ OPENCODE_CONFIG_DIR: "", XDG_CONFIG_HOME: "" }),
  ).toMatch(/\/\.config\/opencode$/);
  expect(roleFilePath({ XDG_CONFIG_HOME: "/xdg" })).toBe(
    "/xdg/opencode/pstack/models.json",
  );
});

await test("a Markdown role file keeps its defaults revision and budget, drops retired roles and flags unreadable lines", () => {
  const parsed = parseRoleFile(
    [
      "---",
      "title: ignored front matter",
      "---",
      "# defaults: 2",
      "# budget: medium",
      "# an ordinary comment",
      "",
      "bug-fix: anthropic/claude-opus-5-5#high",
      "arena runners: a/one#low, a/two#high",
      "retired role: anthropic/claude-opus-5-5",
      "judgment and prose:",
      "this line has no colon",
    ].join("\r\n"),
    "/etc/pstack-models.md",
  );
  expect(parsed).toMatchObject({
    exists: true,
    defaults: 2,
    budget: "medium",
    roles: {
      "bug-fix": ["anthropic/claude-opus-5-5#high"],
      "arena runners": ["a/one#low", "a/two#high"],
    },
    retired: ["retired role: anthropic/claude-opus-5-5"],
    invalid: ["judgment and prose:", "this line has no colon"],
  });
  expect(parsed.revision).toMatch(/^[0-9a-f]{12}$/);
  expect(parseRoleFile("", "/etc/pstack-models.md", false)).toMatchObject({
    exists: false,
    revision: "",
    roles: {},
  });
  const unclosed = parseRoleFile("---\nbug-fix: a/b", "/etc/x.md");
  expect(unclosed.invalid).toEqual(["---"]);
  expect(unclosed.roles).toEqual({ "bug-fix": ["a/b"] });
  expect(unclosed.retired).toEqual([]);
});

await test("a JSON role file reports retired roles and values it cannot use, and keeps the valid ones", () => {
  const parsed = parseRoleFile(
    JSON.stringify({
      defaults: 3,
      budget: "large",
      roles: {
        "bug-fix": "a/b#high",
        hillclimb: ["a/b#high", "a/c#low"],
        "swarm workers": "  ",
        "perf-issue": 7,
        "arena runners": [],
        "interrogate reviewers": ["a/b#low", "a/c#high"],
        "old role": "a/b",
      },
    }),
    "/cfg/pstack/models.json",
  );
  expect(parsed.roles).toEqual({
    "bug-fix": ["a/b#high"],
    "interrogate reviewers": ["a/b#low", "a/c#high"],
  });
  expect(parsed.retired).toEqual(["old role"]);
  expect(parsed.invalid.toSorted()).toEqual([
    "Invalid model value for arena runners",
    "Invalid model value for hillclimb",
    "Invalid model value for perf-issue",
    "Invalid model value for swarm workers",
  ]);
  expect(parsed).toMatchObject({ defaults: 3, budget: "large" });
  expect(() => parseRoleFile("{nope", "/cfg/pstack/models.json")).toThrow(
    "is not valid JSON",
  );
  expect(() => parseRoleFile("[]", "/cfg/pstack/models.json")).toThrow(
    "must contain a roles object",
  );
  expect(() =>
    parseRoleFile('{"roles": 4}', "/cfg/pstack/models.json"),
  ).toThrow("must contain a roles object");
});

await test("reading the role file prefers models.json, falls back to the legacy Markdown file, and reports a missing one", async () => {
  const root = await temporary();
  try {
    const file = path.join(root, "pstack", "models.json");
    const missing = await readRoleFile(file);
    expect(missing).toMatchObject({ exists: false, path: file });

    await writeFile(
      path.join(root, "pstack-models.md"),
      "# budget: small\nbug-fix: legacy/model#low\n",
    );
    const legacy = await readRoleFile(file);
    expect(legacy).toMatchObject({
      exists: true,
      path: path.join(root, "pstack-models.md"),
      budget: "small",
      roles: { "bug-fix": ["legacy/model#low"] },
    });

    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ roles: { "bug-fix": "current/model#high" } }),
    );
    expect(await readRoleFile(file)).toMatchObject({
      path: file,
      roles: { "bug-fix": ["current/model#high"] },
    });

    await expect(readRoleFile(path.dirname(file))).rejects.toThrow();
    const stray = path.join(root, "notes", "models.json");
    await mkdir(path.dirname(stray), { recursive: true });
    await writeFile(path.join(root, "pstack-models.md"), "bug-fix: x/y");
    expect(await readRoleFile(stray)).toMatchObject({ exists: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("writing the role file creates its directory, leaves no temporary file and refuses anything but a regular file", async () => {
  const root = await temporary();
  try {
    const file = path.join(root, "nested", "pstack", "models.json");
    await writeRoleFile(file, "first\n");
    await writeRoleFile(file, "second\n");
    expect(await readFile(file, "utf8")).toBe("second\n");
    expect(await readdir(path.dirname(file))).toEqual(["models.json"]);

    const folder = path.join(root, "folder");
    await mkdir(folder);
    await expect(writeRoleFile(folder, "x")).rejects.toThrow(
      "is not a regular file",
    );

    const locked = path.join(root, "locked");
    await mkdir(locked);
    await chmod(locked, 0o555);
    try {
      await expect(
        writeRoleFile(path.join(locked, "models.json"), "x"),
      ).rejects.toThrow();
    } finally {
      await chmod(locked, 0o755);
    }
    expect(await readdir(locked)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("a canonical path resolves symlinks through the nearest existing parent, even for a path that does not exist yet", async () => {
  const root = await temporary();
  try {
    await mkdir(path.join(root, "real"));
    await symlink(path.join(root, "real"), path.join(root, "link"));
    expect(
      await canonicalPath(path.join(root, "link", "not", "yet", "here.json")),
    ).toBe(path.join(root, "real", "not", "yet", "here.json"));
    await writeFile(path.join(root, "file"), "x");
    expect(await canonicalPath(path.join(root, "file", "below"))).toBe(
      path.join(root, "file", "below"),
    );
    await symlink(path.join(root, "loop"), path.join(root, "loop"));
    await expect(canonicalPath(path.join(root, "loop"))).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("pstack refuses to run without OpenCode's todowrite tool", async () => {
  const withTodo = await modelsTool({
    directory: "/p",
    tools: ["todowrite"],
  });
  await expect(requireTodo(withTodo.ctx)).resolves.toBeUndefined();
  const without = await modelsTool({ directory: "/p", tools: ["subagent"] });
  await expect(requireTodo(without.ctx)).rejects.toThrow("todowrite");
  await expect(
    without.run({ action: "write", budget: "small", roles: {} }),
  ).rejects.toThrow("todowrite");
});

await test("detect lists the enabled chat catalog, names each OpenCode feature that is off and appends the hook's notes", async () => {
  const tool = await modelsTool({
    directory: "/p",
    tools: ["todowrite"],
    notes: ["note from the host"],
    models: [
      ...FULL_CATALOG,
      info("local", "plain-model", [], { status: "beta" }),
      info("local", "disabled", [], { enabled: false }),
    ],
  });
  const result = await tool.run({ action: "detect" });
  expect(result.content).toContain(
    "OpenCode features pstack needs that are off:",
  );
  for (const feature of ["subagent", "question", "automation_create"])
    expect(result.content).toContain(`- ${feature}:`);
  expect(result.content).not.toContain("- todowrite:");
  expect(result.content).toContain("note from the host");
  expect(result.content).toContain(
    "- anthropic/claude-opus-5-5 variants: low, medium, high, xhigh (family claude, vendor anthropic)",
  );
  expect(result.content).toContain("speed fast of anthropic/claude-opus-5-5");
  expect(result.content).toContain("fast: anthropic/claude-opus-5-5-fast");
  expect(result.content).toContain("- local/plain-model no variants");
  expect(result.content).toContain(", beta)");
  expect(result.content).not.toContain("local/disabled");
  expect(result.metadata["missing"]).toEqual([
    "subagent",
    "question",
    "automation_create",
  ]);
  expect(result.metadata["models"]).toContain("google/gemini-4-neon");

  const complete = await (
    await modelsTool({
      directory: "/p",
      models: [],
    })
  ).run({ action: "detect" });
  expect(complete.content).toContain(
    "Every OpenCode feature pstack calls is on.",
  );
  expect(complete.content).toContain(
    "No chat model that runs tools is available.",
  );
});

await test("read shows each role's value and what it resolves to, flags a legacy file, an old defaults revision and unreadable lines", async () => {
  const root = await temporary();
  try {
    await mkdir(path.join(root, "pstack"));
    await writeFile(
      path.join(root, "pstack-models.md"),
      [
        "# defaults: 2",
        "# budget: large",
        "bug-fix: google/gemini-4-neon#xhigh",
        "swarm workers: inherit-parent",
        "retired: a/b",
        "bogus",
      ].join("\n"),
    );
    await withEnv(
      { OPENCODE_CONFIG_DIR: root, XDG_CONFIG_HOME: undefined },
      async () => {
        const tool = await modelsTool({
          directory: root,
          models: FULL_CATALOG,
          sessionModel: {
            providerID: "anthropic",
            id: "claude-opus-5-5",
            variant: "high",
          },
        });
        const result = await tool.run({ action: "read" });
        expect(result.metadata).toMatchObject({
          exists: true,
          path: path.join(root, "pstack-models.md"),
        });
        const lines = result.content.split("\n");
        expect(lines[0]).toContain("pstack-models.md (revision ");
        expect(result.content).toContain("Legacy Markdown role file;");
        expect(result.content).toContain("Defaults revision is 2, not 3.");
        expect(result.content).toContain("budget: large");
        expect(result.content).toContain(
          "bug-fix: google/gemini-4-neon#xhigh → google/gemini-4-neon#xhigh",
        );
        expect(result.content).toContain(
          "swarm workers: inherit-parent → agent default (no fixed model, so the child inherits the parent's model)",
        );
        expect(result.content).toContain(
          "hillclimb: claude-opus-5-5-xhigh-fast (skill default) → anthropic/claude-opus-5-5-fast#xhigh",
        );
        expect(result.content).toContain(
          "Retired roles setup drops: retired: a/b",
        );
        expect(result.content).toContain("Unreadable lines: bogus");
        expect(result.content).toMatch(
          /arena runners: claude-fable-5-2-high, claude-opus-5-5-high-fast, gemini-4-neon-xhigh \(skill default\) → anthropic\/claude-fable-5-2#high \| /,
        );
      },
    );

    await withEnv(
      {
        OPENCODE_CONFIG_DIR: path.join(root, "empty"),
        XDG_CONFIG_HOME: undefined,
      },
      async () => {
        const absent = await (
          await modelsTool({
            directory: root,
            models: [],
            sessionModel: {
              providerID: "anthropic",
              id: "claude-opus-5-5",
              variant: "max",
            },
          })
        ).run({ action: "read" });
        expect(absent.metadata["exists"]).toBe(false);
        expect(absent.content).toContain(
          "does not exist, so every role uses its skill default",
        );
        expect(absent.content).toContain(
          "swarm workers: claude-opus-5-5-high-fast (skill default) → agent default (",
        );
        expect(absent.content).toContain(
          "no confirmed model for swarm workers",
        );
      },
    );

    await withEnv(
      { OPENCODE_CONFIG_DIR: root, XDG_CONFIG_HOME: undefined },
      async () => {
        await writeFile(
          path.join(root, "pstack", "models.json"),
          JSON.stringify({
            defaults: DEFAULTS_VERSION,
            roles: { "swarm workers": "auto" },
          }),
        );
        const aboveCeiling = await (
          await modelsTool({
            directory: root,
            models: FULL_CATALOG,
            sessionModel: {
              providerID: "anthropic",
              id: "claude-opus-5-5",
              variant: "max",
            },
          })
        ).run({ action: "read" });
        expect(aboveCeiling.content).toContain(
          "swarm workers: auto → unresolved: The parent runs at max, above the xhigh ceiling.",
        );
        expect(aboveCeiling.content).not.toContain("Defaults revision");
        expect(aboveCeiling.content).not.toContain("Legacy Markdown");
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("write validates every role, then writes models.json inside the project after one edit permission check", async () => {
  const root = await temporary();
  try {
    const configDir = path.join(root, ".opencode");
    await withEnv(
      { OPENCODE_CONFIG_DIR: configDir, XDG_CONFIG_HOME: undefined },
      async () => {
        const tool = await modelsTool({
          directory: root,
          projectDirectory: root,
          models: FULL_CATALOG,
        });
        await expect(tool.run({ action: "write", roles: {} })).rejects.toThrow(
          "write needs budget and roles.",
        );
        await expect(
          tool.run({ action: "write", budget: "small" }),
        ).rejects.toThrow("write needs budget and roles.");

        const bad = await errorMessage(
          tool.run({
            action: "write",
            budget: "small",
            roles: {
              ...VALID_ROLES,
              "bug-fix": "anthropic/nonexistent#high",
              hillclimb: "claude-opus-5-5-xhigh-fast",
              mystery: "a/b",
            },
          }),
        );
        expect(bad).toContain("The role file was not written:");
        expect(bad).toContain(
          "- bug-fix anthropic/nonexistent#high is not an available chat model on this server",
        );
        expect(bad).toContain(
          "- hillclimb claude-opus-5-5-xhigh-fast is a slug",
        );
        expect(bad).toContain("- mystery is not a pstack role");
        expect(tool.assertions).toEqual([]);
        expect(tool.written).toEqual([]);

        const result = await tool.run({
          action: "write",
          budget: "medium",
          roles: VALID_ROLES,
        });
        const file = path.join(configDir, "pstack", "models.json");
        expect(result.metadata).toEqual({ path: file });
        expect(result.content).toContain(`Wrote ${file}:`);
        expect(tool.assertions).toEqual([
          { action: "edit", resources: [".opencode/pstack/models.json"] },
        ]);
        expect(tool.written).toEqual([0]);
        const stored = asRecord(JSON.parse(await readFile(file, "utf8")));
        const storedRoles = asRecord(stored["roles"]);
        expect(stored).toMatchObject({
          defaults: DEFAULTS_VERSION,
          budget: "medium",
        });
        expect(storedRoles["interrogate reviewers"]).toEqual([
          "auto",
          "google/gemini-4-neon#high",
        ]);
        expect(storedRoles["bug-fix"]).toBe(
          "anthropic/claude-opus-5-5-fast#xhigh",
        );
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("a role file outside the project needs an external_directory permission before the edit, and a denial writes nothing", async () => {
  const root = await temporary();
  const project = path.join(root, "project");
  const outside = path.join(root, "outside", "config");
  await mkdir(project);
  try {
    await withEnv(
      { OPENCODE_CONFIG_DIR: outside, XDG_CONFIG_HOME: undefined },
      async () => {
        const allowed = await modelsTool({
          directory: project,
          projectDirectory: project,
          models: FULL_CATALOG,
        });
        await allowed.run({
          action: "write",
          budget: "large",
          roles: VALID_ROLES,
        });
        const directory = path.join(outside, "pstack");
        expect(allowed.assertions).toEqual([
          { action: "external_directory", resources: [`${directory}/*`] },
          {
            action: "edit",
            resources: [path.join(directory, "models.json")],
          },
        ]);

        await rm(outside, { recursive: true, force: true });
        const denied = await modelsTool({
          directory: project,
          projectDirectory: project,
          models: FULL_CATALOG,
          denyExternal: true,
        });
        await expect(
          denied.run({ action: "write", budget: "large", roles: VALID_ROLES }),
        ).rejects.toThrow("external directory denied");
        expect(denied.written).toEqual([]);
        expect(await readdir(path.dirname(outside))).toEqual([]);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("a model slug in a role value resolves through the catalog, and reports why an unusable value is skipped", () => {
  const catalog = catalogFrom([
    info("local", "thinker", ["thinking"]),
    info("local", "flat", []),
    info("anthropic", "claude-opus-5-5", LADDER),
  ]);
  const roleFile = (value: string) =>
    parseRoleFile(
      JSON.stringify({ roles: { "bug-fix": value } }),
      "/cfg/pstack/models.json",
    );

  const flat = resolveRole({
    role: "bug-fix",
    effort: "high",
    roleFile: roleFile("local/flat"),
    catalog,
  });
  expect(flat.ref).toEqual({ providerID: "local", id: "flat" });
  expect(flat.notes).toContain(
    "local/flat: it has no variants, so its level cannot be set to high",
  );

  const odd = resolveRole({
    role: "bug-fix",
    roleFile: roleFile("local/thinker#thinking"),
    catalog: catalog.filter((model) => model.id === "thinker"),
  });
  expect(odd.ref).toBeUndefined();
  expect(odd.source).toBe("none");
  expect(odd.notes).toContain(
    "local/thinker#thinking: variant thinking cannot be checked against the xhigh ceiling",
  );

  const unreadable = resolveRole({
    role: "bug-fix",
    roleFile: roleFile("provider/"),
    catalog,
  });
  expect(unreadable.notes).toContain("provider/ is not a readable role value");
  expect(unreadable.ref).toMatchObject({ id: "claude-opus-5-5" });
});

await test("validation tells a missing, malformed or over-long role value from a good one", () => {
  const catalog = catalogFrom(FULL_CATALOG);
  const problems = validateRoles(
    {
      "feature, refactoring": ["a/b#low", "a/b#high"],
      "bug-fix": ["/"],
      "perf-issue": ["anthropic/claude-opus-5-5"],
      hillclimb: ["anthropic/claude-opus-5-5#ultra"],
      "judgment and prose": ["anthropic/claude-opus-5-5#xhigh"],
      "arena runners": ["google/gemini-4-neon#xhigh"],
    },
    catalog,
  );
  const text = problems.map((p) => `${p.role}|${p.value ?? ""}|${p.problem}`);
  expect(text).toContain(
    "feature, refactoring||takes exactly one value; only panel roles take a list",
  );
  expect(text).toContain("bug-fix|/|is not a model reference");
  expect(text).toContain(
    "perf-issue|anthropic/claude-opus-5-5|needs a variant, one of low, medium, high, xhigh",
  );
  expect(text).toContain(
    "hillclimb|anthropic/claude-opus-5-5#ultra|has no variant ultra; it offers low, medium, high, xhigh",
  );
  expect(text).toContain(
    "arena cross-judge pool||has no value. Write one line per role",
  );
  expect(text.some((entry) => entry.startsWith("judgment and prose"))).toBe(
    false,
  );
  expect(text.some((entry) => entry.startsWith("arena runners"))).toBe(false);
});
