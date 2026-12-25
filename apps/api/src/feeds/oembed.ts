/**
 * oEmbed provider + consumer logic, built our way (no WordPress compat
 * layer). Consumer side is allowlist-first: known providers resolve
 * without a network call where possible, generic discovery only follows
 * an oEmbed <link> from a public HTTPS page, and a provider response is
 * never trusted as raw HTML — only a validated iframe/photo URL and
 * capped text fields survive. Network fetches go through
 * security/outbound-url (DNS-pinned, private ranges refused).
 */
import { isPublicHostname } from '../security/outbound-url';
import { escapeHtml } from '../cms/publishing';

export interface OembedProvider {
  name: string;
  hosts: string[];
  endpoint: string;
}

export const OEMBED_PROVIDERS: OembedProvider[] = [
  {
    name: 'YouTube',
    hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com'],
    endpoint: 'https://www.youtube.com/oembed',
  },
  {
    name: 'Vimeo',
    hosts: ['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'],
    endpoint: 'https://vimeo.com/api/oembed.json',
  },
  {
    name: 'SoundCloud',
    hosts: ['soundcloud.com', 'www.soundcloud.com', 'w.soundcloud.com'],
    endpoint: 'https://soundcloud.com/oembed',
  },
  {
    name: 'Spotify',
    hosts: ['open.spotify.com'],
    endpoint: 'https://open.spotify.com/oembed',
  },
  {
    name: 'CodePen',
    hosts: ['codepen.io', 'www.codepen.io'],
    endpoint: 'https://codepen.io/api/oembed',
  },
  {
    name: 'Flickr',
    hosts: ['flickr.com', 'www.flickr.com', 'flic.kr'],
    endpoint: 'https://www.flickr.com/services/oembed/',
  },
  {
    name: 'Dailymotion',
    hosts: ['dailymotion.com', 'www.dailymotion.com', 'dai.ly'],
    endpoint: 'https://www.dailymotion.com/services/oembed',
  },
];

export function providerForUrl(
  raw: string,
  providers: readonly OembedProvider[] = OEMBED_PROVIDERS,
): { provider: OembedProvider; url: URL } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const provider = providers.find((entry) => entry.hosts.includes(host));
  return provider ? { provider, url } : null;
}

/**
 * Iframe src for providers we can map locally (YouTube privacy-enhanced
 * host, Vimeo player). Mirrors the web renderer's allowlist so a stored
 * embed block renders the same iframe the discovery endpoint promised.
 */
export function knownEmbedIframeSrc(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const host = url.hostname.toLowerCase();
  if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
    const v = url.searchParams.get('v');
    if (v && /^[\w-]{6,20}$/.test(v)) return `https://www.youtube-nocookie.com/embed/${v}`;
    const match = url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{6,20})/);
    if (match) return `https://www.youtube-nocookie.com/embed/${match[1]}`;
    return undefined;
  }
  if (host === 'youtu.be') {
    const match = url.pathname.match(/^\/([\w-]{6,20})/);
    if (match) return `https://www.youtube-nocookie.com/embed/${match[1]}`;
    return undefined;
  }
  if (host === 'vimeo.com' || host === 'www.vimeo.com' || host === 'player.vimeo.com') {
    const match = url.pathname.match(/\/(?:video\/)?(\d{5,15})(?:\/|$)/);
    if (match) return `https://player.vimeo.com/video/${match[1]}`;
    return undefined;
  }
  return undefined;
}

/** oEmbed discovery endpoint for a known provider URL. */
export function providerEndpoint(
  raw: string,
  maxWidth?: number,
  providers: readonly OembedProvider[] = OEMBED_PROVIDERS,
): string | null {
  const found = providerForUrl(raw, providers);
  if (!found) return null;
  const endpoint = new URL(found.provider.endpoint);
  endpoint.searchParams.set('url', found.url.toString());
  endpoint.searchParams.set('format', 'json');
  if (maxWidth && Number.isInteger(maxWidth) && maxWidth > 0) {
    endpoint.searchParams.set('maxwidth', String(Math.min(2000, maxWidth)));
  }
  return endpoint.toString();
}

/**
 * Extract an oEmbed discovery link from an HTML page. Only
 * application/json+oembed over HTTPS on a public host is accepted;
 * the caller still fetches it through the SSRF-safe outbound path.
 */
export function discoverOembedEndpoint(html: string, pageUrl: string): string | null {
  const head = html.slice(0, 200_000);
  const linkTags = head.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    const type = /\btype\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    if (!rel.split(/\s+/).includes('alternate')) continue;
    if (type !== 'application/json+oembed') continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    let resolved: URL;
    try {
      resolved = new URL(href.replace(/&amp;/g, '&'), pageUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'https:') continue;
    if (resolved.username || resolved.password) continue;
    if (!isPublicHostname(resolved.hostname)) continue;
    return resolved.toString();
  }
  return null;
}

