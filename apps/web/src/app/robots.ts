import type { MetadataRoute } from 'next';

/** Validated absolute site origin from the environment, if configured. */
function siteOrigin(): string | undefined {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export default function robots(): MetadataRoute.Robots {
  const origin = siteOrigin();
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      // /search stays crawlable so crawlers can see its noindex meta.
      disallow: ['/admin', '/admin/', '/api/'],
    },
    // /sitemap.xml is rewritten to the API sitemap in next.config.ts. Only
    // advertise it with an absolute URL when the site origin is configured.
    ...(origin ? { sitemap: `${origin}/sitemap.xml` } : {}),
  };
}
