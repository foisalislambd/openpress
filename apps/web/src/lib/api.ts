// Server-side API helpers (used by public site RSC pages)
import { cache } from 'react';
import { headers } from 'next/headers';
import type {
  Category,
  Comment,
  Content,
  Media,
  Paginated,
  SiteSettings,
  Tag,
} from '@openpress/shared';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

/** Carries the upstream status so pages can tell a real 404 from an outage. */
export class ApiError extends Error {
  status: number;
  constructor(path: string, status: number) {
    super(`API ${path} failed: ${status}`);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function isNotFoundError(err: unknown): boolean {
  return (
    err instanceof ApiError
      ? err.status === 404
      : typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404
  );
}

async function get<T>(path: string, unlock?: string, fresh = false): Promise<T> {
  let host = '';
  try {
    const incoming = await headers();
    host = incoming.get('x-forwarded-host') ?? incoming.get('host') ?? '';
  } catch {
    host = '';
  }
  const res = await fetch(`${API_URL}/api${path}`, {
    headers: {
      ...(host ? { 'x-openpress-host': host } : {}),
      ...(unlock ? { 'x-openpress-unlock': unlock } : {}),
    },
    ...(fresh || unlock ? { cache: 'no-store' as const } : { next: { revalidate: 10 } }),
  });
  if (!res.ok) throw new ApiError(path, res.status);
  return res.json();
}

// React cache() dedupes these within a single request render (root layout,
// site layout and the page itself all ask for settings). The fetch itself
// is no-store: settings carry the active theme, menus, widgets and
// customizer mods, and an admin change (theme activation, customizer
// publish) must reflect on the very next public load. A revalidate window
// served the previous theme until a later request revalidated it.
export const getSettings = cache(async (): Promise<SiteSettings> => {
  try {
    return await get<SiteSettings>('/settings', undefined, true);
  } catch (err) {
    console.error('Failed to load site settings; using defaults.', err);
    return {
      siteTitle: 'OpenPress',
      siteDescription: '',
      activeTheme: 'default',
      homepageType: 'latest-posts',
      homepageId: null,
      postsPerPage: 10,
      allowRegistration: false,
    };
  }
});

export interface ResolvedDesignPayload {
  themeId: string;
  design: import('@openpress/shared').ThemeDesign;
  themeDesign: import('@openpress/shared').ThemeDesign;
  variation: import('@openpress/shared').StyleVariation | null;
  variations: import('@openpress/shared').StyleVariation[];
  globalStyles: import('@openpress/shared').GlobalStyles;
  fonts: { id: string; family: string; slug: string; format: string; weight: number; style: string; url: string }[];
  css: string;
}

/** Resolved design system (palette/typography/spacing/elements/fonts). */
export const getDesign = cache(async (): Promise<ResolvedDesignPayload | null> => {
  try {
    return await get<ResolvedDesignPayload>('/design', undefined, true);
  } catch (err) {
    console.error('Failed to load design system; continuing without it.', err);
    return null;
  }
});

export function getPublicPosts(params: Record<string, string | number>) {
  const qs = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)]),
  );
  return get<Paginated<Content>>(`/content/public?type=POST&${qs}`);
}

export const getPublicPages = cache(async (): Promise<Paginated<Content>> => {
  try {
    // API caps perPage at 100; nav fallbacks should not silently lose pages
    // at 20. Sites with more than 100 pages need a menu (or API pagination).
    return await get<Paginated<Content>>('/content/public?type=PAGE&perPage=100&orderBy=menu_order&order=asc');
  } catch (err) {
    console.error('Failed to load public pages for navigation.', err);
    return { items: [], total: 0, page: 1, perPage: 100, totalPages: 0 };
  }
});

export function getPublicContentBySlug(slug: string, unlock?: string) {
  return get<Content>(`/content/public/slug/${encodeURIComponent(slug)}`, unlock);
}

export function getPublicContentById(id: string) {
  return get<Content>(`/content/public/id/${encodeURIComponent(id)}`);
}

/** Public attachment page data (no EXIF/metadata — admin-only). */
export interface PublicAttachment extends Media {
  parent: { title: string; slug: string; url: string } | null;
}

export function getPublicAttachment(slugOrId: string) {
  return get<PublicAttachment>(
    `/media/public/attachment/${encodeURIComponent(slugOrId)}`,
  );
}

export const getPluginChrome = cache(async () => {
  try {
    return await get<{
      assets: { href: string; kind: 'style' | 'script'; handle: string }[];
      widgets: { sidebar: string[]; footer: string[] };
      blocks: { pluginId: string; name: string; title: string }[];
      head?: string[];
      footer?: string[];
    }>('/plugins/chrome');
  } catch (err) {
    console.error('Failed to load plugin chrome.', err);
    return {
      assets: [],
      widgets: { sidebar: [], footer: [] },
      blocks: [],
      head: [],
      footer: [],
    };
  }
});

export const getComments = cache(async (contentId: string): Promise<Comment[]> => {
  try {
    const data = await get<Comment[] | { items: Comment[] }>(
      `/comments/content/${encodeURIComponent(contentId)}`,
    );
    return Array.isArray(data) ? data : data.items;
  } catch (err) {
    console.error(`Failed to load comments for content ${contentId}.`, err);
    return [];
  }
});

/**
 * One page of threaded top-level comments. The API paginates roots (replies
 * stay nested) when page/perPage are given; a bare-array response from an
 * older API is sliced here so callers always get pagination totals.
 */
export const getCommentsPage = cache(
  async (contentId: string, page: number, perPage: number): Promise<Paginated<Comment>> => {
    try {
      const data = await get<Comment[] | Paginated<Comment>>(
        `/comments/content/${encodeURIComponent(contentId)}?page=${page}&perPage=${perPage}`,
      );
      if (Array.isArray(data)) {
        const totalPages = Math.max(1, Math.ceil(data.length / perPage));
        const current = Math.min(page, totalPages);
        return {
          items: data.slice((current - 1) * perPage, current * perPage),
          total: data.length,
          page: current,
          perPage,
          totalPages,
        };
      }
      return data;
    } catch (err) {
      console.error(`Failed to load comments for content ${contentId}.`, err);
      return { items: [], total: 0, page: 1, perPage, totalPages: 1 };
    }
  },
);

export interface PublicAuthor {
  id?: string;
  name: string;
  slug: string;
  bio?: string | null;
  website?: string | null;
  avatarUrl?: string | null;
  joinedAt?: string | null;
}

export interface AuthorArchive {
  author: PublicAuthor;
  posts: Paginated<Content>;
}

/**
 * Public author archive. Throws ApiError 404 for unknown slugs and for
 * authors without published posts (the API does not enumerate accounts).
 * Post items are a partial Content projection (id/title/slug/excerpt/
 * coverImage/publishedAt/postType).
 */
export const getAuthorArchive = cache(
  async (slug: string, page: number, perPage: number): Promise<AuthorArchive> => {
    return get<AuthorArchive>(
      `/authors/${encodeURIComponent(slug)}?page=${page}&perPage=${perPage}`,
    );
  },
);

export const getPublicCategories = cache(async (): Promise<Category[]> => {
  return get<Category[]>('/taxonomy/categories');
});

export const getPublicTags = cache(async (): Promise<Tag[]> => {
  return get<Tag[]>('/taxonomy/tags');
});
