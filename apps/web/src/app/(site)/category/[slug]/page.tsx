import type { Metadata } from 'next';
import { getPublicCategories, getPublicPosts, getSettings } from '@/lib/api';
import { notFound } from 'next/navigation';
import { resolveThemeFor } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';

function prettifySlug(slug: string): string {
  let decoded = slug;
  try {
    decoded = decodeURIComponent(slug);
  } catch {
    // Keep the raw slug.
  }
  return decoded
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase()) || slug;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  // Prefer the real term name from a post in the category; fall back to the
  // prettified slug. A metadata fetch failure must not mask the page error,
  // so it is logged and the page render below surfaces API failures itself.
  let name = prettifySlug(slug);
  try {
    const terms = await getPublicCategories();
    const term = terms.find((item) => item.slug === slug);
    if (term?.name) name = term.name;
  } catch (error) {
    console.error(`Category metadata lookup failed for "${slug}":`, error);
  }
  const settings = await getSettings().catch(() => null);
  const configuredBase = settings?.categoryBase;
  const base =
    typeof configuredBase === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(configuredBase)
      ? configuredBase
      : 'category';
  const canonical = `/${base}/${encodeURIComponent(slug)}`;
  return {
    title: `Category: ${name}`,
    alternates: { canonical },
    openGraph: { title: `Category: ${name}`, url: canonical, type: 'website' },
  };
}

export default async function CategoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { slug } = await params;
  const { page } = await searchParams;
  const settings = await getSettings();
  const theme = await resolveThemeFor(settings);
  // Unknown term is a real 404; API-down throws to the error boundary
  // instead of a soft-404 200 page with zero posts.
  const terms = await getPublicCategories();
  const knownTerm = terms.find((item) => item.slug === slug);
  if (!knownTerm) notFound();
  const posts = await getPublicPosts({
    category: slug,
    page: page ?? 1,
    perPage: settings.postsPerPage ?? 10,
  });
  return renderTemplate(theme, [`archive-category-${slug}`, 'archive-category', 'archive'], theme.Archive, {
    settings,
    title: `Category: ${knownTerm.name || prettifySlug(slug)}`,
    posts,
    paginationBasePath: `/${
      typeof settings.categoryBase === 'string' &&
      /^[a-z0-9][a-z0-9-]{0,60}$/.test(settings.categoryBase)
        ? settings.categoryBase
        : 'category'
    }/${encodeURIComponent(slug)}`,
  });
}
