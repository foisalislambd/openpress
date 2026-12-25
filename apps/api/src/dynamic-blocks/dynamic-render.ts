/**
 * Pure HTML render helpers for dynamic blocks. The service fetches
 * site-scoped, published/public data; everything here only turns rows
 * plus block props into escaped HTML. All text is escaped and every
 * URL passes safeUrl (site paths and http/https/mailto only).
 */
import { escapeHtml, safeUrl, serializeBlocks, type BlockNode } from '../blocks/block-document';
import { BLOCK_STYLE_KEYS } from '../blocks/block-styles';
import type { MenuNode } from '../menus/menu-tree';

export type DynamicProps = Record<string, string | number | boolean>;

export interface DynamicContext {
  id?: string;
  title?: string;
  slug?: string;
  excerpt?: string | null;
  coverImage?: string | null;
  publishedAt?: string | Date | null;
  author?: { name?: string } | string | null;
  /** Optional preview-only body: block tree or plain text. */
  blocks?: unknown[];
  content?: string;
}

export interface PostRow {
  id: string;
  title: string;
  slug: string;
  excerpt: string | null;
  coverImage: string | null;
  publishedAt: string | Date | null;
  authorName: string | null;
  parentId?: string | null;
  menuOrder?: number;
}

export interface CommentRow {
  id: string;
  body: string;
  guestName: string | null;
  authorName: string | null;
  createdAt: string | Date;
  contentTitle: string;
  contentSlug: string;
}

export interface TermRow {
  name: string;
  slug: string;
  parentId?: string | null;
  contentCount: number;
}

export const esc = escapeHtml;

export function propStr(props: DynamicProps | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = props?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

export function propBool(props: DynamicProps | undefined, fallback: boolean, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = props?.[key];
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
  }
  return fallback;
}

/** List size prop, clamped to 1..50 (the dynamic-block count cap). */
export function propCount(props: DynamicProps | undefined, fallback: number): number {
  const raw = propStr(props, 'count', 'perPage', 'numberOfPosts', 'postsToShow', 'limit');
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(50, Math.max(1, parsed));
}

