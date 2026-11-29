import { createHash, timingSafeEqual } from "node:crypto";

export type InboxSession = "admin" | "other" | "none";

export function inboxTokensEqual(provided: string, expected: string): boolean {
  const left = createHash("sha256").update(provided, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

export function bearerToken(authorization: string | null | undefined): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}

/**
 * Admin session or INBOX_READ_TOKEN. An empty token disables bearer access.
 * A wrong token still allows an admin session. This check cannot send mail.
 */
export function decideInboxAccess(input: {
  authorization: string | null;
  configuredToken: string | null | undefined;
  session: InboxSession;
}): { ok: true; via: "token" | "session" } | { ok: false; status: 401 | 403; error: string } {
  const presented = bearerToken(input.authorization);
  const expected = (input.configuredToken ?? "").trim();
  if (presented && expected && inboxTokensEqual(presented, expected)) {
    return { ok: true, via: "token" };
  }
  if (input.session === "admin") return { ok: true, via: "session" };
  if (input.session === "other") return { ok: false, status: 403, error: "Forbidden." };
  return { ok: false, status: 401, error: "Unauthorized." };
}
