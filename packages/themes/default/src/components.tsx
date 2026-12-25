import React from 'react';
import {
  formatSiteDate,
  safeMediaUrl,
  safeUrl,
  type Comment,
  type Content,
  type SiteSettings,
} from '@openpress/shared';
import { authorHref, dateArchiveHref, pageWindow } from './archive-links';
import { imageSources } from './image';

const sanitizeMedia = (url: string) => safeMediaUrl(url, { allowDataImage: true });

type AuthorRef = { name?: string; slug?: string | null } | null | undefined;

/** Author name, linked to /author/<slug> when the slug is known. */
export function AuthorByline({ author }: { author: AuthorRef }) {
  if (!author?.name) return null;
  const href = authorHref(author);
  return href ? (
    <a href={href} className="hover:text-indigo-600 hover:underline dark:hover:text-indigo-400">
      {author.name}
    </a>
  ) : (
    <span>{author.name}</span>
  );
}

/** Publish date, linked to its /date/YYYY/MM/DD archive. */
export function DateByline({
  date,
  settings,
}: {
  date?: string | null;
  settings?: SiteSettings;
}) {
  const timeZone = typeof settings?.timezone === 'string' ? settings.timezone : undefined;
  const href = dateArchiveHref(date, timeZone);
  const time = (
    <time dateTime={date ?? undefined} data-week-start={String(settings?.weekStartsOn ?? '1')}>
      {formatDate(date, settings)}
    </time>
  );
  return href ? (
    <a href={href} className="hover:text-indigo-600 hover:underline dark:hover:text-indigo-400">
      {time}
    </a>
  ) : (
    time
  );
}

export function formatDate(date?: string | null, settings?: SiteSettings) {
  return formatSiteDate(date, {
    dateFormat: typeof settings?.dateFormat === 'string' ? settings.dateFormat : undefined,
    timeFormat: typeof settings?.timeFormat === 'string' ? settings.timeFormat : undefined,
    timeZone: typeof settings?.timezone === 'string' ? settings.timezone : undefined,
    locale: typeof settings?.siteLanguage === 'string' ? settings.siteLanguage : undefined,
    weekStartsOn: typeof settings?.weekStartsOn === 'string' || typeof settings?.weekStartsOn === 'number'
      ? settings.weekStartsOn
      : undefined,
  });
}


/** Post format render class (format-aside, format-gallery, ...). */
export function formatClassOf(content: unknown): string {
  const row = (content ?? {}) as { formatClass?: unknown; format?: unknown };
  if (typeof row.formatClass === 'string' && /^format-[a-z]+$/.test(row.formatClass)) {
    return row.formatClass;
  }
  const format = typeof row.format === 'string' ? row.format : 'standard';
  return /^format-[a-z]+$/.test(`format-${format}`) ? `format-${format}` : 'format-standard';
}

export function termHref(
  term: { slug: string; link?: string },
  kind: 'category' | 'tag',
  settings?: SiteSettings,
): string {
  if (typeof term.link === 'string' && term.link.startsWith('/')) return term.link;
  const configured = settings?.[kind === 'category' ? 'categoryBase' : 'tagBase'];
  const base =
    typeof configured === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(configured)
      ? configured
      : kind;
  return `/${base}/${encodeURIComponent(term.slug)}`;
}

export function PostCard({
  post,
  settings,
  priority = false,
}: {
  post: Content;
  settings?: SiteSettings;
  /** First card on the page: eager + high fetch priority (likely LCP). */
  priority?: boolean;
}) {
  const href = safeUrl(post.permalink) ?? `/${encodeURIComponent(post.slug)}`;
  const cover = post.coverImage
    ? safeMediaUrl(post.coverImage, { allowDataImage: true })
    : undefined;
  const sources = cover
    ? imageSources(cover, post as unknown as Record<string, unknown>, sanitizeMedia)
    : undefined;
  const coverSizes = '(min-width: 900px) 360px, (min-width: 640px) 50vw, 100vw';
  const coverImg = cover ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={cover}
      srcSet={sources?.srcSet}
      sizes={sources?.srcSet || sources?.webpSrcSet || sources?.avifSrcSet ? coverSizes : undefined}
      alt={post.title}
      width={sources?.width}
      height={sources?.height}
      loading={priority ? 'eager' : 'lazy'}
      fetchPriority={priority ? 'high' : undefined}
      decoding="async"
      className="aspect-[16/9] w-full object-cover transition-transform group-hover:scale-105"
    />
  ) : null;
  return (
    <article className={`${formatClassOf(post)} group rounded-2xl border border-zinc-200 bg-white p-6 transition-shadow hover:shadow-lg dark:border-zinc-800 dark:bg-zinc-900`}>
      {cover ? (
        <a href={href} className="mb-4 block overflow-hidden rounded-xl">
          {sources?.avifSrcSet || sources?.webpSrcSet ? (
            <picture>
              {sources.avifSrcSet ? (
                <source type="image/avif" srcSet={sources.avifSrcSet} sizes={coverSizes} />
              ) : null}
              {sources.webpSrcSet ? (
                <source type="image/webp" srcSet={sources.webpSrcSet} sizes={coverSizes} />
              ) : null}
              {coverImg}
            </picture>
          ) : (
            coverImg
          )}
        </a>
      ) : null}
      <div className="flex flex-wrap gap-2 text-xs font-medium text-indigo-600 dark:text-indigo-400">
        {post.categories?.map((c) => (
          <a key={c.id} href={termHref(c as { slug: string; link?: string }, 'category', settings)} className="hover:underline">
            {c.name}
          </a>
        ))}
      </div>
      <h2 className="mt-2 text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-50">
        <a href={href} className="hover:text-indigo-600 dark:hover:text-indigo-400">
          {post.title}
        </a>
      </h2>
      {post.excerpt ? (
        <p className="mt-2 line-clamp-3 text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
          {post.excerpt}
        </p>
      ) : null}
      <div className="mt-4 flex items-center gap-2 text-xs text-zinc-500">
        <AuthorByline author={post.author as AuthorRef} />
        {post.author?.name ? <span aria-hidden>&middot;</span> : null}
        <DateByline date={post.publishedAt} settings={settings} />
      </div>
    </article>
  );
}

