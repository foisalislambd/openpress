import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getSettings } from '@/lib/api';
import { resolveThemeFor } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface Props {
  params: Promise<{ postType: string }>;
  searchParams: Promise<{ page?: string }>;
}

function prettify(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { postType } = await params;
  return {
    title: prettify(postType),
    alternates: { canonical: `/archive/${encodeURIComponent(postType)}` },
  };
}

/**
 * Custom post type archive (WP archive-{post_type} hierarchy). Reached
 * directly or through the type's rewrite base via middleware.
 */
export default async function PostTypeArchivePage({ params, searchParams }: Props) {
  const { postType } = await params;
  const { page } = await searchParams;
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(postType)) notFound();
  const settings = await getSettings();
  const theme = await resolveThemeFor(settings);
  const query = new URLSearchParams({
    type: 'POST',
    postType,
    page: String(Math.max(1, Number(page) || 1)),
    perPage: String(settings.postsPerPage ?? 10),
  });
  const res = await fetch(`${API_URL}/api/content/public?${query}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Post type archive request failed (${res.status})`);
  const posts = await res.json();
  return renderTemplate(
    theme,
    [`archive-${postType}`, 'archive', 'index'],
    theme.Archive,
    {
      settings,
      title: prettify(postType),
      posts,
      paginationBasePath: `/archive/${encodeURIComponent(postType)}`,
    },
  );
}
