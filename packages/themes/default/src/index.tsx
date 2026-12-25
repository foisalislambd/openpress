import React from 'react';
import {
  safeMediaUrl,
  safeUrl,
  sanitizeHtml,
  type ThemeArchiveProps,
  type ThemeDefinition,
  type ThemeHomeProps,
  type ThemeLayoutProps,
  type ThemeSingleProps,
} from '@openpress/shared';
import { BlockRenderer } from './blocks';
import { CommentForm } from './comment-form';
import {
  AuthorByline,
  CommentList,
  CommentPagination,
  DateByline,
  Pagination,
  PostCard,
  formatClassOf,
  termHref,
  type CommentPaginationInfo,
} from './components';
import { imageSources } from './image';

const sanitizeMedia = (url: string) => safeMediaUrl(url, { allowDataImage: true });

type MenuItem = { label: string; url: string; children?: MenuItem[] };
type NavMenu = { name?: string; items?: MenuItem[] };
type Widget = {
  id: string;
  title: string;
  text?: string;
  items?: { label: string; href: string }[];
  form?: { action: string; name: string; placeholder: string };
};


function menusOf(settings: ThemeLayoutProps['settings']) {
  return Array.isArray(settings.menus) ? (settings.menus as NavMenu[]) : [];
}

function itemsFor(settings: ThemeLayoutProps['settings'], location: 'primary' | 'footer', pages: ThemeLayoutProps['pages']) {
  const menus = menusOf(settings);
  const locations = (settings.menuLocations ?? {}) as { primary?: string; footer?: string };
  const wanted = locations[location];
  const menu = (wanted ? menus.find((item) => item.name === wanted) : undefined) ?? (location === 'primary' ? menus[0] : undefined);
  const items = menu?.items?.filter((item) => item?.label && item?.url) ?? [];
  if (items.length > 0 || location === 'footer') return items;
  return [
    { label: 'Home', url: '/' },
    ...pages.map((page) => ({ label: page.title, url: `/${encodeURIComponent(page.slug)}` })),
  ];
}

/** Menu/widget link with a scheme allowlist; unsafe URLs render as plain text. */
function SafeLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: React.ReactNode;
}) {
  const url = safeUrl(href);
  if (!url) return <span className={className}>{children}</span>;
  return (
    <a href={url} className={className}>
      {children}
    </a>
  );
}