export function CommentList({ comments, settings }: { comments: Comment[]; settings?: SiteSettings }) {
  if (!comments.length) {
    return <p className="text-sm text-zinc-500">No comments yet.</p>;
  }
  return (
    <ul className="space-y-6">
      {comments.map((comment) => (
        <li key={comment.id} className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
          <div className="mb-1 flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {comment.avatar ? (
              comment.avatar.url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={safeMediaUrl(comment.avatar.url) ?? comment.avatar.url}
                  alt=""
                  width={32}
                  height={32}
                  loading="lazy"
                  decoding="async"
                  className="h-8 w-8 rounded-full object-cover"
                />
              ) : comment.avatar.style === 'blank' ? (
                <span aria-hidden className="h-8 w-8 rounded-full bg-zinc-200 dark:bg-zinc-700" />
              ) : (
                <span
                  aria-hidden
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700 dark:bg-zinc-700 dark:text-zinc-100"
                >
                  {comment.avatar.initials}
                </span>
              )
            ) : null}
            {comment.author?.name ? (
              <AuthorByline author={comment.author} />
            ) : (
              (comment.guestName ?? 'Anonymous')
            )}
            <span className="ml-2 font-normal text-zinc-400">
              {formatDate(comment.createdAt, settings)}
            </span>
          </div>
          <p className="text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
            {comment.body}
          </p>
          {comment.replies?.length ? (
            <div className="mt-4 border-l-2 border-zinc-200 pl-4 dark:border-zinc-700">
              <CommentList comments={comment.replies} settings={settings} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function Pagination({
  page,
  totalPages,
  basePath,
}: {
  page: number;
  totalPages: number;
  basePath: string;
}) {
  if (totalPages <= 1) return null;
  // basePath may already carry a query (e.g. "/search?q=term"), so join with
  // "&" then, "?" for a bare path, and nothing when it ends in "?" or "&".
  const sep = basePath.endsWith('?') || basePath.endsWith('&')
    ? ''
    : basePath.includes('?')
      ? '&'
      : '?';
  return (
    <nav aria-label="Pagination" className="mt-10 flex items-center justify-center gap-4 text-sm font-medium">
      {page > 1 ? (
        <a href={`${basePath}${sep}page=${page - 1}`} className="rounded-lg border border-zinc-300 px-4 py-2 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">
          Newer
        </a>
      ) : null}
      <span className="text-zinc-500">
        Page {page} of {totalPages}
      </span>
      {page < totalPages ? (
        <a href={`${basePath}${sep}page=${page + 1}`} className="rounded-lg border border-zinc-300 px-4 py-2 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">
          Older
        </a>
      ) : null}
    </nav>
  );
}

export interface CommentPaginationInfo {
  page: number;
  totalPages: number;
  total?: number;
  /** Post path; page links are `${basePath}?cpage=N#comments`. */
  basePath: string;
}

/** Prev/next + numbered links for paginated top-level comments. */
export function CommentPagination({ page, totalPages, basePath }: CommentPaginationInfo) {
  if (totalPages <= 1) return null;
  const href = (target: number) => `${basePath}?cpage=${target}#comments`;
  const linkClass =
    'rounded-lg border border-zinc-300 px-3 py-1.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800';
  return (
    <nav
      aria-label="Comment pages"
      className="mt-8 flex flex-wrap items-center justify-center gap-2 text-sm font-medium"
    >
      {page > 1 ? (
        <a href={href(page - 1)} rel="prev" className={linkClass}>
          Previous
        </a>
      ) : null}
      {pageWindow(page, totalPages).map((item, index) =>
        item === '…' ? (
          <span key={`gap-${index}`} aria-hidden className="px-1 text-zinc-400">
            …
          </span>
        ) : item === page ? (
          <span
            key={item}
            aria-current="page"
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-white"
          >
            {item}
          </span>
        ) : (
          <a key={item} href={href(item)} aria-label={`Comment page ${item}`} className={linkClass}>
            {item}
          </a>
        ),
      )}
      {page < totalPages ? (
        <a href={href(page + 1)} rel="next" className={linkClass}>
          Next
        </a>
      ) : null}
    </nav>
  );
}
