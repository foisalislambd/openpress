import type { MetadataRoute } from 'next';

/** Validated absolute origin from a settings/env candidate, if usable. */
function originOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/**
 * Site origin from settings (siteUrl/homeUrl) first, then the
 * NEXT_PUBLIC_SITE_URL env fallback. Settings are fetched no-store so
 * an admin origin change is reflected on the next robots.txt request;
 * any failure falls back to env-only behaviour.
 */
async function siteOrigin(): Promise<string | undefined> {
  try {
    const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
    const res = await fetch(`${api}/api/settings`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const settings = (await res.json()) as Record<string, unknown>;
      const fromSettings = originOf(settings.siteUrl) ?? originOf(settings.homeUrl);
      if (fromSettings) return fromSettings;
    }
  } catch {
    // API unreachable: env fallback below.
  }
  return originOf(process.env.NEXT_PUBLIC_SITE_URL);
}

export default async function robots(): Promise<MetadataRoute.Robots> {
  const origin = await siteOrigin();
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      // /search stays crawlable so crawlers can see its noindex meta.
      disallow: ['/admin', '/admin/', '/api/'],
    },
    // /sitemap.xml is the sitemap index, rewritten to the API in
    // next.config.ts. Only advertise it with an absolute URL when the
    // site origin is known.
    ...(origin ? { sitemap: `${origin}/sitemap.xml` } : {}),
  };
}
