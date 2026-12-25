/**
 * Pure RSS 2.0 / Atom / sitemap XML builders. The controller owns queries
 * and visibility; everything here is string shaping so it can be unit
 * tested without a database. All interpolated values are XML-escaped;
 * full-text HTML rides in CDATA (RSS) or escaped content (Atom).
 */
import { xmlEscape } from './wxr';

export interface FeedItem {
  title: string;
  link: string;
  /** Stable unique id; defaults to the link. */
  id?: string;
  publishedAt: Date | string | null;
  updatedAt?: Date | string | null;
  excerpt?: string | null;
  /** Full HTML body; only emitted when the feed is full-text. */
  html?: string | null;
  authorName?: string | null;
  categories?: string[];
}

export interface FeedChannel {
  title: string;
  siteUrl: string;
  description: string;
  /** Absolute URL of this feed itself (atom:link rel=self). */
  selfUrl: string;
  language?: string;
  fullText: boolean;
}

function cdata(value: string) {
  return `<![CDATA[${value.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;
}

function date(value: Date | string | null | undefined): Date {
  const parsed = value ? new Date(value) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

export function buildRssFeed(channel: FeedChannel, items: FeedItem[], headLines: string[] = []): string {
  const body = items
    .map((item) => {
      const link = xmlEscape(item.link);
      const lines = [
        '<item>',
        `<title>${xmlEscape(item.title)}</title>`,
        `<link>${link}</link>`,
        `<guid isPermaLink="${item.id && item.id !== item.link ? 'false' : 'true'}">${xmlEscape(item.id ?? item.link)}</guid>`,
        `<pubDate>${date(item.publishedAt).toUTCString()}</pubDate>`,
      ];
      if (item.authorName) lines.push(`<dc:creator>${xmlEscape(item.authorName)}</dc:creator>`);
      for (const category of item.categories ?? []) {
        lines.push(`<category>${xmlEscape(category)}</category>`);
      }
      lines.push(`<description>${xmlEscape(item.excerpt ?? '')}</description>`);
      if (channel.fullText && item.html) {
        lines.push(`<content:encoded>${cdata(item.html)}</content:encoded>`);
      }
      lines.push('</item>');
      return lines.join('\n');
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
<title>${xmlEscape(channel.title)}</title>
<link>${xmlEscape(channel.siteUrl)}</link>
<description>${xmlEscape(channel.description)}</description>
${channel.language ? `<language>${xmlEscape(channel.language)}</language>\n` : ''}<atom:link href="${xmlEscape(channel.selfUrl)}" rel="self" type="application/rss+xml" />
${headLines.length ? `${headLines.join('\n')}\n` : ''}${body}
</channel>
</rss>`;
}

export function buildAtomFeed(channel: FeedChannel, items: FeedItem[], headLines: string[] = []): string {
  const updated = items.reduce<Date>(
    (latest, item) => {
      const when = date(item.updatedAt ?? item.publishedAt);
      return when > latest ? when : latest;
    },
    new Date(0),
  );
  const entries = items
    .map((item) => {
      const lines = [
        '<entry>',
        `<title>${xmlEscape(item.title)}</title>`,
        `<link href="${xmlEscape(item.link)}" />`,
        `<id>${xmlEscape(item.id ?? item.link)}</id>`,
        `<published>${date(item.publishedAt).toISOString()}</published>`,
        `<updated>${date(item.updatedAt ?? item.publishedAt).toISOString()}</updated>`,
      ];
      if (item.authorName) {
        lines.push(`<author><name>${xmlEscape(item.authorName)}</name></author>`);
      }
      for (const category of item.categories ?? []) {
        lines.push(`<category term="${xmlEscape(category)}" />`);
      }
      lines.push(`<summary>${xmlEscape(item.excerpt ?? '')}</summary>`);
      if (channel.fullText && item.html) {
        lines.push(`<content type="html">${xmlEscape(item.html)}</content>`);
      }
      lines.push('</entry>');
      return lines.join('\n');
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8" ?>
<feed xmlns="http://www.w3.org/2005/Atom"${channel.language ? ` xml:lang="${xmlEscape(channel.language)}"` : ''}>
<title>${xmlEscape(channel.title)}</title>
<subtitle>${xmlEscape(channel.description)}</subtitle>
<link href="${xmlEscape(channel.siteUrl)}" />
<link href="${xmlEscape(channel.selfUrl)}" rel="self" type="application/atom+xml" />
<id>${xmlEscape(channel.selfUrl)}</id>
<updated>${(items.length ? updated : new Date()).toISOString()}</updated>
${headLines.length ? `${headLines.join('\n')}\n` : ''}${entries}
</feed>`;
}

export interface SitemapUrl {
  loc: string;
  lastmod?: Date | string | null;
}

export function buildSitemap(urls: SitemapUrl[]): string {
  const body = urls
    .map((url) => {
      const lastmod = url.lastmod ? `<lastmod>${date(url.lastmod).toISOString()}</lastmod>` : '';
      return `<url><loc>${xmlEscape(url.loc)}</loc>${lastmod}</url>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8" ?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>`;
}

export function buildSitemapIndex(sitemaps: SitemapUrl[]): string {
  const body = sitemaps
    .map((entry) => {
      const lastmod = entry.lastmod ? `<lastmod>${date(entry.lastmod).toISOString()}</lastmod>` : '';
      return `<sitemap><loc>${xmlEscape(entry.loc)}</loc>${lastmod}</sitemap>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8" ?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</sitemapindex>`;
}

/** Feed item count setting: integer 1..100, default 20. */
export function feedItemLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return 20;
  return Math.min(100, Math.max(1, parsed));
}

/**
 * Absolute site origin from settings first (siteUrl/homeUrl), then the
 * first WEB_ORIGIN entry, then localhost for development. Only the
 * origin is kept; paths and credentials are dropped.
 */
export function resolveSiteOrigin(
  settings: Record<string, unknown>,
  webOriginEnv: string | undefined,
): string {
  const candidates = [
    settings.siteUrl,
    settings.homeUrl,
    webOriginEnv?.split(',')[0],
    'http://localhost:3000',
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const url = new URL(candidate.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
    } catch {
      // Try the next candidate.
    }
  }
  return 'http://localhost:3000';
}