function WidgetArea({ widgets }: { widgets: Widget[] }) {
  return (
    <>
      {widgets.map((widget) => {
        const formAction = widget.form ? safeUrl(widget.form.action) : undefined;
        return (
          <section key={widget.id}>
            <h2 className="mb-1 font-semibold text-zinc-800 dark:text-zinc-200">{widget.title}</h2>
            {widget.form && formAction ? (
              <form action={formAction}>
                <label className="sr-only" htmlFor={`widget-${widget.id}-${widget.form.name}`}>
                  {widget.form.placeholder || widget.title}
                </label>
                <input
                  id={`widget-${widget.id}-${widget.form.name}`}
                  name={widget.form.name}
                  placeholder={widget.form.placeholder}
                  className="w-full rounded border px-2 py-1"
                />
              </form>
            ) : null}
            {widget.text ? (
              // Widget text may contain HTML (text/plugin widgets): render it
              // only through the shared allowlist sanitizer, never raw.
              <div
                className="whitespace-pre-line"
                dangerouslySetInnerHTML={{ __html: sanitizeHtml(widget.text) }}
              />
            ) : null}
            {widget.items?.length ? (
              <ul className="space-y-1">
                {widget.items.map((item) => (
                  <li key={`${item.href}-${item.label}`}>
                    <SafeLink href={item.href} className="hover:text-indigo-600">
                      {item.label}
                    </SafeLink>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        );
      })}
    </>
  );
}

function Layout({ settings, pages, children }: ThemeLayoutProps) {
  const items = itemsFor(settings, 'primary', pages);
  const footerItems = itemsFor(settings, 'footer', pages);
  const chrome = (settings.pluginChrome ?? {}) as {
    assets?: { href: string; kind: 'style' | 'script'; handle: string }[];
    head?: string[];
    footer?: string[];
    widgets?: { footer?: string[]; sidebar?: string[] };
    areas?: {
      sidebar?: Widget[];
      footer?: Widget[];
    };
  };
  const privacy = pages.find((page) => page.id === settings.privacyPageId);
  const privacyHref = privacy
    ? safeUrl(privacy.permalink) ?? `/${encodeURIComponent(privacy.slug)}`
    : undefined;
  const headerImage = safeUrl(settings.headerImage);
  const headerSources = headerImage
    ? imageSources(
        headerImage,
        {
          srcset: settings.headerImageSrcset,
          webpSrcset: settings.headerImageWebpSrcset,
          avifSrcset: settings.headerImageAvifSrcset,
          width: settings.headerImageWidth,
          height: settings.headerImageHeight,
        },
        sanitizeMedia,
      )
    : undefined;
  return (
    <div className="flex min-h-screen flex-col text-zinc-900 dark:text-zinc-100">
      {chrome.head?.map((tag, index) => (
        <span key={`head-${index}`} dangerouslySetInnerHTML={{ __html: tag }} />
      ))}
      <header className="border-b border-zinc-200 bg-white/80 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/80">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-4 py-4">
          <a href="/" className="inline-flex items-center gap-2 text-lg font-extrabold tracking-tight">
            <img
              src={safeUrl(settings.siteLogo) ?? '/openpress-icon.svg'}
              alt=""
              width={24}
              height={24}
              decoding="async"
              style={{ width: 24, height: 24, flex: '0 0 auto', objectFit: 'contain' }}
            />
            <span data-op-site-title>{settings.siteTitle}</span>
          </a>
          <nav aria-label="Primary" className="flex flex-wrap items-center gap-4 text-sm font-medium text-zinc-600 dark:text-zinc-300">
            {items.map((item) => (
              <span key={`${item.url}-${item.label}`} className="inline-flex items-center gap-2">
                <SafeLink href={item.url} className="hover:text-indigo-600">
                  {item.label}
                </SafeLink>
                {item.children?.map((child) => (
                  <SafeLink
                    key={`${child.url}-${child.label}`}
                    href={child.url}
                    className="text-zinc-500 hover:text-indigo-600"
                  >
                    {child.label}
                  </SafeLink>
                ))}
              </span>
            ))}
            <a href="/search" className="hover:text-indigo-600">Search</a>
            <a href="/feed" className="hover:text-indigo-600">RSS</a>
          </nav>
        </div>
      </header>
      {headerImage ? (
        headerSources?.avifSrcSet || headerSources?.webpSrcSet ? (
          <picture>
            {headerSources.avifSrcSet ? (
              <source type="image/avif" srcSet={headerSources.avifSrcSet} sizes="100vw" />
            ) : null}
            {headerSources.webpSrcSet ? (
              <source type="image/webp" srcSet={headerSources.webpSrcSet} sizes="100vw" />
            ) : null}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={headerImage}
              srcSet={headerSources.srcSet}
              sizes={headerSources.srcSet ? '100vw' : undefined}
              alt=""
              width={headerSources.width}
              height={headerSources.height}
              loading="eager"
              fetchPriority="high"
              decoding="async"
              style={{ width: '100%', maxHeight: 320, objectFit: 'cover', display: 'block' }}
            />
          </picture>
        ) : (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={headerImage}
            srcSet={headerSources?.srcSet}
            sizes={headerSources?.srcSet ? '100vw' : undefined}
            alt=""
            width={headerSources?.width}
            height={headerSources?.height}
            loading="eager"
            fetchPriority="high"
            decoding="async"
            style={{ width: '100%', maxHeight: 320, objectFit: 'cover', display: 'block' }}
          />
        )
      ) : null}
      <main className="mx-auto grid w-full max-w-4xl flex-1 gap-8 px-4 py-10 lg:grid-cols-[minmax(0,1fr)_220px]">
        <div>{children}</div>
        {chrome.areas?.sidebar?.length ? (
          <aside className="space-y-4 text-sm text-zinc-600">
            <WidgetArea widgets={chrome.areas.sidebar} />
          </aside>
        ) : chrome.widgets?.sidebar?.length ? (
          <aside className="space-y-3 text-sm text-zinc-600">
            {chrome.widgets.sidebar.map((html, index) => (
              <div
                key={`sidebar-widget-${index}`}
                className="whitespace-pre-line"
                dangerouslySetInnerHTML={{ __html: sanitizeHtml(html) }}
              />
            ))}
          </aside>
        ) : null}
      </main>
      <footer className="border-t border-zinc-200 py-6 text-center text-sm text-zinc-500 dark:border-zinc-800">
        {chrome.assets?.map((asset) => {
          const href = safeUrl(asset.href);
          if (!href) return null;
          return asset.kind === 'style' ? (
            <link key={asset.handle} rel="stylesheet" href={href} />
          ) : (
            <script key={asset.handle} src={href} defer />
          );
        })}
        {footerItems.length ? (
          <nav aria-label="Footer" className="mb-3 flex justify-center gap-4">
            {footerItems.map((item) => (
              <SafeLink key={`${item.url}-${item.label}`} href={item.url}>
                {item.label}
              </SafeLink>
            ))}
          </nav>
        ) : null}
        {chrome.footer?.map((text, index) => (
          <p key={`footer-line-${index}`} className="mb-2 whitespace-pre-line">
            {text}
          </p>
        ))}
        {chrome.areas?.footer?.length ? (
          <div className="mx-auto mb-3 max-w-4xl space-y-4 px-4 text-left text-sm text-zinc-600">
            <WidgetArea widgets={chrome.areas.footer} />
          </div>
        ) : (
          chrome.widgets?.footer?.map((html, index) => (
            <div
              key={`footer-widget-${index}`}
              className="mb-2 whitespace-pre-line"
              dangerouslySetInnerHTML={{ __html: sanitizeHtml(html) }}
            />
          ))
        )}
        {privacy && privacyHref ? (
          <p className="mb-2">
            <a href={privacyHref}>Privacy Policy</a>
          </p>
        ) : null}
        {settings.siteTitle} &mdash; powered by{' '}
        <a
          href="https://github.com/foisalislambd/openpress"
          className="font-medium hover:text-indigo-600"
        >
          OpenPress
        </a>
      </footer>
    </div>
  );
}

function Home({ settings, posts }: ThemeHomeProps) {
  return (
    <div>
      <div className="mb-10 text-center">
        <h1 className="text-4xl font-extrabold tracking-tight">{settings.siteTitle}</h1>
        <p className="mt-2 text-zinc-500">{settings.siteDescription}</p>
      </div>
      <div className="grid gap-6 sm:grid-cols-2">
        {posts.items.map((post, index) => (
          <PostCard key={post.id} post={post} settings={settings} priority={index === 0} />
        ))}
      </div>
      <Pagination page={posts.page} totalPages={posts.totalPages} basePath="/" />
    </div>
  );
}

function Post(props: ThemeSingleProps) {
  const { content, comments, settings } = props;
  // Extra prop from the public post page (not part of ThemeSingleProps):
  // present when comments are paginated via ?cpage=.
  const commentPagination = (
    props as ThemeSingleProps & { commentPagination?: CommentPaginationInfo }
  ).commentPagination;
  const cover = content.coverImage
    ? safeMediaUrl(content.coverImage, { allowDataImage: true })
    : undefined;
  const coverSources = cover
    ? imageSources(cover, content as unknown as Record<string, unknown>, sanitizeMedia)
    : undefined;
  const coverSizes = '(min-width: 900px) 720px, 100vw';
  const coverImg = cover ? (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      src={cover}
      srcSet={coverSources?.srcSet}
      sizes={
        coverSources?.srcSet || coverSources?.webpSrcSet || coverSources?.avifSrcSet
          ? coverSizes
          : undefined
      }
      alt={content.title}
      width={coverSources?.width}
      height={coverSources?.height}
      loading="eager"
      fetchPriority="high"
      decoding="async"
      className="mt-6 w-full rounded-2xl object-cover"
    />
  ) : null;
  return (
    <article className={formatClassOf(content)}>
      <header className="mb-8">
        <div className="flex flex-wrap gap-2 text-sm font-medium text-indigo-600 dark:text-indigo-400">
          {content.categories?.map((c) => (
            <a key={c.id} href={termHref(c as { slug: string; link?: string }, 'category', settings)} className="hover:underline">
              {c.name}
            </a>
          ))}
        </div>
        <h1 className="mt-2 text-4xl font-extrabold tracking-tight">{content.title}</h1>
        <LanguageSwitch content={content} />
        <div className="mt-3 text-sm text-zinc-500">
          By{' '}
          <AuthorByline
            author={content.author as { name?: string; slug?: string | null } | undefined}
          />{' '}
          on <DateByline date={content.publishedAt} settings={settings} />
        </div>
        {coverImg && (coverSources?.avifSrcSet || coverSources?.webpSrcSet) ? (
          <picture>
            {coverSources.avifSrcSet ? (
              <source type="image/avif" srcSet={coverSources.avifSrcSet} sizes={coverSizes} />
            ) : null}
            {coverSources.webpSrcSet ? (
              <source type="image/webp" srcSet={coverSources.webpSrcSet} sizes={coverSizes} />
            ) : null}
            {coverImg}
          </picture>
        ) : (
          coverImg
        )}
      </header>
      <BlockRenderer blocks={content.blocks} />
      {content.tags?.length ? (
        <div className="mt-8 flex flex-wrap gap-2">
          {content.tags.map((t) => (
            <a
              key={t.id}
              href={termHref(t as { slug: string; link?: string }, 'tag', settings)}
              className="rounded-full bg-zinc-200 px-3 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-300 dark:bg-zinc-800 dark:text-zinc-300"
            >
              #{t.name}
            </a>
          ))}
        </div>
      ) : null}
      <section id="comments" className="mt-12 border-t border-zinc-200 pt-8 dark:border-zinc-800">
        <h2 className="mb-6 text-xl font-bold">
          Comments
          {commentPagination?.total !== undefined ? ` (${commentPagination.total})` : ''}
        </h2>
        <CommentList comments={comments} settings={settings} />
        {commentPagination ? <CommentPagination {...commentPagination} /> : null}
        <CommentForm contentId={content.id} closed={content.commentStatus === 'closed'} />
      </section>
    </article>
  );
}

function Page({ content }: ThemeSingleProps) {
  return (
    <article className={formatClassOf(content)}>
      <h1 className="mb-8 text-4xl font-extrabold tracking-tight">{content.title}</h1>
      <BlockRenderer blocks={content.blocks} />
    </article>
  );
}

function LanguageSwitch({ content }: { content: ThemeSingleProps['content'] }) {
  const translations = content.translations ?? [];
  if (translations.length < 2) return null;
  return (
    <nav aria-label="Languages" className="mt-3 flex flex-wrap gap-2 text-sm">
      {translations.map((item) => {
        const href = safeUrl(item.permalink);
        return href ? (
          <a key={item.locale} href={href} hrefLang={item.locale} className="rounded border border-zinc-300 px-2 py-0.5">
            {item.locale}
          </a>
        ) : (
          <span key={item.locale} className="rounded border border-zinc-300 px-2 py-0.5">
            {item.locale}
          </span>
        );
      })}
    </nav>
  );
}

function ArchiveCategory(props: ThemeArchiveProps) {
  return (
    <div data-template="archive-category">
      <Archive {...props} />
    </div>
  );
}

function ArchiveTag(props: ThemeArchiveProps) {
  return (
    <div data-template="archive-tag">
      <Archive {...props} />
    </div>
  );
}

function ArchiveAuthor(props: ThemeArchiveProps) {
  return (
    <div data-template="author">
      <Archive {...props} />
    </div>
  );
}

function ArchiveDate(props: ThemeArchiveProps) {
  return (
    <div data-template="date">
      <Archive {...props} />
    </div>
  );
}

function Archive({ title, posts, settings, paginationBasePath }: ThemeArchiveProps) {
  return (
    <div>
      <h1 className="mb-8 text-3xl font-extrabold tracking-tight">{title}</h1>
      <div className="grid gap-6 sm:grid-cols-2">
        {posts.items.map((post, index) => (
          <PostCard key={post.id} post={post} settings={settings} priority={index === 0} />
        ))}
      </div>
      <Pagination
        page={posts.page}
        totalPages={posts.totalPages}
        basePath={paginationBasePath ?? '?'}
      />
    </div>
  );
}

const theme: ThemeDefinition = {
  manifest: {
    id: 'default',
    name: 'OpenPress Default',
    description: 'A clean, modern default theme for OpenPress.',
    author: 'OpenPress',
    version: '0.1.0',
  },
  Layout,
  Home,
  Post,
  Page,
  Archive,
  templates: {
    home: Home,
    'single-post': Post,
    'single-page': Page,
    page: Page,
    single: Post,
    'archive-category': ArchiveCategory,
    'archive-tag': ArchiveTag,
    author: ArchiveAuthor,
    date: ArchiveDate,
    archive: Archive,
    search: Archive,
  },
};

export default theme;
export { BlockRenderer };
