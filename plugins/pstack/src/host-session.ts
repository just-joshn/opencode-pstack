import { isSessionNotFoundError } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";

export type Ctx = Plugin.Context;
export interface CancellableRequest {
  readonly signal: AbortSignal;
}

export type Session = Awaited<ReturnType<Ctx["session"]["get"]>>;

export async function getSessionIfFound(
  ctx: Ctx,
  sessionID: string,
  request?: CancellableRequest,
): Promise<Session | undefined> {
  try {
    return await ctx.session.get({ sessionID }, request);
  } catch (error) {
    if (isSessionNotFoundError(error)) return undefined;
    throw error;
  }
}
