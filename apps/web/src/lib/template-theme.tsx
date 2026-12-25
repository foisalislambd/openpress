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
  // Full template hierarchy: canonical names plus whatever the theme
  // declares. Site-editor overrides are served by the same endpoint, so
  // an override for e.g. 'author' or '404' is picked up here directly.
  const names = [
    ...new Set([
      ...(manifest.templates ?? []),
      'layout', 'front-page', 'home', 'index', 'single', 'page', 'archive',
      'category', 'tag', 'author', 'date', 'search', '404',
      'header', 'footer', 'sidebar',
    ]),
  ];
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
  // {{> header}} includes a template part (theme file or site-editor
  // override, both served by the template endpoint). A part override the
  // layout never references is still honoured: header is injected before
  // the yield, footer/sidebar after it.
  const expandParts = (source: string, depth = 0): string => {
    if (depth > 4) return source;
    return source.replace(/\{\{\s*>\s*([a-z0-9][a-z0-9-]*)\s*\}\}/g, (_match, part: string) =>
      files[part] ? expandParts(files[part], depth + 1) : '',
    );
  };
  const Layout = (({ settings, children }: ThemeLayoutProps) => {
    let source = files.layout || '<header><h1>{{site.title}}</h1></header>{{yield}}<footer></footer>';
    for (const part of ['header', 'footer', 'sidebar'] as const) {
      if (files[part] && !new RegExp(`\\{\\{\\s*>\\s*${part}\\s*\\}\\}`).test(source)) {
        source =
          part === 'header'
            ? `{{> header}}\n${source}`
            : `${source}\n{{> ${part}}}`;
      }
    }
    const html = renderThemeTemplate(expandParts(source), siteData(settings));
    const parts = splitYield(html);
    return (
      <div>
        <link rel="stylesheet" href={`${API_URL}/api/themes/installed/${encodeURIComponent(manifest.id)}/style.css`} />
        <div dangerouslySetInnerHTML={{ __html: parts.before }} />
        {children}
        <div dangerouslySetInnerHTML={{ __html: parts.after }} />
      </div>
    );
  }) as ComponentType<ThemeLayoutProps>;
  const homeView = (file: string | undefined) =>
    (({ settings, posts }: ThemeHomeProps) => {
      const html = renderThemeTemplate(
        expandParts(file || '<h1>{{site.title}}</h1>{{#posts}}<p><a href="{{url}}">{{title}}</a></p>{{/posts}}'),
        {
          ...siteData(settings),
          posts: posts.items.map((item) => ({
            title: item.title,
            excerpt: item.excerpt ?? '',
            url: safeUrl(item.permalink) ?? `/${encodeURIComponent(item.slug)}`,
          })),
        },
      );
      return <div dangerouslySetInnerHTML={{ __html: html }} />;
    }) as ComponentType<ThemeHomeProps>;
  const Home = homeView(files.index || files.home);
  const single = (file: string | undefined) =>
    ((props: ThemeSingleProps) => (
      <SingleTemplate source={file ? expandParts(file) : file} {...props} />
    )) as ComponentType<ThemeSingleProps>;
  const archiveView = (file: string | undefined) =>
    (({ settings, title, posts, paginationBasePath }: ThemeArchiveProps) => {
      const html = renderThemeTemplate(expandParts(file || '<h1>{{title}}</h1>'), {
        ...siteData(settings),
        title,
        pagination: paginationModel(posts, paginationBasePath),
        posts: posts.items.map((item) => ({
          title: item.title,
          excerpt: item.excerpt ?? '',
          url: safeUrl(item.permalink) ?? `/${encodeURIComponent(item.slug)}`,
        })),
      });
      return <div dangerouslySetInnerHTML={{ __html: html }} />;
    }) as ComponentType<ThemeArchiveProps>;
  const Archive = archiveView(files.archive || files.index);
  // Every fetched template (theme file or site-editor override) becomes a
  // named view, so hierarchy names like author/date/search/404 and
  // per-page template selections resolve through renderTemplate.
  const templates: Record<string, ComponentType<ThemeHomeProps>> = { index: Home };
  for (const [name, file] of Object.entries(files)) {
    if (['layout', 'header', 'footer', 'sidebar'].includes(name)) continue;
    if (name === 'home' || name === 'front-page' || name === 'index') {
      templates[name] = homeView(file);
    } else if (
      name === 'archive' || name === 'category' || name === 'tag' ||
      name === 'author' || name === 'date' || name === 'search' ||
      name.startsWith('archive-') || name.startsWith('taxonomy-')
    ) {
      templates[name] = archiveView(file) as ComponentType<ThemeHomeProps>;
    } else {
      templates[name] = single(file) as unknown as ComponentType<ThemeHomeProps>;
    }
  }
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
    templates,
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

function formatClassOf(content: unknown): string {
  const row = (content ?? {}) as { formatClass?: unknown; format?: unknown };
  if (typeof row.formatClass === 'string' && /^format-[a-z]+$/.test(row.formatClass)) {
    return row.formatClass;
  }
  const format = typeof row.format === 'string' ? row.format : 'standard';
  return /^[a-z]+$/.test(format) ? `format-${format}` : 'format-standard';
}

function SingleTemplate({ source, settings, content }: ThemeSingleProps & { source?: string }) {
  const html = renderThemeTemplate(source || '<h1>{{title}}</h1><p>{{excerpt}}</p>{{yield}}', {
    site: { title: settings.siteTitle, description: settings.siteDescription ?? '' },
    title: content.title,
    excerpt: content.excerpt ?? '',
  });
  const parts = splitYield(html);
  return (
    <article className={formatClassOf(content)}>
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
