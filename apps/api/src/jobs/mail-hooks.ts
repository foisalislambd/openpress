/**
 * Pure helpers for the H4 mail hooks (mail.from, mail.from_name,
 * mail.content_type, mail.transport, mail.sent, mail.failed).
 *
 * Safety model: the transport filter only ever sees a redacted config
 * (host/port/secure/from). The SMTP user and password stay in core:
 * they are never placed in a hook payload and a filter result can
 * never supply them. Invalid results fall back to core values.
 */

export interface MailTransportConfig {
  host: string;
  port: number;
  secure: boolean;
  from: string;
}

/** Single mailbox address, no display name, no header injection. */
export function isValidMailFrom(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const address = value.trim();
  if (!address || address.length > 254) return false;
  if (/[\s<>"'(),;:\\[\]\u0000-\u001f\u007f]/.test(address)) return false;
  return /^[^\s@]+@[^\s@]+$/.test(address);
}

/** Display name with header-breakout characters stripped, capped. */
export function sanitizeMailFromName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.replace(/[<>"\r\n\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
}

/**
 * mail.content_type accepts exactly 'text' or 'html' (case-insensitive).
 * Anything else (including full MIME types) is invalid and the caller
 * keeps the core type.
 */
export function normalizeMailContentType(value: unknown): 'text' | 'html' | null {
  if (typeof value !== 'string') return null;
  const type = value.trim().toLowerCase();
  return type === 'text' || type === 'html' ? type : null;
}

/**
 * The config handed to the mail.transport filter: non-secret fields
 * only. User/password/auth are deliberately absent, so there is
 * nothing for a plugin to read or echo back.
 */
export function redactMailTransportConfig(
  config: MailTransportConfig & Record<string, unknown>,
): MailTransportConfig {
  return {
    host: String(config.host ?? ''),
    port: Number(config.port) || 587,
    secure: config.secure === true,
    from: String(config.from ?? ''),
  };
}

function isValidMailHost(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const host = value.trim();
  if (!host || host.length > 253) return false;
  // Hostname, IPv4, or bracketed/bare IPv6 literal; no credentials,
  // paths, whitespace or header breakouts.
  return /^[a-zA-Z0-9._-]+$/.test(host) || /^\[?[0-9a-fA-F:]+\]?$/.test(host);
}

/**
 * Merge a mail.transport filter result over the core config. Only
 * host/port/secure/from are plugin-changeable, each validated on its
 * own (an invalid field falls back to core, the rest still apply).
 * `password`, `user`, `auth` and any other keys in the result are
 * ignored: core credentials always win. Accepts the config directly
 * or wrapped as `{ config }`.
 */
export function mergeMailTransportConfig(
  core: MailTransportConfig,
  result: unknown,
): MailTransportConfig {
  const candidate =
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    'config' in (result as Record<string, unknown>) &&
    typeof (result as { config: unknown }).config === 'object'
      ? ((result as { config: Record<string, unknown> }).config)
      : result;
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ...core };
  }
  const record = candidate as Record<string, unknown>;
  const next = { ...core };
  if (isValidMailHost(record.host)) next.host = record.host.trim();
  const port = Number(record.port);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) next.port = port;
  if (typeof record.secure === 'boolean') next.secure = record.secure;
  if (isValidMailFrom(record.from)) next.from = record.from.trim();
  return next;
}

/**
 * Error text for the mail.failed action: capped, with any known
 * secret (SMTP password/user) scrubbed out in case the transport
 * error echoed it. The message body is never included.
 */
export function scrubMailError(error: unknown, secrets: string[] = []): string {
  let message = error instanceof Error ? error.message : String(error ?? 'send failed');
  for (const secret of secrets) {
    if (secret && secret.length >= 3) message = message.split(secret).join('[redacted]');
  }
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
}
