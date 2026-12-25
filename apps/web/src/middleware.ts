import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Public-path lookups (redirects / permalinks / rewrite rules) must never
// gate page rendering on a slow API: each lookup gets a short timeout and
// the middleware fails open. Static assets and API-rewritten paths are
// excluded in the matcher below so they pay no lookup at all.
const LOOKUP_TIMEOUT_MS = 400;

async function lookup<T>(url: string, cookie?: string | null): Promise<T | null> {
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      headers: cookie ? { cookie } : undefined,
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch (err) {
    // Timeout or API down: render the public site without the lookup.
    console.error(`Middleware lookup failed for ${url}:`, err);
    return null;
  }
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname.startsWith('/admin') || pathname.startsWith('/api') || pathname.startsWith('/_next')) {
    return NextResponse.next();
  }
  const api = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';
  const encodedPath = encodeURIComponent(pathname);

  // Maintenance, redirects and permalink resolution are independent; run
  // them together so a public page pays one lookup round-trip, not three.
  // Maintenance / coming-soon mode: visitors get a real 503 with
  // Retry-After; admins bypass (the API verifies the session cookie we
  // forward). Fail-open on lookup errors, like the other lookups.
  const [maintenance, redirectData, resolved] = await Promise.all([
    lookup<{
      enabled?: boolean;
      bypass?: boolean;
      message?: string;
      retryAfterSeconds?: number;
    }>(`${api}/api/ops/maintenance`, request.headers.get('cookie')),
    lookup<{ to?: string | null; statusCode?: number }>(
      `${api}/api/redirects/lookup?path=${encodedPath}`,
    ),
    lookup<{ action?: string; slug?: string; to?: string; statusCode?: number }>(
      `${api}/api/permalinks/resolve?path=${encodedPath}`,
    ),
  ]);
  if (maintenance?.enabled && !maintenance.bypass) {
    const message = escapeHtml(maintenance.message || 'We are doing a little maintenance. Please check back soon.');
    return new NextResponse(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Maintenance</title></head>` +
        `<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:1rem;text-align:center">` +
        `<main><h1>Briefly unavailable</h1><p>${message}</p></main></body></html>`,
      {
        status: 503,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'retry-after': String(maintenance.retryAfterSeconds || 3600),
          'cache-control': 'no-store',
        },
      },
    );
  }

  // Inactive-theme live preview (?theme=<id>): only for signed-in users
  // who may edit themes. The API verifies the forwarded session cookie;
  // on success the choice travels as a request header the site layout
  // reads. Anonymous visitors silently get the active theme.
  const previewTheme = request.nextUrl.searchParams.get('theme');
  if (previewTheme && /^[a-z0-9][a-z0-9-_]{0,40}$/.test(previewTheme)) {
    const check = await lookup<{ ok?: boolean; theme?: string }>(
      `${api}/api/themes/site-editor/preview-check?theme=${encodeURIComponent(previewTheme)}`,
      request.headers.get('cookie'),
    );
    if (check?.ok && check.theme === previewTheme) {
      const headers = new Headers(request.headers);
      headers.set('x-op-preview-theme', previewTheme);
      return NextResponse.next({ request: { headers } });
    }
  }

  const redirect = safeInternalPath(redirectData?.to, request);
  if (redirect) return NextResponse.redirect(redirect, redirectData?.statusCode || 301);

  if (resolved?.action === 'redirect' && resolved.to) {
    const target = safeInternalPath(resolved.to, request);
    if (target) return NextResponse.redirect(target, resolved.statusCode || 301);
  }
  if (resolved?.action === 'rewrite' && resolved.slug) {
    const slugPath = safeInternalPath(`/${resolved.slug}`, request);
    if (slugPath) {
      const url = request.nextUrl.clone();
      url.pathname = slugPath.pathname;
      return NextResponse.rewrite(url);
    }
  }
  if (resolved) {
    const matched = await lookup<{ rewriteTo?: string | null }>(
      `${api}/api/rewrite/match?path=${encodedPath}`,
    );
    if (matched?.rewriteTo && matched.rewriteTo !== pathname) {
      const target = safeInternalPath(matched.rewriteTo, request);
      if (target) {
        const url = request.nextUrl.clone();
        url.pathname = target.pathname;
        url.search = target.search;
        return NextResponse.rewrite(url);
      }
    }
  }
  return NextResponse.next();
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function safeInternalPath(value: string | null | undefined, request: NextRequest) {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  // Reject dot segments in any encoding (`..`, `%2e%2e`, `.%2e`, ...).
  for (const segment of value.split(/[/?#]/)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('\\')) return null;
  }
  const url = new URL(value, request.url);
  if (url.origin !== request.nextUrl.origin) return null;
  return url;
}

export const config = {
  matcher: [
    // Skip Next internals, API-rewritten paths (uploads/feed/sitemap/robots),
    // and anything that looks like a static file (has an extension).
    '/((?!_next/|api/|admin/|uploads/|feed$|feed/|sitemaps/|oembed$|sitemap\.xml$|robots\.txt$|favicon\.ico$|.*\.[a-zA-Z0-9]{1,10}$).*)',
  ],
};
