import type { ComponentType } from 'react';
import { headers } from 'next/headers';
import type {
  ThemeArchiveProps,
  ThemeDefinition,
  ThemeHomeProps,
  ThemeLayoutProps,
  ThemeSingleProps,
} from '@openpress/shared';
import { BlockRenderer } from '@openpress/theme-default';

/**
 * Site-editor overrides on the web side (WP-parity P8).
 *
 * template-v1 themes need nothing here: the API serves override HTML from
 * the template endpoint, so buildTemplateTheme renders it directly.
 * Runtime/default/react themes get block-document overrides: a template
 * override replaces the named view, part overrides render in layout slots
 * (header above the page, footer below it, sidebar as an aside after it).
 * Dynamic blocks arrive pre-expanded from the API resolved endpoint;
 * post-context blocks (postTitle/postContent/...) are bound to the current
 * content here, since the API expansion has no single-post context.
 */

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export interface TemplateOverrideEntry {
  format: 'html' | 'blocks';
  html: string;
  blocks: unknown[];
}

export interface ResolvedOverrides {
  themeId: string;
  templates: Record<string, TemplateOverrideEntry>;
  parts: Record<string, TemplateOverrideEntry>;
}

export async function fetchTemplateOverrides(themeId: string): Promise<ResolvedOverrides> {
  const empty: ResolvedOverrides = { themeId, templates: {}, parts: {} };
  try {
    const res = await fetch(
      `${API_URL}/api/themes/site-editor/resolved?theme=${encodeURIComponent(themeId)}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return empty;
    const body = (await res.json()) as Partial<ResolvedOverrides>;
    return {
      themeId,
      templates: body.templates ?? {},
      parts: body.parts ?? {},
    };
  } catch (err) {
    console.error(`Failed to load template overrides for theme "${themeId}".`, err);
    return empty;
  }
}

/**
 * Inactive-theme preview: middleware verifies the admin session against
 * the API when ?theme= is present and forwards the choice as a request
 * header. Without that header (anonymous, or no preview requested) the
 * active theme is used.
 */
export async function previewThemeId(): Promise<string | null> {
  try {
    const incoming = await headers();
    const value = incoming.get('x-op-preview-theme');
    return value && /^[a-z0-9][a-z0-9-_]{0,40}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

type BlockRecord = {
  id?: string;
  type?: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: unknown[];
  [key: string]: unknown;
};

function textBlock(id: string, type: string, text: string, props: Record<string, unknown> = {}) {
  return {
    id,
    type,
    props,
    content: [{ type: 'text', text, styles: {} }],
    children: [],
  };
}

/**
 * Body blocks with any nested postContent removed: splicing the body
 * into a template postContent must not re-splice itself (recursion
 * guard; the API expansion applies the same rule server-side).
 */
function bodyWithoutPostContent(blocks: unknown[], depth = 0): unknown[] {
  if (depth > 12) return [];
  const out: unknown[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const record = block as BlockRecord;
    if (record.type === 'postContent') continue;
    out.push(
      Array.isArray(record.children)
        ? { ...record, children: bodyWithoutPostContent(record.children, depth + 1) }
        : record,
    );
  }
  return out;
}

/** Bind post-context dynamic blocks to the content being rendered. */
export function bindPostContext(blocks: unknown[], props: ThemeSingleProps): unknown[] {
  const { content } = props;
  const walk = (list: unknown[], depth: number): unknown[] => {
    if (depth > 12) return [];
    const out: unknown[] = [];
    for (const block of list) {
      if (!block || typeof block !== 'object') continue;
      const record = block as BlockRecord;
      switch (record.type) {
        case 'postContent':
          out.push(...bodyWithoutPostContent((content.blocks as unknown[]) ?? []));
          continue;
        case 'postTitle':
          out.push(textBlock(record.id ?? 'op-post-title', 'heading', content.title, { level: 1 }));
          continue;
        case 'postExcerpt':
          if (content.excerpt) out.push(textBlock(record.id ?? 'op-post-excerpt', 'paragraph', content.excerpt));
          continue;
        case 'postAuthor':
          if (content.author?.name) {
            out.push(textBlock(record.id ?? 'op-post-author', 'paragraph', content.author.name));
          }
          continue;
        case 'postDate':
          if (content.publishedAt) {
            out.push(
              textBlock(
                record.id ?? 'op-post-date',
                'paragraph',
                new Date(content.publishedAt).toLocaleDateString(),
              ),
            );
          }
          continue;
        case 'postFeaturedImage':
          if (content.coverImage) {
            out.push({
              id: record.id ?? 'op-post-image',
              type: 'image',
              props: { src: content.coverImage, alt: content.title },
              content: [],
              children: [],
            });
          }
          continue;
        default:
          out.push(
            Array.isArray(record.children)
              ? { ...record, children: walk(record.children, depth + 1) }
              : record,
          );
      }
    }
    return out;
  };
  return walk(blocks, 0);
}

function OverrideView({ entry, single }: { entry: TemplateOverrideEntry; single?: ThemeSingleProps }) {
  if (entry.format === 'html') {
    return <div dangerouslySetInnerHTML={{ __html: entry.html }} />;
  }
  const blocks = single ? bindPostContext(entry.blocks, single) : entry.blocks;
  return <BlockRenderer blocks={blocks as never} />;
}

/** Wrap a resolved theme with its site-editor overrides. */
export function applyTemplateOverrides(
  theme: ThemeDefinition,
  overrides: ResolvedOverrides,
): ThemeDefinition {
  const templateEntries = Object.entries(overrides.templates);
  const partEntries = Object.entries(overrides.parts);
  if (templateEntries.length === 0 && partEntries.length === 0) return theme;

  const templates: NonNullable<ThemeDefinition['templates']> = { ...(theme.templates ?? {}) };
  for (const [name, entry] of templateEntries) {
    if (name === 'layout') continue; // handled as Layout below
    const View = ((props: ThemeHomeProps & ThemeSingleProps & ThemeArchiveProps) => (
      <OverrideView entry={entry} single={props.content ? (props as ThemeSingleProps) : undefined} />
    )) as ComponentType<ThemeHomeProps>;
    templates[name] = View;
  }

  const BaseLayout = theme.Layout;
  const layoutOverride = overrides.templates.layout;
  const header = overrides.parts.header;
  const footer = overrides.parts.footer;
  const sidebar = overrides.parts.sidebar;
  const Layout = ((props: ThemeLayoutProps) => {
    const inner = (
      <>
        {header ? (
          <div data-op-template-part="header">
            <OverrideView entry={header} />
          </div>
        ) : null}
        {props.children}
        {sidebar ? (
          <aside data-op-template-part="sidebar">
            <OverrideView entry={sidebar} />
          </aside>
        ) : null}
        {footer ? (
          <div data-op-template-part="footer">
            <OverrideView entry={footer} />
          </div>
        ) : null}
      </>
    );
    if (layoutOverride) {
      return (
        <div data-op-template="layout">
          <OverrideView entry={layoutOverride} />
          {inner}
        </div>
      );
    }
    return <BaseLayout {...props}>{inner}</BaseLayout>;
  }) as ComponentType<ThemeLayoutProps>;

  return { ...theme, Layout, templates };
}
