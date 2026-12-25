import type { Metadata } from 'next';
import { getPublicPosts, getSettings } from '@/lib/api';
import { resolveTheme } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';

export const metadata: Metadata = {
  title: 'Search',
  alternates: { canonical: '/search' },
  robots: { index: false, follow: false },
};

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; page?: string }>;
}) {
  const { q = '', page = '1' } = await searchParams;
  const settings = await getSettings();
  const theme = await resolveTheme(settings.activeTheme);
  const query = q.trim();
  // No catch: API-down throws to the error boundary instead of a soft-404
  // 200 page that looks like "no results".
  const posts = query
    ? await getPublicPosts({ search: query, page, perPage: settings.postsPerPage ?? 10 })
    : { items: [], total: 0, page: 1, perPage: 10, totalPages: 0 };
  return (
    <div>
      <form action="/search" className="mb-8 flex gap-2" role="search">
        <label className="sr-only" htmlFor="q">
          Search
        </label>
        <input
          id="q"
          name="q"
          type="search"
          autoComplete="off"
          defaultValue={query}
          placeholder="Search posts"
          className="w-full rounded border border-zinc-300 px-3 py-2"
        />
        <button type="submit" className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white">
          Search
        </button>
      </form>
      {/* The archive template renders the single <h1>; this page adds none. */}
      {renderTemplate(theme, ['search', 'archive'], theme.Archive, {
        settings,
        title: query ? `Search results for “${query}”` : 'Search',
        posts,
        // Pagination base keeps ?q= on page 2+ (default theme Archive).
        paginationBasePath: query ? `/search?q=${encodeURIComponent(query)}` : '/search',
        searchQuery: query,
      })}
    </div>
  );
}
