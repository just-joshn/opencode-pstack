/**
 * Native per-role and per-seat agent variants.
 *
 * The native `subagent` tool takes no per-call model, so each role, panel seat and job level gets an agent derived
 * from a base agent with its resolved `provider/model#variant`. An `inherit-parent` or `auto` role, or a role whose
 * fallback chain ends at "omit model", gets a variant with no model, so the child inherits the parent's. The variants
 * are hidden from the agent list, resolved against each location's own catalog, and reloaded with `ctx.agent.reload`
 * whenever the role file or the catalog changes, for future spawns only.
 */
import { Model } from "@opencode/plugin";
import type { Ctx } from "./host-session.ts";
import {
  catalogFrom,
  DEFAULTS,
  EFFORTS,
  type Effort,
  formatRef,
  type ModelRef,
  PANEL_ROLES,
  readRoleFile,
  type Role,
  ROLES,
  resolveRole,
} from "./models.ts";

export const VARIANT_BASES = ["poteto-agent", "general"] as const;

export interface RoleVariant {
  readonly id: string;
  readonly base: string;
  readonly role: Role;
  readonly seat?: number;
  readonly effort?: Effort;
  readonly model?: ModelRef;
}

const slug = (role: Role) =>
  role.replaceAll(/[^a-z0-9]+/g, "-").replace(/-+$/, "");

export function variantID(
  base: string,
  role: Role,
  options: { seat?: number; effort?: Effort } = {},
) {
  if (PANEL_ROLES.has(role))
    return `${base}-${slug(role)}-${String(options.seat ?? 1)}`;
  return options.effort
    ? `${base}-${slug(role)}-${options.effort}`
    : `${base}-${slug(role)}`;
}

interface RoleModelInputs {
  readonly roleFile: Awaited<ReturnType<typeof readRoleFile>>;
  readonly models: Awaited<ReturnType<Ctx["model"]["list"]>>;
}

export async function computeVariants(
  ctx: Ctx,
  preloaded?: RoleModelInputs,
): Promise<RoleVariant[]> {
  const [roleFile, models] = preloaded
    ? [preloaded.roleFile, preloaded.models]
    : await Promise.all([readRoleFile(), ctx.model.list()]);
  const catalog = catalogFrom(models.data);
  const variants: RoleVariant[] = [];
  const add = (role: Role, options: { seat?: number; effort?: Effort }) => {
    const model = resolveRole({ role, roleFile, catalog, ...options }).ref;
    for (const base of VARIANT_BASES)
      variants.push({
        id: variantID(base, role, options),
        base,
        role,
        ...options,
        ...(model ? { model } : {}),
      });
  };
  for (const role of ROLES) {
    if (PANEL_ROLES.has(role)) {
      const seats = (roleFile.roles[role] ?? DEFAULTS[role]).length;
      for (let seat = 1; seat <= seats; seat++) add(role, { seat });
      continue;
    }
    add(role, {});
    for (const effort of EFFORTS) add(role, { effort });
  }
  return variants;
}

const fingerprint = (variants: readonly RoleVariant[]) =>
  variants
    .map(
      (variant) =>
        `${variant.id}=${variant.model ? formatRef(variant.model) : "inherit"}`,
    )
    .join("\n");

export class RoleAgents {
  private variants: readonly RoleVariant[] = [];
  private reload = Promise.resolve(false);

  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  get(id: string) {
    return this.variants.find((variant) => variant.id === id);
  }

  register() {
    return this.ctx.agent.transform((editor) => {
      for (const variant of this.variants) {
        const base = editor.get(variant.base);
        if (!base || editor.get(variant.id)) continue;
        const settings: Partial<typeof base> = structuredClone(base);
        delete settings.id;
        delete settings.name;
        delete settings.model;
        editor.update(variant.id, (info) => {
          Object.assign(info, settings);
          info.mode = "subagent";
          info.hidden = true;
          info.description = `${base.description ?? variant.base} (pstack ${variant.role}${typeof variant.seat === "number" ? ` seat ${String(variant.seat)}` : ""}${variant.effort ? ` at ${variant.effort}` : ""})`;
          if (variant.model)
            info.model = Model.Ref.parse(formatRef(variant.model));
          else delete info.model;
        });
      }
    });
  }

  refresh(preloaded?: RoleModelInputs) {
    const reload = this.reload.then(() => this.reloadVariants(preloaded));
    this.reload = reload.catch(() => false);
    return reload;
  }

  private async reloadVariants(preloaded?: RoleModelInputs) {
    const next = await computeVariants(this.ctx, preloaded);
    const previous = this.variants;
    if (fingerprint(next) === fingerprint(previous)) return false;
    // OpenCode replays the agent transform during reload.
    this.variants = next;
    try {
      await this.ctx.agent.reload();
    } catch (error) {
      this.variants = previous;
      throw error;
    }
    return true;
  }
}
