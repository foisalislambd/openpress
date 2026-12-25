'use client';

// Admin API client. The session lives in httpOnly cookies on the API origin.
// The CSRF token is returned in JSON (the web origin cannot read the API
// cookie) and echoed on mutating requests. It is kept in memory only, never
// in sessionStorage/localStorage, so a stray script cannot lift it from
// storage; it is refetched from /auth/csrf when missing or rejected.

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
const LEGACY_CSRF_KEY = 'op_csrf';
const SESSION_KEY = 'op_signed_in';

let csrfMemory: string | null = null;
let csrfInFlight: Promise<string | null> | null = null;
let refreshInFlight: Promise<boolean> | null = null;
let migrated = false;

function rememberCsrf(token: string | undefined) {
  if (!token) return;
  csrfMemory = token;
  if (typeof window !== 'undefined') sessionStorage.removeItem(LEGACY_CSRF_KEY);
}

/** Non-sensitive hint so public pages can skip the /auth/me probe when signed out. */
function rememberSignedIn(signedIn: boolean) {
  if (typeof window === 'undefined') return;
  if (signedIn) {
    sessionStorage.setItem(SESSION_KEY, '1');
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${SESSION_KEY}=1; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax${secure}`;
  } else {
    sessionStorage.removeItem(SESSION_KEY);
    document.cookie = `${SESSION_KEY}=; Path=/; Max-Age=0; SameSite=Lax`;
  }
}

export function getToken() {
  if (typeof window === 'undefined') return null;
  if (sessionStorage.getItem(SESSION_KEY) === '1') return 'cookie';
  return document.cookie.split('; ').some((part) => part === `${SESSION_KEY}=1`) ? 'cookie' : null;
}

/**
 * The web client only supports the httpOnly-cookie session. If the API ever
 * returns bearer tokens instead of setting cookies, fail loudly rather than
 * pretending login worked and bouncing back to the login screen.
 */
export function setTokens(accessToken?: string, refreshToken?: string) {
  if (accessToken || refreshToken) {
    throw new Error(
      'The server did not establish a cookie session for the web admin. Please try signing in again or contact the site administrator.',
    );
  }
  rememberSignedIn(true);
  localStorage.removeItem('op_token');
  localStorage.removeItem('op_refresh');
}

export async function clearTokens() {
  const csrf = (await ensureCsrf()) ?? csrfMemory;
  rememberSignedIn(false);
  sessionStorage.removeItem(LEGACY_CSRF_KEY);
  localStorage.removeItem('op_token');
  localStorage.removeItem('op_refresh');
  csrfMemory = null;
  await fetch(`${API_URL}/api/auth/logout`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenPress-Client': 'web',
      ...(csrf ? { 'X-OpenPress-CSRF': csrf } : {}),
    },
  }).catch((err) => {
    console.error('Logout request failed; local session hint cleared anyway.', err);
  });
}

async function fetchCsrf(): Promise<string | null> {
  const res = await fetch(`${API_URL}/api/auth/csrf`, {
    credentials: 'include',
    headers: { 'X-OpenPress-Client': 'web' },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { csrfToken?: string };
  rememberCsrf(data.csrfToken);
  return data.csrfToken ?? null;
}

/** Single-flight: concurrent callers share one /auth/csrf request. */
function ensureCsrf(force = false): Promise<string | null> {
  if (!force && csrfMemory) return Promise.resolve(csrfMemory);
  if (force) csrfMemory = null;
  if (!csrfInFlight) {
    csrfInFlight = fetchCsrf()
      .catch((err) => {
        console.error('Failed to fetch CSRF token.', err);
        return null;
      })
      .finally(() => {
        csrfInFlight = null;
      });
  }
  return csrfInFlight;
}

async function migrateLocalTokens() {
  if (migrated || typeof window === 'undefined') return;
  migrated = true;
  const refresh = localStorage.getItem('op_refresh');
  localStorage.removeItem('op_token');
  localStorage.removeItem('op_refresh');
  sessionStorage.removeItem(LEGACY_CSRF_KEY);
  if (!refresh) return;
  const res = await fetch(`${API_URL}/api/auth/refresh`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-OpenPress-Client': 'web' },
    body: JSON.stringify({ refreshToken: refresh }),
  });
  if (!res.ok) return;
  const data = (await res.json()) as { csrfToken?: string };
  rememberCsrf(data.csrfToken);
  rememberSignedIn(true);
}

async function doRefresh(): Promise<boolean> {
  const csrf = await ensureCsrf();
  const res = await fetch(`${API_URL}/api/auth/refresh`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenPress-Client': 'web',
      ...(csrf ? { 'X-OpenPress-CSRF': csrf } : {}),
    },
    body: '{}',
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { csrfToken?: string };
  rememberCsrf(data.csrfToken);
  rememberSignedIn(true);
  return true;
}

/** Single-flight: rotating refresh tokens must not be raced by parallel 401s. */
function tryRefresh(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh()
      .catch((err) => {
        console.error('Session refresh failed.', err);
        return false;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

const FORCED_HEADERS = new Set(['x-openpress-csrf', 'x-openpress-client', 'x-openpress-site']);

export async function apiFetch(path: string, options: RequestInit = {}, retried = false): Promise<Response> {
  await migrateLocalTokens();
  const method = (options.method ?? 'GET').toUpperCase();
  const mutating = method !== 'GET' && method !== 'HEAD';
  const csrf = mutating ? await ensureCsrf() : csrfMemory;
  // Caller headers first; CSRF/client/site headers are forced afterwards and
  // cannot be overridden by a caller.
  const callerHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries((options.headers as Record<string, string>) ?? {})) {
    if (!FORCED_HEADERS.has(name.toLowerCase())) callerHeaders[name] = value;
  }
  const site = typeof window !== 'undefined' ? localStorage.getItem('op_site') : null;
  const headers: Record<string, string> = {
    ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    ...callerHeaders,
    'X-OpenPress-Client': 'web',
    ...(csrf && mutating ? { 'X-OpenPress-CSRF': csrf } : {}),
    ...(site ? { 'X-OpenPress-Site': site } : {}),
  };
  const res = await fetch(`${API_URL}/api${path}`, { ...options, headers, credentials: 'include' });
  if (retried || path === '/auth/refresh') return res;
  if (res.status === 401) {
    if (await tryRefresh()) return apiFetch(path, options, true);
    return res;
  }
  if (res.status === 403 && mutating) {
    // Only a CSRF rejection is retryable: drop the stale token, refetch, and
    // replay once. A genuine permission 403 is returned to the caller as-is.
    const text = await res.clone().text().catch(() => '');
    if (/csrf/i.test(text)) {
      await ensureCsrf(true);
      return apiFetch(path, options, true);
    }
  }
  return res;
}

export async function api<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (body && typeof body === 'object' && typeof (body as { csrfToken?: unknown }).csrfToken === 'string') {
    rememberCsrf((body as { csrfToken: string }).csrfToken);
    if ((body as { cookie?: boolean }).cookie) rememberSignedIn(true);
  }
  if (!res.ok) {
    const error = new Error(
      Array.isArray(body.message) ? body.message.join(', ') : body.message || `Request failed (${res.status})`,
    ) as Error & { status: number };
    error.status = res.status;
    throw error;
  }
  if (res.status === 204) return undefined as T;
  return body as T;
}
