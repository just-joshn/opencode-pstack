import { createHash, randomBytes } from "node:crypto";
import { isSessionNotFoundError } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";

export type Ctx = Plugin.Context;
export interface CancellableRequest {
  readonly signal: AbortSignal;
}

export type Session = Awaited<ReturnType<Ctx["session"]["get"]>>;

export function isMissingSession(error: unknown): boolean {
  return (
    isSessionNotFoundError(error) ||
    (typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      error._tag === "Session.NotFoundError")
  );
}

const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** OpenCode's sortable identifier layout: 12 hex digits of time and counter, then 14 base62 characters. */
function identifier(
  timestamp: number,
  suffix: Uint8Array,
  descending: boolean,
) {
  const current = BigInt(timestamp) * 0x1000n + 1n;
  const value = descending ? ~current : current;
  let time = "";
  for (let index = 0; index < 6; index++)
    time += Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  return (
    time +
    Array.from(suffix.subarray(0, 14), (byte) => ALPHABET[byte % 62]).join("")
  );
}

export const newSessionID = () =>
  `ses_${identifier(Date.now(), randomBytes(14), true)}`;

export function messageID(created: number, seed: string) {
  return `msg_${identifier(created, createHash("sha256").update(seed).digest(), false)}`;
}

export async function getSessionIfFound(
  ctx: Ctx,
  sessionID: string,
  request?: CancellableRequest,
): Promise<Session | undefined> {
  try {
    return await ctx.session.get({ sessionID }, request);
  } catch (error) {
    if (isMissingSession(error)) return undefined;
    throw error;
  }
}
