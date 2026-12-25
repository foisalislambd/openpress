import type { ComponentType } from 'react';
import { safeUrl, type Content, type ThemeArchiveProps, type ThemeDefinition, type ThemeHomeProps, type ThemeLayoutProps, type ThemeSingleProps } from '@openpress/shared';
import { BlockRenderer } from '@openpress/theme-default';
import { renderThemeTemplate, splitYield } from '../../../../packages/theme-sdk/src/templates';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

type TemplateFiles = Record<string, string>;

export async function buildTemplateTheme(manifest: {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  templates?: string[];
}): Promise<ThemeDefinition> {
  const names = [...new Set([...(manifest.templates ?? []), 'layout', 'index', 'single', 'page', 'archive', 'header', 'footer'])];
  const files: TemplateFiles = {};
  await Promise.all(
    names.map(async (name) => {
      try {
        const res = await fetch(`${API_URL}/api/themes/installed/${encodeURIComponent(manifest.id)}/template?name=${encodeURIComponent(name)}`, {
          // No data cache: a re-uploaded/just-activated theme must render
          // its current templates on the next load, not stale copies.
          cache: 'no-store',
        });
        if (!res.ok) return;
        const body = (await res.json()) as { html?: string };
        if (body.html) files[name] = body.html;
      } catch (err) {
        // A missing template falls through to the next view, but log it so a
        // broken theme install is distinguishable from an absent template.
        console.error(`Failed to load template "${name}" for theme "${manifest.id}".`, err);
      }
    }),
  );
  const siteData = (settings: {
    siteTitle: string;
    siteDescription?: string;
    themeMods?: unknown;
    menus?: unknown;
    menuLocations?: unknown;
    widgets?: unknown;
  }) => themeView(settings);
  const Layout = (({ settings, children }: ThemeLayoutProps) => {
    const html = renderThemeTemplate(files.layout || '<header><h1>{{site.title}}</h1></header>{{yield}}<footer></footer>', siteData(settings));
    const parts = splitYield(html);
    return (
      <div className="op-site">
        <link rel="stylesheet" href={`${API_URL}/api/themes/installed/${encodeURIComponent(manifest.id)}/style.css`} />
        <div dangerouslySetInnerHTML={{ __html: parts.before }} />
        {children}
        <div dangerouslySetInnerHTML={{ __html: parts.after }} />
      </div>
    );
  }) as ComponentType<ThemeLayoutProps>;
  const Home = (({ settings, posts }: ThemeHomeProps) => {
    const html = renderThemeTemplate(files.index || files.home || '<h1>{{site.title}}</h1>{{#posts}}<p><a href="{{url}}">{{title}}</a></p>{{/posts}}', {
      ...siteData(settings),
      posts: posts.items.map((item) => ({
        title: item.title,
        excerpt: item.excerpt ?? '',
        url: safeUrl(item.permalink) ?? `/${encodeURIComponent(item.slug)}`,
      })),
    });
    return <div dangerouslySetInnerHTML={{ __html: html }} />;
  }) as ComponentType<ThemeHomeProps>;
  const single = (file: string | undefined) =>
    ((props: ThemeSingleProps) => <SingleTemplate source={file} {...props} />) as ComponentType<ThemeSingleProps>;
  const Archive = (({ settings, title, posts, paginationBasePath }: ThemeArchiveProps) => {
    const html = renderThemeTemplate(files.archive || files.index || '<h1>{{title}}</h1>', {
      ...siteData(settings),
      title,
      pagination: paginationModel(posts, paginationBasePath),
      posts: posts.items.map((item) => ({ title: item.title, excerpt: item.excerpt ?? '', url: safeUrl(item.permalink) ?? `/${encodeURIComponent(item.slug)}` })),
    });
    return <div dangerouslySetInnerHTML={{ __html: html }} />;
  }) as ComponentType<ThemeArchiveProps>;
  return {
    manifest: {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description || '',
      author: manifest.author || '',
      version: manifest.version,
    },
    Layout,
    Home,
    Post: single(files.single || files.index),
    Page: single(files.page || files.single || files.index),
    Archive,
    templates: {
      ...(files['front-page'] ? { 'front-page': Home } : {}),
      ...(files.home ? { home: Home } : {}),
      ...(files.single ? { single: single(files.single) } : {}),
      ...(files.page ? { page: single(files.page) } : {}),
      ...(files.archive ? { archive: Archive } : {}),
      index: Home,
    },
  };
}