export interface OembedDescriptor {
  type: 'rich' | 'video' | 'photo' | 'link';
  title: string;
  authorName: string;
  providerName: string;
  sourceUrl: string;
  iframeSrc?: string;
  photoUrl?: string;
  width: number;
  height: number;
}

function text(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function dimension(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(2000, Math.floor(parsed));
}

function safeHttpsUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  if (url.username || url.password) return undefined;
  if (!isPublicHostname(url.hostname)) return undefined;
  return url.toString();
}

/**
 * Validate an untrusted oEmbed JSON response into a descriptor the
 * editor/renderer can use. Raw provider HTML is discarded; an iframe
 * survives only as an HTTPS src on a public host.
 */
export function validateOembedResponse(
  payload: unknown,
  sourceUrl: string,
): OembedDescriptor | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const type = record.type;
  if (type !== 'rich' && type !== 'video' && type !== 'photo' && type !== 'link') return null;
  const descriptor: OembedDescriptor = {
    type,
    title: text(record.title),
    authorName: text(record.author_name, 120),
    providerName: text(record.provider_name, 120),
    sourceUrl,
    width: dimension(record.width),
    height: dimension(record.height),
  };
  if (type === 'photo') {
    const photo = typeof record.url === 'string' ? safeHttpsUrl(record.url) : undefined;
    if (!photo) return null;
    descriptor.photoUrl = photo;
    return descriptor;
  }
  if (type === 'rich' || type === 'video') {
    const html = typeof record.html === 'string' ? record.html.slice(0, 20_000) : '';
    const src = /<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(html)?.[1];
    const iframeSrc = src ? safeHttpsUrl(src.replace(/&amp;/g, '&')) : undefined;
    if (!iframeSrc) return null;
    descriptor.iframeSrc = iframeSrc;
    return descriptor;
  }
  return descriptor;
}

/**
 * Slug candidate from a URL that claims to be one of our posts. The
 * caller verifies the origin matches the site and the slug resolves to
 * a published public post; anything else is a 404.
 */
export function ownPostSlug(raw: string, siteOrigin: string): string | null {
  let url: URL;
  let origin: URL;
  try {
    url = new URL(raw, siteOrigin);
    origin = new URL(siteOrigin);
  } catch {
    return null;
  }
  if (url.origin !== origin.origin) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  const last = segments[segments.length - 1];
  if (!last) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(last);
  } catch {
    return null;
  }
  if (!/^[\p{L}\p{N}][\p{L}\p{N}-]{0,200}$/u.test(slug)) return null;
  return slug;
}

export interface OwnOembedInput {
  title: string;
  excerpt: string | null;
  link: string;
  authorName: string | null;
  siteTitle: string;
  maxWidth?: number;
  maxHeight?: number;
}

/** oEmbed response for one of our own posts/pages (type=rich card). */
export function buildOwnOembed(input: OwnOembedInput) {
  const width = Math.min(1200, Math.max(200, dimension(input.maxWidth) || 600));
  const height = Math.min(800, Math.max(120, dimension(input.maxHeight) || 240));
  const excerpt = (input.excerpt ?? '').trim().slice(0, 500);
  const html = [
    `<blockquote class="openpress-embed" style="max-width:${width}px">`,
    `<p><a href="${escapeHtml(input.link)}">${escapeHtml(input.title)}</a></p>`,
    excerpt ? `<p>${escapeHtml(excerpt)}</p>` : '',
    `<footer>${escapeHtml(input.siteTitle)}</footer>`,
    '</blockquote>',
  ]
    .filter(Boolean)
    .join('');
  return {
    version: '1.0',
    type: 'rich' as const,
    provider_name: 'OpenPress',
    provider_url: new URL(input.link).origin,
    title: input.title,
    author_name: input.authorName ?? '',
    html,
    width,
    height,
    cache_age: 3600,
  };
}

/**
 * Core embed HTML for a validated descriptor (embed.html filter input).
 * Iframe/photo URLs were already validated by validateOembedResponse /
 * knownEmbedIframeSrc; everything interpolated here is escaped.
 */
export function embedHtmlForDescriptor(descriptor: OembedDescriptor): string {
  if (descriptor.iframeSrc) {
    const width = descriptor.width > 0 ? ` width="${descriptor.width}"` : '';
    const height = descriptor.height > 0 ? ` height="${descriptor.height}"` : '';
    const title = descriptor.title ? ` title="${escapeHtml(descriptor.title)}"` : '';
    return `<iframe src="${escapeHtml(descriptor.iframeSrc)}"${width}${height}${title} loading="lazy" allowfullscreen></iframe>`;
  }
  if (descriptor.photoUrl) {
    return `<figure><img src="${escapeHtml(descriptor.photoUrl)}" alt="${escapeHtml(descriptor.title)}" loading="lazy" /></figure>`;
  }
  return `<p><a href="${escapeHtml(descriptor.sourceUrl)}">${escapeHtml(descriptor.title || descriptor.sourceUrl)}</a></p>`;
}
