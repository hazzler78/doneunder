import { bearerToken, inboxTokensEqual } from "@/lib/inbox-auth";

/** Tool calls allowed per minute for the single MCP token. */
export const MCP_RATE_LIMIT_PER_MINUTE = 60;

/**
 * MCP_ACCESS_TOKEN only. An empty value disables the connector.
 * INBOX_READ_TOKEN is a different secret and must not be accepted here.
 */
export function decideMcpAccess(
  authorization: string | null | undefined,
  configuredToken: string | null | undefined,
): { ok: true } | { ok: false; status: 401; error: string } {
  const expected = (configuredToken ?? "").trim();
  if (!expected) return { ok: false, status: 401, error: "Unauthorized." };
  const presented = bearerToken(authorization);
  if (!presented || !inboxTokensEqual(presented, expected)) {
    return { ok: false, status: 401, error: "Unauthorized." };
  }
  return { ok: true };
}

export function mcpRateAllows(callsInLastMinute: number): boolean {
  return callsInLastMinute < MCP_RATE_LIMIT_PER_MINUTE;
}
