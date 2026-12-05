import { appendFile } from "node:fs/promises";
import { Plugin } from "@opencode/plugin";
import { formatRef } from "../../../plugins/pstack/src/model-roles/models.ts";

export type ProviderWire =
  | {
      kind: "request";
      ref: string;
      model?: string;
      effort?: string;
      speed?: string;
    }
  | { kind: "response"; ref: string; status: number; speeds: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringAt(value: unknown, ...keys: string[]): string | undefined {
  let current = value;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === "string" ? current : undefined;
}

function speedOf(frame: unknown): string | undefined {
  const speed =
    stringAt(frame, "usage", "speed") ??
    stringAt(frame, "message", "usage", "speed");
  return speed === "fast" || speed === "standard" ? speed : undefined;
}

function speeds(payload: string): string[] {
  const events = payload.startsWith("{")
    ? [payload]
    : payload
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
  return [
    ...new Set(
      events.flatMap((line) => {
        if (!line.startsWith("{")) return [];
        const frame: unknown = JSON.parse(line);
        const speed = speedOf(frame);
        return speed === undefined ? [] : [speed];
      }),
    ),
  ];
}

export default Plugin.define({
  id: "oc-pstack-provider-probe",
  async setup(ctx) {
    const file = process.env["OC_PSTACK_E2E_PROVIDER_WIRE"];
    if (file === undefined || file === "")
      throw new Error("Provider probe is missing its private wire log path.");
    const save = (entry: ProviderWire) =>
      appendFile(file, `${JSON.stringify(entry)}\n`);
    const generation = await ctx.session.hook("generate", (event) => {
      for (const name of Object.keys(event.tools))
        Reflect.deleteProperty(event.tools, name);
      event.options.maxTokens = 2_048;
    });
    const request = await ctx.session.hook("http.request", async (event) => {
      if (event.kind !== "generate") return;
      const body: unknown = await event.request.clone().json();
      const pathname = new URL(event.request.url).pathname;
      const model =
        stringAt(body, "model") ?? /\/models\/([^/:]+):/.exec(pathname)?.[1];
      const effort =
        stringAt(body, "output_config", "effort") ??
        stringAt(
          body,
          "generationConfig",
          "thinkingConfig",
          "thinkingLevel",
        )?.toLowerCase();
      const speed = stringAt(body, "speed");
      await save({
        kind: "request",
        ref: formatRef(event.model),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(speed === undefined ? {} : { speed }),
      });
    });
    const response = await ctx.session.hook("http.response", async (event) => {
      if (event.kind !== "generate") return;
      const { status, ok } = event.response;
      await save({
        kind: "response",
        ref: formatRef(event.model),
        status,
        speeds:
          ok && event.model.providerID === "anthropic"
            ? speeds((await event.response.clone().text()).trim())
            : [],
      });
    });
    return async () => {
      await generation.dispose();
      await request.dispose();
      await response.dispose();
    };
  },
});
