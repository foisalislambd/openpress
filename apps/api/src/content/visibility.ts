import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

export type Visibility = 'PUBLIC' | 'PRIVATE' | 'PASSWORD';

export function redactPasswordContent<T extends { visibility: string; blocks: unknown[] }>(
  content: T,
  unlocked: boolean,
): T & { passwordRequired: boolean } {
  if (content.visibility !== 'PASSWORD' || unlocked) {
    return { ...content, passwordRequired: false };
  }
  return { ...content, blocks: [], passwordRequired: true };
}

export function signUnlock(secret: string, slug: string, now = Date.now(), ttlMs = 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({ slug, exp: now + ttlMs })).toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

let ephemeralSecret: string | undefined;

/**
 * Shared unlock-token secret: JWT_SECRET when set, otherwise an ephemeral
 * per-process secret (never a known fallback; tokens die on restart).
 * Content and comments must agree, so both resolve it here.
 */
export function unlockSecret(configured?: string): string {
  // First caller with a configured secret pins it for the process, so a
  // ConfigService-loaded .env and process.env can never disagree.
  if (configured) ephemeralSecret = configured;
  if (ephemeralSecret) return ephemeralSecret;
  ephemeralSecret = process.env.JWT_SECRET || randomBytes(32).toString('hex');
  return ephemeralSecret;
}

export function verifyUnlock(
  secret: string,
  token: string | string[] | undefined,
  slug: string,
  now = Date.now(),
): boolean {
  if (Array.isArray(token)) return token.some((value) => verifyUnlock(secret, value, slug, now));
  if (!token || !secret) return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      slug?: string;
      exp?: number;
    };
    return data.slug === slug && typeof data.exp === 'number' && data.exp > now;
  } catch {
    return false;
  }
}

export function isDueForPublish(status: string, scheduledAt: Date | string | null, now: Date) {
  if (status !== 'SCHEDULED' || !scheduledAt) return false;
  const when = scheduledAt instanceof Date ? scheduledAt : new Date(scheduledAt);
  return !Number.isNaN(when.getTime()) && when.getTime() <= now.getTime();
}

/** Past schedule = publish now; published with a future date = scheduled. */
export function normalizeSchedule(
  status: string,
  scheduledAt: Date | string | null | undefined,
  now = new Date(),
): { status: string; scheduledAt: Date | null } {
  const when = scheduledAt ? new Date(scheduledAt) : null;
  const valid = when && !Number.isNaN(when.getTime()) ? when : null;
  if (status === 'SCHEDULED' && valid && valid.getTime() <= now.getTime()) {
    return { status: 'PUBLISHED', scheduledAt: valid };
  }
  if (status === 'PUBLISHED' && valid && valid.getTime() > now.getTime()) {
    return { status: 'SCHEDULED', scheduledAt: valid };
  }
  return { status, scheduledAt: valid };
}
