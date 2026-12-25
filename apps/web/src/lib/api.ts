// Server-side API helpers (used by public site RSC pages)
import { cache } from 'react';
import { headers } from 'next/headers';
import type {
  Category,
  Comment,
  Content,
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
    return await get<Paginated<Content>>('/content/public?type=PAGE&perPage=100');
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
    return await get<Comment[]>(`/comments/content/${encodeURIComponent(contentId)}`);
  } catch (err) {
    console.error(`Failed to load comments for content ${contentId}.`, err);
    return [];
  }
});

export const getPublicCategories = cache(async (): Promise<Category[]> => {
  return get<Category[]>('/taxonomy/categories');
});

export const getPublicTags = cache(async (): Promise<Tag[]> => {
  return get<Tag[]>('/taxonomy/tags');
});
