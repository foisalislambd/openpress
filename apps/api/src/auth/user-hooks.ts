import type { HooksService } from '../hooks/hooks.service';
import { firstWebOrigin, isSafeAvatarUrl } from './auth-policy';

/**
 * Shared validation for the user/auth/avatar hook wave (H2 slice A).
 * Plugin filter results are untrusted input: every helper here either
 * keeps the core value or accepts a bounded, shape-checked replacement.
 * Payloads built with these helpers never carry password hashes,
 * reset/verification tokens, or other secrets.
 */

const MAX_ERRORS = 20;
const MAX_ERROR_LENGTH = 500;

/** Extract a bounded string list from a filter result (array or {errors}). */
export function hookErrorList(result: unknown): string[] | null {
  const raw = Array.isArray(result)
    ? result
    : result && typeof result === 'object' && Array.isArray((result as { errors?: unknown }).errors)
      ? ((result as { errors: unknown[] }).errors)
      : null;
  if (!raw) return null;
  const errors: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, MAX_ERROR_LENGTH);
    if (text && !errors.includes(text)) errors.push(text);
    if (errors.length >= MAX_ERRORS) break;
  }
  return errors;
}

/**
 * Core validation errors are a floor: a plugin may add errors through
 * registration.errors / user.profile_errors but never remove a core
 * error (that would let a plugin waive password/URL validation).
 */
export function mergeHookErrors(core: string[], result: unknown): string[] {
  const added = hookErrorList(result) ?? [];
  return [...core, ...added.filter((error) => !core.includes(error))].slice(0, MAX_ERRORS);
}

/** A short display string from a filter result (string or {field}). */
export function hookText(
  result: unknown,
  field: string,
  fallback: string,
  maxLength: number,
): string {
  const raw =
    typeof result === 'string'
      ? result
      : result && typeof result === 'object'
        ? (result as Record<string, unknown>)[field]
        : undefined;
  if (typeof raw !== 'string') return fallback;
  const text = raw.trim().slice(0, maxLength);
  return text || fallback;
}

/**
 * avatar.url: value {url, userId, size}; a plugin may return the same
 * shape or a bare URL string. Only http(s) or site-relative URLs are
 * accepted (same rule as a stored avatar); anything else keeps the
 * original. A null avatar stays null unless a valid URL is supplied.
 */
export async function filterAvatarUrl(
  hooks: HooksService,
  userId: string,
  url: string | null,
  size = 96,
): Promise<string | null> {
  const result = await hooks.applyFilters('avatar.url', { url, userId, size });
  const candidate =
    typeof result === 'string'
      ? result
      : result && typeof result === 'object'
        ? (result as { url?: unknown }).url
        : undefined;
  if (typeof candidate !== 'string') return url;
  const next = candidate.trim();
  if (!next) return url;
  return isSafeAvatarUrl(next) ? next : url;
}

/**
 * Open-redirect-safe redirect target: a site-relative path, or an
 * absolute URL on the configured web origin (reduced to its path).
 * Protocol-relative, backslash, control-character, and off-origin
 * targets keep the fallback.
 */
export function safeRedirectPath(result: unknown, fallback: string): string {
  const raw =
    typeof result === 'string'
      ? result
      : result && typeof result === 'object'
        ? (result as { url?: unknown }).url
        : undefined;
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim().slice(0, 2048);
  if (!value || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return fallback;
  try {
    if (value.startsWith('/')) {
      if (value.startsWith('//')) return fallback;
      const parsed = new URL(value, 'http://openpress.invalid');
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    const parsed = new URL(value);
    const origin = new URL(firstWebOrigin(process.env.WEB_ORIGIN));
    if (parsed.origin !== origin.origin) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}` || fallback;
  } catch {
    return fallback;
  }
}

export interface HookMail {
  to: string;
  subject: string;
  text: string;
}

/**
 * Apply a mail-content filter (user.welcome_email /
 * user.email_change_notice) to an actual outgoing payload.
 *
 * - The recipient is never taken from the filter result: a plugin may
 *   rewrite subject/text but cannot redirect account mail (which may
 *   carry a set-password link) to another address.
 * - `secretLink` (reset/verification URL) is replaced with a
 *   {{link}} placeholder before the filter runs, so the token never
 *   reaches plugin code, and restored afterwards. If the plugin drops
 *   the placeholder, the link is appended so the mail still works.
 */
export async function filterHookMail(
  hooks: HooksService,
  hook: string,
  mail: HookMail,
  extra: Record<string, unknown> = {},
  secretLink?: string,
): Promise<HookMail> {
  const placeholder = '{{link}}';
  const exposedText =
    secretLink && mail.text.includes(secretLink)
      ? mail.text.replaceAll(secretLink, placeholder)
      : mail.text;
  const result = await hooks.applyFilters(hook, {
    to: mail.to,
    subject: mail.subject,
    text: exposedText,
    ...extra,
  });
  let subject = mail.subject;
  let text = exposedText;
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    if (typeof record.subject === 'string') {
      const next = record.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
      if (next) subject = next;
    }
    if (typeof record.text === 'string') {
      const next = record.text.slice(0, 10_000);
      if (next.trim()) text = next;
    }
  }
  if (secretLink) {
    if (!text.includes(placeholder)) text = `${text.trimEnd()}\n\n${placeholder}`;
    text = text.replaceAll(placeholder, secretLink);
  }
  return { to: mail.to, subject, text };
}

/** Deny-only boolean filter: only an explicit false (or {allow:false}) denies. */
export function hookDenied(result: unknown): boolean {
  if (result === false) return true;
  return Boolean(
    result &&
      typeof result === 'object' &&
      (result as { allow?: unknown }).allow === false,
  );
}
