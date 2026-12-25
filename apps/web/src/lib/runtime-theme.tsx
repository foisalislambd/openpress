import Link from 'next/link';
import React from 'react';
import {
  formatSiteDate,
  safeUrl,
  sanitizeSpacing,
  sanitizeThemeColor,
  type Content,
  type SiteSettings,
  type ThemeArchiveProps,
  type ThemeDefinition,
  type ThemeHomeProps,
  type ThemeLayoutProps,
  type ThemeSingleProps,
} from '@openpress/shared';
import { BlockRenderer } from '@openpress/theme-default';
import { OpenPressMark } from '@/components/brand/openpress-mark';

// Runtime theme engine ("runtime-v1"): renders uploaded themes described by
// a theme.json manifest with design tokens + optional style.css.

export interface RuntimeThemeManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  engine: 'runtime-v1';
  tokens: Record<string, string>;
}

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface Tokens {
  background: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  accentText: string;
  headerBackground: string;
  headerText: string;
  font: string;
  radius: string;
  layout: 'cards' | 'list';
  maxWidth: string;
}

function normalizeTokens(raw: Record<string, string>): Tokens {
  return {
    background: sanitizeThemeColor(raw.background) || '#ffffff',
    surface: sanitizeThemeColor(raw.surface) || '#f7f7f8',
    text: sanitizeThemeColor(raw.text) || '#18181b',
    muted: sanitizeThemeColor(raw.muted) || '#71717a',
    accent: sanitizeThemeColor(raw.accent) || '#4f46e5',
    accentText: sanitizeThemeColor(raw.accentText) || '#ffffff',
    headerBackground: sanitizeThemeColor(raw.headerBackground) || sanitizeThemeColor(raw.accent) || '#4f46e5',
    headerText: sanitizeThemeColor(raw.headerText) || '#ffffff',
    font:
      raw.font === 'serif'
        ? "Georgia, 'Times New Roman', serif"
        : raw.font === 'mono'
          ? "'Cascadia Code', Consolas, monospace"
          : "system-ui, -apple-system, 'Segoe UI', sans-serif",
    radius: sanitizeSpacing(raw.radius) || '0.75rem',
    layout: raw.layout === 'list' ? 'list' : 'cards',
    maxWidth: sanitizeSpacing(raw.maxWidth) || '56rem',
  };
}

function formatDate(date?: string | null, settings?: SiteSettings) {
  return formatSiteDate(date, {
    dateFormat: typeof settings?.dateFormat === 'string' ? settings.dateFormat : undefined,
    timeFormat: typeof settings?.timeFormat === 'string' ? settings.timeFormat : undefined,
    timeZone: typeof settings?.timezone === 'string' ? settings.timezone : undefined,
    weekStartsOn: typeof settings?.weekStartsOn === 'string' || typeof settings?.weekStartsOn === 'number'
      ? settings.weekStartsOn
      : undefined,
    locale: typeof settings?.siteLanguage === 'string' ? settings.siteLanguage : undefined,
  });
}

function formatClassOf(content: unknown): string {
  const row = (content ?? {}) as { formatClass?: unknown; format?: unknown };
  if (typeof row.formatClass === 'string' && /^format-[a-z]+$/.test(row.formatClass)) {
    return row.formatClass;
  }
  const format = typeof row.format === 'string' ? row.format : 'standard';
  return /^[a-z]+$/.test(format) ? `format-${format}` : 'format-standard';
}

