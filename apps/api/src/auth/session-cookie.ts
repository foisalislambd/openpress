import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

export const ACCESS_COOKIE = 'op_access';
export const REFRESH_COOKIE = 'op_refresh';
export const CSRF_COOKIE = 'op_csrf';
export const SESSION_COOKIE = 'op_session';
export const OAUTH_STATE_COOKIE = 'op_oauth_state';

export function readCookie(req: Request, name: string) {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    if (key !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function wantsCookieSession(req: Request) {
  return req.get('x-openpress-client') === 'web';
}

export function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function writeSessionCookies(res: Response, tokens: { accessToken: string; refreshToken: string }) {
  const csrf = randomBytes(32).toString('base64url');
  const sameSite = cookieSameSite();
  const secure = sameSite === 'None' || cookieSecure();
  const locked = cookieAttrs(true, sameSite, secure);
  const readable = cookieAttrs(false, sameSite, secure);
  res.append('Set-Cookie', `${ACCESS_COOKIE}=${encodeURIComponent(tokens.accessToken)}; Max-Age=${15 * 60}; ${locked}`);
  res.append('Set-Cookie', `${REFRESH_COOKIE}=${encodeURIComponent(tokens.refreshToken)}; Max-Age=${7 * 24 * 60 * 60}; ${locked}`);
  res.append('Set-Cookie', `${CSRF_COOKIE}=${encodeURIComponent(csrf)}; Max-Age=${7 * 24 * 60 * 60}; ${readable}`);
  res.append('Set-Cookie', `${SESSION_COOKIE}=1; Max-Age=${7 * 24 * 60 * 60}; ${readable}`);
  return csrf;
}

export function clearSessionCookies(res: Response) {
  const sameSite = cookieSameSite();
  const secure = sameSite === 'None' || cookieSecure();
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE]) {
    res.append('Set-Cookie', `${name}=; Max-Age=0; ${cookieAttrs(true, sameSite, secure)}`);
  }
  for (const name of [CSRF_COOKIE, SESSION_COOKIE]) {
    res.append('Set-Cookie', `${name}=; Max-Age=0; ${cookieAttrs(false, sameSite, secure)}`);
  }
}

export function ensureCsrfCookie(req: Request, res: Response) {
  const existing = readCookie(req, CSRF_COOKIE);
  if (existing && existing.length >= 16) return existing;
  const csrf = randomBytes(32).toString('base64url');
  const sameSite = cookieSameSite();
  res.append(
    'Set-Cookie',
    `${CSRF_COOKIE}=${encodeURIComponent(csrf)}; Max-Age=${7 * 24 * 60 * 60}; ${cookieAttrs(false, sameSite, sameSite === 'None' || cookieSecure())}`,
  );
  return csrf;
}

function cookieAttrs(httpOnly: boolean, sameSite: 'Lax' | 'None', secure: boolean) {
  return `Path=/; SameSite=${sameSite}${httpOnly ? '; HttpOnly' : ''}${secure ? '; Secure' : ''}`;
}

function cookieSecure() {
  // Production session cookies are Secure unless the operator has
  // explicitly opted out for an http-only deployment.
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_HTTP_ORIGIN !== 'true') {
    return true;
  }
  const origin = firstOrigin(process.env.WEB_ORIGIN);
  const api = process.env.API_PUBLIC_URL ?? '';
  return origin.startsWith('https://') || api.startsWith('https://');
}

/** WEB_ORIGIN may be a comma list for CORS; cookies use the first. */
function firstOrigin(raw: string | undefined) {
  return (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean)[0] ?? '';
}

/**
 * Bind an OAuth flow to the browser that started it. The nonce also
 * travels inside the signed state token; the callback compares both.
 */
export function writeOAuthStateCookie(res: Response, nonce: string) {
  const sameSite = cookieSameSite();
  const secure = sameSite === 'None' || cookieSecure();
  res.append(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=${encodeURIComponent(nonce)}; Max-Age=600; Path=/api/auth/oauth; SameSite=${sameSite}; HttpOnly${secure ? '; Secure' : ''}`,
  );
}

export function clearOAuthStateCookie(res: Response) {
  const sameSite = cookieSameSite();
  const secure = sameSite === 'None' || cookieSecure();
  res.append(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=; Max-Age=0; Path=/api/auth/oauth; SameSite=${sameSite}; HttpOnly${secure ? '; Secure' : ''}`,
  );
}

function cookieSameSite(): 'Lax' | 'None' {
  try {
    const web = new URL(firstOrigin(process.env.WEB_ORIGIN) || 'http://localhost:3000');
    const api = new URL(process.env.API_PUBLIC_URL || `http://localhost:${process.env.PORT || 4000}`);
    if (registrable(web.hostname) !== registrable(api.hostname)) return 'None';
  } catch {
    return 'Lax';
  }
  return 'Lax';
}

function registrable(hostname: string) {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || isIp(host)) return host;
  const parts = host.split('.');
  return parts.slice(-2).join('.');
}

function isIp(host: string) {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
}

/**
 * Password-unlock cookie, one per post slug. The name encoding must stay
 * in sync with the web app (password-gate / [slug] page), which reads the
 * cookie server-side and forwards the token as x-openpress-unlock.
 */
export function unlockCookieName(slug: string): string {
  const encoded = encodeURIComponent(slug).replace(/_/g, '__').replace(/%/g, '_');
  return `op_unlock_${encoded}`;
}

/** Set the unlock token as an httpOnly cookie (1h, matching token TTL). */
export function writeUnlockCookie(res: Response, slug: string, token: string) {
  const sameSite = cookieSameSite();
  const secure = sameSite === 'None' || cookieSecure();
  res.append(
    'Set-Cookie',
    `${unlockCookieName(slug)}=${encodeURIComponent(token)}; Max-Age=3600; ${cookieAttrs(true, sameSite, secure)}`,
  );
}

/** Every unlock-cookie value on the request (any slug; verified later). */
export function readUnlockCookies(req: Request): string[] {
  const header = req.headers.cookie;
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (!part.slice(0, separator).trim().startsWith('op_unlock_')) continue;
    try {
      values.push(decodeURIComponent(part.slice(separator + 1).trim()));
    } catch {
      // Malformed cookie value: ignore it, verification would fail anyway.
    }
  }
  return values.slice(0, 20);
}
