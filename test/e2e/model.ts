import { randomUUID } from "node:crypto";
import type { ModelInfo } from "@opencode/client";
import manifest from "../../plugins/pstack/package.json" with { type: "json" };
import {
  catalogFrom,
  formatRef,
  type ModelRef,
  parseValue,
} from "../../plugins/pstack/src/model-roles/models.ts";
import { at, type Server } from "../integration/harness.ts";
import { testOpenAICredential } from "./openai.ts";

const configured = process.env["OC_PSTACK_E2E_MODEL"] ?? "gpt-6-luna";
export const E2E_MODEL = configured.includes("/")
  ? configured
  : `openai/${configured}`;

export async function verifyServerVersion(server: Server) {
  const { version } = await server.client.server.info({
    signal: AbortSignal.timeout(15_000),
  });
  const expected = manifest.dependencies["@opencode/client"];
  if (version !== expected)
    throw new Error(
      `The live tests target OpenCode ${expected}; this server is ${version}.`,
    );
  return version;
}

export function playbookModel(): ModelRef {
  const ref = parseValue(E2E_MODEL);
  if (ref?.kind !== "ref" || !["openai", "opencode"].includes(ref.providerID))
    throw new Error(
      "Select an OpenAI model or an anonymous OpenCode free model using OC_PSTACK_E2E_MODEL.",
    );
  return {
    providerID: ref.providerID,
    id: ref.id,
    ...(ref.variant === undefined ? {} : { variant: ref.variant }),
  };
}

/** OpenCode 2.4.3 activates location registries on a turn. A shell turn makes no model request. */
export async function warmLocation(server: Server, directory = server.project) {
  const request = { signal: AbortSignal.timeout(30_000) };
  const { id: sessionID } = await server.client.session.create(
    at(server, directory),
    request,
  );
  try {
    await server.client.session.shell({ sessionID, command: "true" }, request);
    await server.client.experimental.session.wait({ sessionID }, request);
  } finally {
    await server.client.session.remove(
      { sessionID },
      { signal: AbortSignal.timeout(5_000) },
    );
  }
}

export function listed(
  models: readonly ModelInfo[],
  ref: ModelRef,
): ModelInfo | undefined {
  const info = models.find(
    (model) => model.providerID === ref.providerID && model.id === ref.id,
  );
  if (!info || catalogFrom([info]).length === 0) return undefined;
  return typeof ref.variant === "string" &&
    ref.variant !== "" &&
    !info.variants.some((variant) => variant.id === ref.variant)
    ? undefined
    : info;
}

export async function admitPlaybookModel(
  server: Server,
  model = playbookModel(),
) {
  await verifyServerVersion(server);
  if (model.providerID === "openai") {
    await server.client.credential.create({
      integrationID: "openai",
      label: "OpenAI (e2e)",
      value: await testOpenAICredential(),
      activate: true,
    });
  }
  await warmLocation(server);
  const { data } = await server.client.model.list(at(server), {
    signal: AbortSignal.timeout(15_000),
  });
  const info = listed(data, model);
  if (!info)
    throw new Error(
      `${formatRef(model)} is not an enabled tool-capable model/variant in the test server's catalog.`,
    );
  if (
    model.providerID === "opencode" &&
    (!info.cost.length ||
      info.cost.some((tier) => tier.input !== 0 || tier.output !== 0))
  )
    throw new Error(
      `${formatRef(model)} is not listed as free in the anonymous OpenCode catalog.`,
    );
  return info;
}

export async function probeText(server: Server, model: ModelRef) {
  const { id: sessionID } = await server.client.session.create(
    { ...at(server), title: "Provider probe", model },
    { signal: AbortSignal.timeout(15_000) },
  );
  try {
    const nonce = `ready-${randomUUID().slice(0, 8)}`;
    const result = await server.client.session.generate(
      { sessionID, prompt: `Reply with exactly this text: ${nonce}` },
      { signal: AbortSignal.timeout(90_000) },
    );
    if (result.text.trim() !== nonce || result.tokens.output <= 0)
      throw new Error(
        `${formatRef(model)} did not complete the provider probe.`,
      );
    return { cost: result.cost, tokens: result.tokens };
  } finally {
    await server.client.session.remove(
      { sessionID },
      { signal: AbortSignal.timeout(5_000) },
    );
  }
}