export function propLevel(props: DynamicProps | undefined, fallback: number): number {
  const parsed = Number.parseInt(propStr(props, 'level'), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(6, Math.max(1, parsed));
}

/** Style/anchor props carried onto the expanded html block. */
export function styleProps(props: DynamicProps | undefined): DynamicProps {
  const kept: DynamicProps = {};
  if (!props) return kept;
  for (const key of [...BLOCK_STYLE_KEYS, 'anchor', 'className', 'align'] as const) {
    const value = props[key];
    if (typeof value === 'string' && value) kept[key] = value;
  }
  return kept;
}

export function postHref(slug: string): string {
  return `/${encodeURIComponent(slug)}`;
}

export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function isoDate(value: string | Date | null | undefined): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function heading(props: DynamicProps | undefined, fallback: string): string {
  const text = propStr(props, 'heading', 'title', 'label') || fallback;
  if (!text || propBool(props, true, 'showHeading') === false) return '';
  const level = propLevel(props, 2);
  return `<h${level} class="op-dynamic-heading">${esc(text.slice(0, 200))}</h${level}>`;
}

export function postListHtml(
  name: 'queryLoop' | 'latestPosts',
  rows: PostRow[],
  props: DynamicProps | undefined,
): string {
  const showExcerpt = propBool(props, name === 'queryLoop', 'showExcerpt', 'displayPostContent');
  const showDate = propBool(props, false, 'showDate', 'displayPostDate');
  const showAuthor = propBool(props, false, 'showAuthor', 'displayAuthor');
  const showImage = propBool(props, false, 'showImage', 'showFeaturedImage', 'displayFeaturedImage');
  const items = rows
    .map((row) => {
      const href = postHref(row.slug);
      const image =
        showImage && row.coverImage && safeUrl(row.coverImage)
          ? `<a href="${esc(href)}"><img src="${esc(safeUrl(row.coverImage))}" alt="${esc(row.title)}" loading="lazy" /></a>`
          : '';
      const date =
        showDate && row.publishedAt
          ? `<time datetime="${esc(isoDate(row.publishedAt))}">${esc(formatDate(row.publishedAt))}</time>`
          : '';
      const author = showAuthor && row.authorName ? `<span class="op-dynamic-author">${esc(row.authorName)}</span>` : '';
      const meta = date || author ? `<div class="op-dynamic-meta">${date}${author}</div>` : '';
      const excerpt =
        showExcerpt && row.excerpt
          ? `<p class="op-dynamic-excerpt">${esc(row.excerpt.slice(0, 300))}</p>`
          : '';
      return `<li class="op-dynamic-post">${image}<a href="${esc(href)}">${esc(row.title)}</a>${meta}${excerpt}</li>`;
    })
    .join('');
  return `<div class="op-dynamic op-${name}">${heading(props, '')}<ul class="op-dynamic-posts">${items}</ul></div>`;
}

export function latestCommentsHtml(rows: CommentRow[], props: DynamicProps | undefined): string {
  const showExcerpt = propBool(props, true, 'showExcerpt', 'displayExcerpt');
  const items = rows
    .map((row) => {
      const who = row.authorName || row.guestName || 'Anonymous';
      const excerpt = showExcerpt
        ? `<p class="op-dynamic-comment-excerpt">${esc(row.body.replace(/\s+/g, ' ').trim().slice(0, 200))}</p>`
        : '';
      return `<li class="op-dynamic-comment"><span class="op-dynamic-comment-author">${esc(who)}</span> on <a href="${esc(postHref(row.contentSlug))}">${esc(row.contentTitle)}</a>${excerpt}</li>`;
    })
    .join('');
  return `<div class="op-dynamic op-latestComments">${heading(props, '')}<ul class="op-dynamic-comments">${items}</ul></div>`;
}

export function navigationHtml(items: MenuNode[], props: DynamicProps | undefined, depth = 0): string {
  if (depth > 6 || items.length === 0) return depth === 0 ? '<nav class="op-dynamic op-navigation"></nav>' : '';
  const list = items
    .slice(0, 100)
    .map((item) => {
      const attrs = item.linkAttrs ?? {};
      const href = safeUrl(attrs.href ?? item.url ?? '');
      const targetValue = attrs.target ?? item.target;
      const rel = [attrs.rel, targetValue === '_blank' ? 'noopener noreferrer' : '']
        .filter(Boolean)
        .join(' ');
      const extra = [
        attrs.class ? ` class="${esc(attrs.class)}"` : '',
        attrs.id ? ` id="${esc(attrs.id)}"` : '',
        attrs.title ? ` title="${esc(attrs.title)}"` : '',
        attrs['aria-label'] ? ` aria-label="${esc(attrs['aria-label'])}"` : '',
        targetValue === '_blank' || targetValue === '_self' ? ` target="${targetValue}"` : '',
        rel ? ` rel="${esc(rel)}"` : '',
      ].join('');
      const link = href
        ? `<a href="${esc(href)}"${extra}>${esc(item.title)}</a>`
        : `<span>${esc(item.title)}</span>`;
      const children = item.children?.length ? navigationHtml(item.children, props, depth + 1) : '';
      return `<li class="op-dynamic-nav-item">${link}${children}</li>`;
    })
    .join('');
  const inner = `<ul class="op-dynamic-nav-list">${list}</ul>`;
  if (depth > 0) return inner;
  const label = propStr(props, 'label', 'ariaLabel') || 'Navigation';
  return `<nav class="op-dynamic op-navigation" aria-label="${esc(label.slice(0, 120))}">${inner}</nav>`;
}

export function siteTitleHtml(title: string, props: DynamicProps | undefined): string {
  const level = propLevel(props, 1);
  const text = esc((title || 'OpenPress Site').slice(0, 200));
  const body = propBool(props, true, 'link', 'isLink') ? `<a href="/">${text}</a>` : text;
  return `<h${level} class="op-dynamic op-siteTitle">${body}</h${level}>`;
}

export function siteTaglineHtml(tagline: string): string {
  return tagline ? `<p class="op-dynamic op-siteTagline">${esc(tagline.slice(0, 300))}</p>` : '';
}

export function siteLogoHtml(logo: string, icon: string, title: string, props: DynamicProps | undefined): string {
  const src = safeUrl(logo) || safeUrl(icon);
  if (!src) return '';
  const width = Number.parseInt(propStr(props, 'width'), 10);
  const widthAttr = Number.isFinite(width) && width > 0 ? ` width="${Math.min(1024, width)}"` : '';
  const img = `<img src="${esc(src)}" alt="${esc((title || 'Site logo').slice(0, 200))}"${widthAttr} />`;
  const body = propBool(props, true, 'link', 'isLink') ? `<a href="/">${img}</a>` : img;
  return `<div class="op-dynamic op-siteLogo">${body}</div>`;
}

export function postTitleHtml(context: DynamicContext, props: DynamicProps | undefined): string {
  if (!context.title) return '';
  const level = propLevel(props, 1);
  const text = esc(context.title.slice(0, 500));
  const body =
    propBool(props, false, 'link', 'isLink') && context.slug
      ? `<a href="${esc(postHref(context.slug))}">${text}</a>`
      : text;
  return `<h${level} class="op-dynamic op-postTitle">${body}</h${level}>`;
}

export function postDateHtml(context: DynamicContext, props: DynamicProps | undefined): string {
  if (!context.publishedAt) return '';
  const label = propStr(props, 'label');
  const text = propStr(props, 'format') === 'iso' ? isoDate(context.publishedAt).slice(0, 10) : formatDate(context.publishedAt);
  if (!text) return '';
  return `<p class="op-dynamic op-postDate">${label ? `${esc(label.slice(0, 80))} ` : ''}<time datetime="${esc(isoDate(context.publishedAt))}">${esc(text)}</time></p>`;
}

export function authorNameOf(context: DynamicContext): string {
  if (typeof context.author === 'string') return context.author;
  return context.author?.name ?? '';
}

export function postAuthorHtml(context: DynamicContext, props: DynamicProps | undefined): string {
  const name = authorNameOf(context);
  if (!name) return '';
  const label = propStr(props, 'label', 'byline') || 'By';
  return `<p class="op-dynamic op-postAuthor">${esc(label.slice(0, 80))} <span>${esc(name.slice(0, 200))}</span></p>`;
}

export function postFeaturedImageHtml(context: DynamicContext, props: DynamicProps | undefined): string {
  const src = context.coverImage ? safeUrl(context.coverImage) : '';
  if (!src) return '';
  const alt = propStr(props, 'alt') || context.title || '';
  const img = `<img src="${esc(src)}" alt="${esc(alt.slice(0, 300))}" loading="lazy" />`;
  const body =
    propBool(props, false, 'link', 'isLink') && context.slug
      ? `<a href="${esc(postHref(context.slug))}">${img}</a>`
      : img;
  return `<figure class="op-dynamic op-postFeaturedImage">${body}</figure>`;
}

export function postExcerptHtml(context: DynamicContext): string {
  return context.excerpt
    ? `<p class="op-dynamic op-postExcerpt">${esc(context.excerpt.slice(0, 1000))}</p>`
    : '';
}

export function postContentHtml(context: DynamicContext, expandedBodyHtml?: string): string {
  if (expandedBodyHtml !== undefined) {
    // Body already dynamic-expanded by DynamicBlocksService under its
    // recursion guard (a postContent inside the body renders empty).
    return expandedBodyHtml
      ? `<div class="op-dynamic op-postContent">${expandedBodyHtml}</div>`
      : '';
  }
  if (Array.isArray(context.blocks) && context.blocks.length) {
    // Dynamic blocks inside serialize to '' via their placeholder
    // renderers, so a postContent block cannot recurse into itself.
    return `<div class="op-dynamic op-postContent">${serializeBlocks(context.blocks as BlockNode[])}</div>`;
  }
  if (context.content) {
    const paragraphs = context.content
      .split(/\n{2,}/)
      .slice(0, 50)
      .map((part) => `<p>${esc(part.trim().slice(0, 5000))}</p>`)
      .join('');
    return `<div class="op-dynamic op-postContent">${paragraphs}</div>`;
  }
  return '';
}

const SOCIAL_SERVICES = new Set([
  'twitter', 'x', 'facebook', 'instagram', 'youtube', 'linkedin', 'github',
  'mastodon', 'twitch', 'tiktok', 'pinterest', 'wordpress', 'rss', 'email',
  'mail', 'website', 'snapchat', 'reddit', 'telegram', 'whatsapp', 'discord',
]);

/** Parse `service=url` lines (newline or comma separated) from props. */
export function parseSocialLinks(props: DynamicProps | undefined): { service: string; url: string }[] {
  const raw = propStr(props, 'links', 'socialLinks', 'urls');
  const entries: { service: string; url: string }[] = [];
  const push = (service: string, url: string) => {
    const name = service.trim().toLowerCase();
    if (!SOCIAL_SERVICES.has(name) || entries.length >= 20) return;
    const trimmed = url.trim();
    const isMail = name === 'email' || name === 'mail';
    const safe = isMail && trimmed.startsWith('mailto:') ? safeUrl(trimmed) : '';
    const https = (() => {
      try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'https:' ? parsed.toString() : '';
      } catch {
        return '';
      }
    })();
    const finalUrl = safe || https;
    if (finalUrl) entries.push({ service: name, url: finalUrl });
  };
  for (const line of raw.split(/[\n,]+/)) {
    const at = line.indexOf('=');
    if (at > 0) push(line.slice(0, at), line.slice(at + 1));
  }
  const singleService = propStr(props, 'service');
  const singleUrl = propStr(props, 'url');
  if (singleService && singleUrl) push(singleService, singleUrl);
  return entries;
}

