import { ONECOM_IMAP_HOST, ONECOM_IMAP_PORT } from "@/lib/inbox-format";

export type ImapFailureCategory = "auth" | "dns" | "timeout" | "tls" | "protocol" | "other";

export type ImapFailureLog = {
  category: ImapFailureCategory;
  message: string;
  code?: string;
  serverResponse?: string;
  host: string;
  port: number;
};

export type ImapFailure = {
  category: ImapFailureCategory;
  reason: string;
  log: ImapFailureLog;
};

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EADDRINFO"]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "ETIME", "ERR_SOCKET_CONNECTION_TIMEOUT"]);
const TLS_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION",
  "EPROTO",
]);

export class ImapReadError extends Error {
  readonly category: ImapFailureCategory;
  readonly reason: string;
  readonly log: ImapFailureLog;

  constructor(failure: ImapFailure) {
    super(failure.reason);
    this.name = "ImapReadError";
    this.category = failure.category;
    this.reason = failure.reason;
    this.log = failure.log;
  }
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function redact(value: string, secrets: string[]): string {
  let out = value.replace(/\s+/g, " ").trim();
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out.slice(0, 300);
}

function readField(error: object, key: string): string {
  const value = (error as Record<string, unknown>)[key];
  return textOf(value);
}

export function describeImapFailure(
  error: unknown,
  options?: { host?: string; port?: number; secrets?: string[] },
): ImapFailure {
  const host = options?.host || ONECOM_IMAP_HOST;
  const port = options?.port || ONECOM_IMAP_PORT;
  const secrets = options?.secrets ?? [];
  const err = error instanceof Error ? error : new Error(textOf(error) || "IMAP failed");
  const record = error && typeof error === "object" ? error : {};
  const code = readField(record, "code") || readField(record, "serverResponseCode");
  const responseStatus = readField(record, "responseStatus");
  const serverResponse = redact(
    readField(record, "responseText") || (typeof (record as { response?: unknown }).response === "string"
      ? textOf((record as { response?: unknown }).response)
      : ""),
    secrets,
  );
  const message = redact(err.message || "IMAP failed", secrets);
  const blob = `${message} ${code} ${serverResponse} ${responseStatus}`;
  const authenticationFailed = (record as { authenticationFailed?: boolean }).authenticationFailed === true;

  let category: ImapFailureCategory = "other";
  if (
    authenticationFailed ||
    /AUTHENTICATIONFAILED|AUTHORIZATIONFAILED/i.test(code) ||
    /auth|login|credential/i.test(blob)
  ) {
    category = "auth";
  } else if (DNS_CODES.has(code) || /ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(blob)) {
    category = "dns";
  } else if (TIMEOUT_CODES.has(code) || /timed out|timeout|ETIMEDOUT/i.test(blob)) {
    category = "timeout";
  } else if (TLS_CODES.has(code) || /certificate|tls|ssl|handshake|altnames/i.test(blob)) {
    category = "tls";
  } else if (responseStatus === "NO" || responseStatus === "BAD" || serverResponse) {
    category = "protocol";
  }

  const parts = [message];
  if (code && !message.includes(code)) parts.push(code);
  if (serverResponse && !message.includes(serverResponse)) parts.push(serverResponse);
  const reason = redact(`${category}: ${parts.join(" — ")} (${host}:${port})`, secrets);

  const log: ImapFailureLog = { category, message, host, port };
  if (code) log.code = code;
  if (serverResponse) log.serverResponse = serverResponse;
  return { category, reason, log };
}

export function imapFailureFrom(error: unknown): ImapFailure {
  if (error instanceof ImapReadError) {
    return { category: error.category, reason: error.reason, log: error.log };
  }
  return describeImapFailure(error);
}
