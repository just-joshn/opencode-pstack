import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  catalogFrom,
  formatRef,
  type ModelRef,
} from "../../plugins/pstack/src/model-roles/models.ts";
import { at, startServer } from "../integration/harness.ts";
import {
  listed,
  probeText,
  verifyServerVersion,
  warmLocation,
} from "./model.ts";
import type { ProviderWire } from "./provider-probe/index.ts";

const isProviderWire = (value: unknown): value is ProviderWire =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  "ref" in value &&
  typeof value.ref === "string" &&
  (value.kind === "request" ||
    (value.kind === "response" &&
      "status" in value &&
      typeof value.status === "number" &&
      "speeds" in value &&
      Array.isArray(value.speeds) &&
      value.speeds.every((speed) => typeof speed === "string")));

function parseWire(line: string): ProviderWire {
  const entry: unknown = JSON.parse(line);
  if (!isProviderWire(entry))
    throw new Error("provider-wire.jsonl contains an unknown entry");
  return entry;
}

const groups = [
  {
    id: "anthropic",
    credential: () => process.env["ANTHROPIC_API_KEY"],
    credentialName: "ANTHROPIC_API_KEY",
    targets: [
      { id: "claude-fable-5-2", variant: "high" },
      { id: "claude-opus-5-5", variant: "xhigh" },
      {
        id: "claude-opus-5-5-fast",
        variant: "high",
        fastOf: "claude-opus-5-5",
      },
      {
        id: "claude-opus-5-5-fast",
        variant: "xhigh",
        fastOf: "claude-opus-5-5",
      },
    ],
  },
  {
    id: "google",
    credential: () =>
      process.env["GEMINI_API_KEY"] ??
      process.env["GOOGLE_GENERATIVE_AI_API_KEY"],
    credentialName: "GEMINI_API_KEY",
    targets: [{ id: "gemini-4-neon", variant: "xhigh" }],
  },
] satisfies readonly {
  id: string;
  credential: () => string | undefined;
  credentialName: string;
  targets: readonly { id: string; variant: string; fastOf?: string }[];
}[];

async function wire(serverRoot: string, ref: ModelRef) {
  const content = await readFile(
    path.join(serverRoot, "provider-wire.jsonl"),
    "utf8",
  ).catch(() => "");
  const entries = content
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(parseWire)
    .filter((entry) => entry.ref === formatRef(ref));
  return {
    request: entries.findLast((entry) => entry.kind === "request"),
    response: entries.findLast((entry) => entry.kind === "response"),
  };
}

async function runGroup(group: (typeof groups)[number], catalogOnly: boolean) {
  const key = catalogOnly ? undefined : group.credential();
  const hasKey = key !== undefined && key !== "";
  const [firstTarget] = group.targets;
  if (firstTarget === undefined)
    throw new Error(`Provider group ${group.id} has no targets.`);
  const server = await startServer({
    model: `${group.id}/${firstTarget.id}`,
    plugin: path.join(import.meta.dirname, "provider-probe"),
    // With no credential, inspect the public definitions without trying to use them. Configuring a provider, even with
    // an empty entry, enables it.
    ...(hasKey ? {} : { config: { providers: { [group.id]: {} } } }),
    env: (root) => ({
      OC_PSTACK_E2E_PROVIDER_WIRE: path.join(root, "provider-wire.jsonl"),
    }),
  });
  try {
    const version = await verifyServerVersion(server);
    await warmLocation(server);
    if (hasKey) {
      await server.client.integration.connect.key(
        { ...at(server), integrationID: group.id, key },
        { signal: AbortSignal.timeout(20_000) },
      );
    }
    if (
      !(await server.client.plugin.list(at(server))).data.some(
        (plugin) =>
          plugin.id === "oc-pstack-provider-probe" &&
          plugin.state.status === "active",
      )
    )
      throw new Error("OpenCode did not activate the provider probe plugin.");
    const { data } = await server.client.model.list(at(server));
    const catalog = catalogFrom(data);
    const reports = [];
    for (const target of group.targets) {
      const ref = {
        providerID: group.id,
        id: target.id,
        variant: target.variant,
      };
      const model = listed(data, ref);
      const speed = catalog.find(
        (entry) => entry.providerID === group.id && entry.id === target.id,
      )?.speed;
      const expected = {
        ref: formatRef(ref),
        version,
        catalog: hasKey ? "connected" : "public definitions",
      };
      if (
        !model ||
        (target.fastOf !== undefined &&
          (speed?.faster !== true || speed.base !== target.fastOf))
      ) {
        reports.push({
          ...expected,
          result: "catalog mismatch",
          variants: data
            .find((entry) => entry.id === ref.id)
            ?.variants.map((entry) => entry.id),
          speed,
        });
        continue;
      }
      if (!hasKey) {
        reports.push({
          ...expected,
          result: catalogOnly ? "listed" : "credential missing",
          credential: group.credentialName,
        });
        continue;
      }
      try {
        const proof = await probeText(server, ref);
        const { request, response } = await wire(server.root, ref);
        const expectedSpeed = target.fastOf !== undefined ? "fast" : undefined;
        const requestMatches =
          request?.effort === ref.variant &&
          request.model === model.modelID &&
          (group.id !== "anthropic" || request.speed === expectedSpeed);
        const confirmedSpeed =
          !expectedSpeed ||
          (response?.speeds.length === 1 &&
            response.speeds[0] === expectedSpeed);
        const completed =
          response !== undefined &&
          response.status >= 200 &&
          response.status < 300;
        reports.push({
          ...expected,
          result:
            completed && requestMatches && confirmedSpeed
              ? "verified"
              : "request or speed unconfirmed",
          cost: proof.cost,
          outputTokens: proof.tokens.output,
          request,
          response,
        });
      } catch {
        reports.push({
          ...expected,
          result: "probe failed",
          ...(await wire(server.root, ref)),
        });
      }
    }
    return reports;
  } finally {
    await server.stop();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--catalog-only"))
    throw new Error("Usage: npm run test:e2e:providers -- [--catalog-only]");
  const catalogOnly = args.includes("--catalog-only");
  const reports = (
    await Promise.all(groups.map((group) => runGroup(group, catalogOnly)))
  ).flat();
  console.log(JSON.stringify(reports, null, 2));
  if (
    reports.some(
      ({ result }) => result !== (catalogOnly ? "listed" : "verified"),
    )
  )
    process.exitCode = 1;
}