function themeView(settings: {
  siteTitle: string;
  siteDescription?: string;
  themeMods?: unknown;
  menus?: unknown;
  menuLocations?: unknown;
  widgets?: unknown;
}) {
  const mods = settings.themeMods && typeof settings.themeMods === 'object' ? (settings.themeMods as Record<string, unknown>) : {};
  const plainMods: Record<string, string> = {};
  for (const [key, value] of Object.entries(mods)) {
    if (typeof value === 'string' || typeof value === 'number') plainMods[key] = String(value);
  }
  return {
    site: { title: settings.siteTitle, description: settings.siteDescription ?? '' },
    mods: plainMods,
    menus: menuModel(settings.menus, settings.menuLocations),
    widgets: widgetModel(settings.widgets),
  };
}

function menuModel(menus: unknown, locations: unknown) {
  const list = Array.isArray(menus) ? menus : [];
  const assigned = locations && typeof locations === 'object' ? (locations as Record<string, unknown>) : {};
  const out: Record<string, { title: string; url: string }[]> = {};
  for (const [location, name] of Object.entries(assigned)) {
    const menu = list.find((item) => item && typeof item === 'object' && (item as { name?: string }).name === name);
    const items = menu && Array.isArray((menu as { items?: unknown[] }).items) ? (menu as { items: unknown[] }).items : [];
    out[location] = items.flatMap((item) => flattenMenu(item));
  }
  return out;
}

function flattenMenu(item: unknown): { title: string; url: string }[] {
  if (!item || typeof item !== 'object') return [];
  const record = item as { title?: string; label?: string; url?: string; children?: unknown[] };
  const title = String(record.title || record.label || '');
  const url = safeUrl(record.url) ?? '';
  const children = Array.isArray(record.children) ? record.children.flatMap((child) => flattenMenu(child)) : [];
  return title ? [{ title, url }, ...children] : children;
}

function widgetModel(widgets: unknown) {
  const source = widgets && typeof widgets === 'object' ? (widgets as Record<string, unknown>) : {};
  const out: Record<string, { title: string; text: string }[]> = {};
  for (const [area, items] of Object.entries(source)) {
    if (!Array.isArray(items)) continue;
    out[area] = items.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const row = item as { title?: string; text?: string };
      return [{ title: String(row.title ?? ''), text: String(row.text ?? '').replace(/<[^>]+>/g, '') }];
    });
  }
  return out;
}

function SingleTemplate({ source, settings, content }: ThemeSingleProps & { source?: string }) {
  const html = renderThemeTemplate(source || '<h1>{{title}}</h1><p>{{excerpt}}</p>{{yield}}', {
    site: { title: settings.siteTitle, description: settings.siteDescription ?? '' },
    title: content.title,
    excerpt: content.excerpt ?? '',
  });
  const parts = splitYield(html);
  return (
    <article>
      <div dangerouslySetInnerHTML={{ __html: parts.before }} />
      <BlockRenderer blocks={content.blocks as Content['blocks']} />
      <div dangerouslySetInnerHTML={{ __html: parts.after }} />
    </article>
  );
}

function paginationModel(
  posts: { page: number; totalPages: number },
  basePath?: string,
) {
  const base = basePath && basePath.startsWith('/') ? basePath : '?';
  const separator = base.includes('?') ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '?';
  const pageUrl = (page: number) => `${base}${separator}page=${page}`;
  return {
    page: posts.page,
    totalPages: posts.totalPages,
    prevUrl: posts.page > 1 ? pageUrl(posts.page - 1) : '',
    nextUrl: posts.page < posts.totalPages ? pageUrl(posts.page + 1) : '',
  };
}
