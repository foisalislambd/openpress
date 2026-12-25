/**
 * robots.txt is served by the API so the robots_txt plugin filter and
 * the private-blog (blogPublic=false) disallow apply. This route only
 * proxies that text, forwarding the site-identifying headers the API
 * site middleware reads; if the API is unreachable it falls back to the
 * previous static rules.
 */
export async function GET(request: Request): Promise<Response> {
  const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
  try {
    const headers: Record<string, string> = {};
    const host = request.headers.get('host');
    if (host) headers['x-openpress-host'] = host;
    const site = request.headers.get('x-openpress-site');
    if (site) headers['x-openpress-site'] = site;
    const res = await fetch(`${api}/api/robots.txt`, {
      cache: 'no-store',
      headers,
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      return new Response(await res.text(), {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  } catch {
    // API unreachable: static fallback below.
  }
  return new Response(
    [
      'User-agent: *',
      'Allow: /',
      // /search stays crawlable so crawlers can see its noindex meta.
      'Disallow: /admin',
      'Disallow: /admin/',
      'Disallow: /api/',
      '',
    ].join('\n'),
    { headers: { 'content-type': 'text/plain; charset=utf-8' } },
  );
}