export function socialLinksHtml(props: DynamicProps | undefined): string {
  const items = parseSocialLinks(props)
    .map(
      (link) =>
        `<li><a href="${esc(link.url)}" rel="noopener noreferrer" target="_blank" aria-label="${esc(link.service)}">${esc(link.service)}</a></li>`,
    )
    .join('');
  return items ? `<ul class="op-dynamic op-socialLinks">${items}</ul>` : '';
}

/** Search form posting to the site search route (/search?q=). */
export function searchHtml(props: DynamicProps | undefined): string {
  const label = propStr(props, 'label') || 'Search';
  const placeholder = propStr(props, 'placeholder') || 'Search…';
  const button = propStr(props, 'buttonText') || 'Search';
  const showLabel = propBool(props, true, 'showLabel');
  const showButton = propBool(props, true, 'showButton', 'buttonPosition');
  return (
    `<form class="op-dynamic op-search" role="search" method="get" action="/search">` +
    (showLabel ? `<label for="op-search-input">${esc(label.slice(0, 120))}</label>` : '') +
    `<input id="op-search-input" type="search" name="q" placeholder="${esc(placeholder.slice(0, 120))}" />` +
    (showButton ? `<button type="submit">${esc(button.slice(0, 60))}</button>` : '') +
    `</form>`
  );
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const DAY_NAMES = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

/** Canonical date-archive path for a month (/date/YYYY/MM web route). */
export function monthArchiveHref(year: number, month: number): string {
  return `/date/${year}/${String(month).padStart(2, '0')}`;
}

/**
 * Resolves a date-archive href (the async caller applies the date_link
 * filter and validates the result; sync rendering only looks it up).
 */
export type DateLinkResolver = (year: number, month: number) => string;

/**
 * Month grid; days with posts are emphasised and the caption links to
 * the month archive (/date/YYYY/MM).
 */
export function calendarHtml(
  year: number,
  month: number,
  postDays: ReadonlySet<number>,
  props: DynamicProps | undefined,
  today: Date = new Date(),
  dateLink: DateLinkResolver = monthArchiveHref,
): string {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const weekStartsOn = Math.min(6, Math.max(0, Number.parseInt(propStr(props, 'weekStartsOn'), 10) || 0));
  const lead = (first.getUTCDay() - weekStartsOn + 7) % 7;
  const head = Array.from({ length: 7 }, (_, i) => `<th scope="col">${DAY_NAMES[(weekStartsOn + i) % 7]}</th>`).join('');
  const cells: string[] = [];
  for (let i = 0; i < lead; i += 1) cells.push('<td class="op-calendar-empty"></td>');
  for (let day = 1; day <= daysInMonth; day += 1) {
    const isToday =
      today.getUTCFullYear() === year && today.getUTCMonth() === month - 1 && today.getUTCDate() === day;
    const body = postDays.has(day) ? `<strong>${day}</strong>` : String(day);
    const cls = [postDays.has(day) ? 'op-calendar-post' : '', isToday ? 'op-calendar-today' : '']
      .filter(Boolean)
      .join(' ');
    cells.push(`<td${cls ? ` class="${cls}"` : ''}${isToday ? ' aria-current="date"' : ''}>${body}</td>`);
  }
  while (cells.length % 7 !== 0) cells.push('<td class="op-calendar-empty"></td>');
  const rows: string[] = [];
  for (let i = 0; i < cells.length; i += 7) rows.push(`<tr>${cells.slice(i, i + 7).join('')}</tr>`);
  return (
    `<div class="op-dynamic op-calendar"><table>` +
    `<caption><a href="${esc(dateLink(year, month))}">${MONTH_NAMES[month - 1]} ${year}</a></caption>` +
    `<thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`
  );
}

export function archivesHtml(
  rows: { month: string | Date; count: number }[],
  props: DynamicProps | undefined,
  dateLink: DateLinkResolver = monthArchiveHref,
): string {
  const showCount = propBool(props, true, 'showCount', 'showPostCounts');
  const items = rows
    .map((row) => {
      const date = row.month instanceof Date ? row.month : new Date(row.month);
      if (Number.isNaN(date.getTime())) return '';
      const label = `${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
      const href = dateLink(date.getUTCFullYear(), date.getUTCMonth() + 1);
      return `<li><a href="${esc(href)}">${esc(label)}</a>${showCount ? ` <span class="op-dynamic-count">(${row.count})</span>` : ''}</li>`;
    })
    .join('');
  return `<div class="op-dynamic op-archives">${heading(props, '')}<ul class="op-dynamic-archives">${items}</ul></div>`;
}

export function categoriesHtml(rows: TermRow[], props: DynamicProps | undefined): string {
  const showCount = propBool(props, false, 'showCount', 'showPostCounts');
  const items = rows
    .map(
      (row) =>
        `<li><a href="/category/${esc(encodeURIComponent(row.slug))}">${esc(row.name)}</a>${
          showCount ? ` <span class="op-dynamic-count">(${row.contentCount})</span>` : ''
        }</li>`,
    )
    .join('');
  return `<div class="op-dynamic op-categories">${heading(props, '')}<ul class="op-dynamic-categories">${items}</ul></div>`;
}

export function tagCloudHtml(rows: TermRow[], props: DynamicProps | undefined): string {
  const showCount = propBool(props, false, 'showCount', 'showPostCounts');
  const counts = rows.map((row) => row.contentCount);
  const min = Math.min(...counts, 0);
  const max = Math.max(...counts, 1);
  const items = rows
    .map((row) => {
      const ratio = max > min ? (row.contentCount - min) / (max - min) : 0.5;
      const size = (0.8 + ratio * 0.9).toFixed(2);
      return `<a href="/tag/${esc(encodeURIComponent(row.slug))}" style="font-size:${size}em">${esc(row.name)}${
        showCount ? ` <span class="op-dynamic-count">(${row.contentCount})</span>` : ''
      }</a>`;
    })
    .join(' ');
  return `<div class="op-dynamic op-tagCloud">${heading(props, '')}<p class="op-dynamic-tags">${items}</p></div>`;
}

export function loginOutHtml(props: DynamicProps | undefined): string {
  const loginText = propStr(props, 'loginText') || 'Log in';
  const logoutText = propStr(props, 'logoutText') || 'Site admin';
  return (
    `<p class="op-dynamic op-loginOut">` +
    `<a href="/admin/login">${esc(loginText.slice(0, 80))}</a> ` +
    `<a href="/admin">${esc(logoutText.slice(0, 80))}</a></p>`
  );
}

export function pageListHtml(rows: PostRow[], props: DynamicProps | undefined): string {
  // Nested by parent page, siblings in menu order (WP page list block).
  const byParent = new Map<string, PostRow[]>();
  const ids = new Set(rows.map((row) => row.id));
  for (const row of rows) {
    const parent = row.parentId && ids.has(row.parentId) ? row.parentId : '';
    byParent.set(parent, [...(byParent.get(parent) ?? []), row]);
  }
  const renderLevel = (parent: string, depth: number): string => {
    if (depth > 10) return '';
    const siblings = [...(byParent.get(parent) ?? [])].sort(
      (a, b) =>
        (a.menuOrder ?? 0) - (b.menuOrder ?? 0) || a.title.localeCompare(b.title),
    );
    if (siblings.length === 0) return '';
    const items = siblings
      .map(
        (row) =>
          `<li><a href="${esc(postHref(row.slug))}">${esc(row.title)}</a>${renderLevel(row.id, depth + 1)}</li>`,
      )
      .join('');
    return `<ul class="op-dynamic-pages">${items}</ul>`;
  };
  return `<div class="op-dynamic op-pageList">${heading(props, '')}${renderLevel('', 0)}</div>`;
}