export function buildRuntimeTheme(
  manifest: RuntimeThemeManifest,
): ThemeDefinition {
  const t = normalizeTokens(manifest.tokens ?? {});

  function PostCard({ post, settings }: { post: Content; settings?: SiteSettings }) {
    return (
      <article
        className={formatClassOf(post)}
        style={{
          background: t.surface,
          borderRadius: t.radius,
          padding: '1.5rem',
        }}
      >
        <h2 style={{ fontSize: '1.25rem', fontWeight: 700, margin: 0 }}>
          <a href={safeUrl(post.permalink) ?? `/${encodeURIComponent(post.slug)}`} style={{ color: t.text, textDecoration: 'none' }}>
            {post.title}
          </a>
        </h2>
        {post.excerpt ? (
          <p style={{ color: t.muted, fontSize: '0.9rem', lineHeight: 1.6 }}>
            {post.excerpt}
          </p>
        ) : null}
        <div style={{ color: t.muted, fontSize: '0.8rem', marginTop: '0.75rem' }}>
          {post.author?.name} &middot; {formatDate(post.publishedAt, settings)}
        </div>
      </article>
    );
  }

  function PostGrid({ posts, settings }: { posts: ThemeHomeProps['posts']; settings?: SiteSettings }) {
    return (
      <div
        style={
          t.layout === 'cards'
            ? {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                gap: '1.25rem',
              }
            : { display: 'flex', flexDirection: 'column', gap: '1.25rem' }
        }
      >
        {posts.items.map((post) => (
          <PostCard key={post.id} post={post} settings={settings} />
        ))}
      </div>
    );
  }

  function Pager({ page, totalPages, basePath }: { page: number; totalPages: number; basePath?: string }) {
    if (totalPages <= 1) return null;
    const link = {
      color: t.accent,
      textDecoration: 'none',
      fontWeight: 600,
      fontSize: '0.9rem',
    } as const;
    const base = basePath && basePath.startsWith('/') ? basePath : '?';
    const separator = base.includes('?') ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '?';
    const pageUrl = (target: number) => `${base}${separator}page=${target}`;
    return (
      <nav
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          marginTop: '2.5rem',
        }}
      >
        {page > 1 ? <a href={pageUrl(page - 1)} style={link}>&larr; Newer</a> : <span />}
        {page < totalPages ? <a href={pageUrl(page + 1)} style={link}>Older &rarr;</a> : <span />}
      </nav>
    );
  }

  function Layout({ settings, pages, children }: ThemeLayoutProps) {
    return (
      <div
        style={{
          minHeight: '100vh',
          // Customizer background/font (CSS vars) override theme tokens;
          // inline token values alone would beat the preview stylesheet.
          background: `var(--op-background, ${t.background})`,
          color: t.text,
          fontFamily: `var(--op-font, ${t.font})`,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link
          rel="stylesheet"
          href={`${API_URL}/api/themes/installed/${encodeURIComponent(manifest.id)}/style.css`}
        />
        <header
          style={{ background: t.headerBackground, color: t.headerText }}
          className="rt-header"
        >
          <div
            style={{
              maxWidth: t.maxWidth,
              margin: '0 auto',
              padding: '1.25rem 1rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '0.75rem',
            }}
          >
            <Link
              href="/"
              style={{
                color: t.headerText,
                fontWeight: 800,
                fontSize: '1.25rem',
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.5rem',
              }}
            >
              <OpenPressMark size={24} />
              {settings.siteTitle}
            </Link>
            <nav style={{ display: 'flex', gap: '1.25rem' }}>
              <Link href="/" style={{ color: t.headerText, opacity: 0.9, textDecoration: 'none', fontSize: '0.9rem' }}>
                Home
              </Link>
              {pages.map((p) => (
                <a
                  key={p.id}
                  href={`/${encodeURIComponent(p.slug)}`}
                  style={{ color: t.headerText, opacity: 0.9, textDecoration: 'none', fontSize: '0.9rem' }}
                >
                  {p.title}
                </a>
              ))}
            </nav>
          </div>
        </header>
        <main
          style={{
            maxWidth: t.maxWidth,
            width: '100%',
            margin: '0 auto',
            padding: '2.5rem 1rem',
            flex: 1,
          }}
        >
          {children}
        </main>
        <footer
          style={{
            borderTop: `1px solid ${t.surface}`,
            padding: '1.5rem',
            textAlign: 'center',
            color: t.muted,
            fontSize: '0.85rem',
          }}
        >
          {(() => {
            const privacy = pages.find((page) => page.id === settings.privacyPageId);
            return privacy ? (
              <p>
                <a href={safeUrl(privacy.permalink) ?? `/${encodeURIComponent(privacy.slug)}`} style={{ color: t.muted }}>
                  Privacy Policy
                </a>
              </p>
            ) : null;
          })()}
          {settings.siteTitle} &mdash; powered by OpenPress ({manifest.name})
        </footer>
      </div>
    );
  }

  function Home({ settings, posts }: ThemeHomeProps) {
    return (
      <div>
        <div style={{ textAlign: 'center', marginBottom: '2.5rem' }}>
          <h1 style={{ fontSize: '2.25rem', fontWeight: 800, margin: 0 }}>
            {settings.siteTitle}
          </h1>
          <p style={{ color: t.muted }}>{settings.siteDescription}</p>
        </div>
        <PostGrid posts={posts} settings={settings} />
        <Pager page={posts.page} totalPages={posts.totalPages} />
      </div>
    );
  }

  function Post({ content, comments, settings }: ThemeSingleProps) {
    return (
      <article className={formatClassOf(content)}>
        <header style={{ marginBottom: '2rem' }}>
          <h1 style={{ fontSize: '2.25rem', fontWeight: 800, margin: 0 }}>
            {content.title}
          </h1>
          <div style={{ color: t.muted, fontSize: '0.9rem', marginTop: '0.5rem' }}>
            By {content.author?.name} on {formatDate(content.publishedAt, settings)}
          </div>
        </header>
        <BlockRenderer blocks={content.blocks} />
        <section style={{ marginTop: '3rem', borderTop: `1px solid ${t.surface}`, paddingTop: '2rem' }}>
          <h2 style={{ fontSize: '1.25rem', fontWeight: 700 }}>
            Comments ({comments.length})
          </h2>
          {comments.length === 0 ? (
            <p style={{ color: t.muted, fontSize: '0.9rem' }}>No comments yet.</p>
          ) : (
            comments.map((c) => (
              <div
                key={c.id}
                style={{
                  background: t.surface,
                  borderRadius: t.radius,
                  padding: '1rem',
                  marginBottom: '1rem',
                }}
              >
                <div style={{ fontWeight: 600, fontSize: '0.9rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  {c.avatar ? (
                    c.avatar.url ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={c.avatar.url}
                        alt=""
                        style={{ width: 32, height: 32, borderRadius: '50%', objectFit: 'cover' }}
                      />
                    ) : (
                      <span
                        aria-hidden
                        style={{
                          width: 32,
                          height: 32,
                          borderRadius: '50%',
                          background: t.background,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: '0.75rem',
                        }}
                      >
                        {c.avatar.style === 'blank' ? '' : c.avatar.initials}
                      </span>
                    )
                  ) : null}
                  {c.author?.name ?? c.guestName ?? 'Anonymous'}
                </div>
                <p style={{ margin: '0.25rem 0 0', fontSize: '0.95rem' }}>{c.body}</p>
                {c.replies?.length ? (
                  <div style={{ marginTop: '0.75rem', marginLeft: '1rem' }}>
                    {c.replies.map((reply) => (
                      <div key={reply.id} style={{ marginBottom: '0.5rem' }}>
                        <div style={{ fontWeight: 600, fontSize: '0.85rem' }}>
                          {reply.author?.name ?? reply.guestName ?? 'Anonymous'}
                        </div>
                        <p style={{ margin: '0.15rem 0 0', fontSize: '0.9rem' }}>{reply.body}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))
          )}
        </section>
      </article>
    );
  }

  function Page({ content }: ThemeSingleProps) {
    return (
      <article className={formatClassOf(content)}>
        <h1 style={{ fontSize: '2.25rem', fontWeight: 800, marginBottom: '2rem' }}>
          {content.title}
        </h1>
        <BlockRenderer blocks={content.blocks} />
      </article>
    );
  }

  function Archive({ title, posts, settings, paginationBasePath }: ThemeArchiveProps) {
    return (
      <div>
        <h1 style={{ fontSize: '1.75rem', fontWeight: 800, marginBottom: '2rem' }}>
          {title}
        </h1>
        <PostGrid posts={posts} settings={settings} />
        <Pager page={posts.page} totalPages={posts.totalPages} basePath={paginationBasePath} />
      </div>
    );
  }

  return {
    manifest: {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description ?? '',
      author: manifest.author ?? '',
      version: manifest.version,
    },
    Layout,
    Home,
    Post,
    Page,
    Archive,
  };
}
