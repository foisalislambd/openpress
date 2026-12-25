import type { JwtService } from '@nestjs/jwt';
import type { DbService } from '../db/db.service';
import { SESSION_ABSOLUTE_MAX_MS } from './auth-policy';
import { ACCESS_COOKIE, readCookie } from './session-cookie';

/**
 * The one place that decides whether a presented JWT is a signed-in
 * session. Every surface that accepts a bearer token or session cookie
 * outside the Passport strategy (plugin GraphQL mutations, plugin REST
 * auth routes, comments, WP REST) must use this instead of verifying
 * the signature alone: MFA tickets and OAuth state tokens are signed
 * with the same secret, and a revoked session's access token stays
 * cryptographically valid until it expires.
 *
 * A token counts as a session only when it carries purpose "access",
 * a subject, and a session id whose row exists, is not revoked, and
 * is inside the absolute session lifetime.
 */
export interface SessionClaims {
  sub: string;
  email?: string;
  role?: string;
  sid: string;
  purpose: 'access';
  iat?: number;
  exp?: number;
}

/** Shape check only; does not verify signature or revocation. */
export function isAccessTokenPayload(payload: unknown): payload is SessionClaims {
  if (!payload || typeof payload !== 'object') return false;
  const claims = payload as Record<string, unknown>;
  return (
    claims.purpose === 'access' &&
    typeof claims.sub === 'string' &&
    claims.sub.length > 0 &&
    typeof claims.sid === 'string' &&
    claims.sid.length > 0
  );
}

/** Throws unless the payload is an access-token payload. */
export function assertPurpose(payload: unknown, purpose: string): void {
  const actual =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>).purpose
      : undefined;
  if (actual !== purpose) {
    throw new Error(`Expected a ${purpose} token`);
  }
}

/**
 * Validate already-verified claims against the session table.
 * Returns the claims when the session is live, otherwise null.
 */
export async function validateSessionClaims(
  db: Pick<DbService, 'one'>,
  payload: unknown,
): Promise<SessionClaims | null> {
  if (!isAccessTokenPayload(payload)) return null;
  const session = await db.one<{ id: string }>(
    `SELECT id FROM user_sessions
     WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
       AND "createdAt" > now() - ($3::bigint * interval '1 millisecond')`,
    [payload.sid, payload.sub, SESSION_ABSOLUTE_MAX_MS],
  );
  return session ? payload : null;
}

/**
 * Verify a raw token end to end: signature, purpose, subject, and
 * live session. Returns null for anything that is not a signed-in
 * session (MFA ticket, OAuth state, refresh token, revoked session,
 * expired or malformed token).
 */
export async function validateSessionToken(
  deps: { jwt: Pick<JwtService, 'verifyAsync'>; db: Pick<DbService, 'one'> },
  token: string | undefined | null,
): Promise<SessionClaims | null> {
  if (!token) return null;
  let payload: unknown;
  try {
    payload = await deps.jwt.verifyAsync(token);
  } catch {
    return null;
  }
  return validateSessionClaims(deps.db, payload);
}

/** Bearer token first, then the access cookie, as the strategy does. */
export function extractSessionToken(req: {
  headers: Record<string, string | string[] | undefined>;
  header?: (name: string) => string | undefined;
}): string | undefined {
  const header =
    req.header?.('authorization') ??
    (typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
  if (header?.startsWith('Bearer ')) return header.slice('Bearer '.length).trim();
  return readCookie(req as never, ACCESS_COOKIE);
}
