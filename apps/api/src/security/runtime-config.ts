const WEAK_SECRETS = new Set([
  '',
  'secret',
  'change-me',
  'change-me-too',
  'change-me-in-production',
  'change-me-too-in-production',
  'openpress-dev-secret',
]);

export function assertRuntimeConfig(env: NodeJS.ProcessEnv = process.env) {
  if (env.NODE_ENV !== 'production') return;
  const jwt = env.JWT_SECRET ?? '';
  const refresh = env.JWT_REFRESH_SECRET ?? '';
  if (jwt.length < 32 || WEAK_SECRETS.has(jwt)) {
    throw new Error('JWT_SECRET must be a unique secret of at least 32 characters in production');
  }
  if (refresh.length < 32 || WEAK_SECRETS.has(refresh) || refresh === jwt) {
    throw new Error('JWT_REFRESH_SECRET must be a different secret of at least 32 characters in production');
  }
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required in production');
  const origins = (env.WEB_ORIGIN ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!origins.length || origins.some((origin) => origin === 'true' || origin === '*')) {
    throw new Error('WEB_ORIGIN must be the public site origin in production');
  }
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error('WEB_ORIGIN must be a valid origin URL in production');
    }
    // Session cookies and HSTS assume TLS. An http deployment must
    // opt out explicitly so the downgrade is a decision, not a typo.
    if (parsed.protocol !== 'https:' && env.ALLOW_HTTP_ORIGIN !== 'true') {
      throw new Error(
        'WEB_ORIGIN must use https in production (set ALLOW_HTTP_ORIGIN=true only for an http-only deployment)',
      );
    }
  }
}

const DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:4000',
  'http://127.0.0.1:4000',
];

export function corsOrigin(env: NodeJS.ProcessEnv = process.env): boolean | string[] {
  const raw = env.WEB_ORIGIN?.trim();
  // Never reflect arbitrary origins with credentials, even in dev:
  // an exposed dev instance would hand any site a credentialed API.
  if (!raw) return env.NODE_ENV === 'production' ? [] : [...DEV_ORIGINS];
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * Express "trust proxy" from TRUST_PROXY. Unset trusts nothing (the
 * socket address is the client). "1"/"true" trusts one hop, a number
 * trusts that many hops, and a comma list is passed through as
 * trusted addresses/subnets. Behind a reverse proxy this must be set
 * or every client shares the proxy's rate-limit bucket and session IP.
 */
export function trustProxy(env: NodeJS.ProcessEnv = process.env): boolean | number | string[] {
  const raw = env.TRUST_PROXY?.trim();
  if (!raw || raw === 'false' || raw === '0') return false;
  if (raw === 'true') return 1;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}
