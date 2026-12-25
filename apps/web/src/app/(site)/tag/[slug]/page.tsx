import type { Metadata } from 'next';
import { getPublicTags, getPublicPosts, getSettings } from '@/lib/api';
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
  // Prefer the real term name from a post with the tag; fall back to the
  // prettified slug. A metadata fetch failure must not mask the page error,
  // so it is logged and the page render below surfaces API failures itself.
  let name = prettifySlug(slug);
  try {
    const terms = await getPublicTags();
    const term = terms.find((item) => item.slug === slug);
    if (term?.name) name = term.name;
  } catch (error) {
    console.error(`Tag metadata lookup failed for "${slug}":`, error);
  }
  const settings = await getSettings().catch(() => null);
  const configuredBase = settings?.tagBase;
  const base =
    typeof configuredBase === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(configuredBase)
      ? configuredBase
      : 'tag';
  const canonical = `/${base}/${encodeURIComponent(slug)}`;
  return {
    title: `Tag: ${name}`,
    alternates: { canonical },
    openGraph: { title: `Tag: ${name}`, url: canonical, type: 'website' },
  };
}

export default async function TagPage({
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
  const terms = await getPublicTags();
  const knownTerm = terms.find((item) => item.slug === slug);
  if (!knownTerm) notFound();
  const posts = await getPublicPosts({
    tag: slug,
    page: page ?? 1,
    perPage: settings.postsPerPage ?? 10,
  });
  return renderTemplate(theme, [`archive-post_tag-${slug}`, 'archive-tag', 'archive'], theme.Archive, {
    settings,
    title: `Tag: ${knownTerm.name || prettifySlug(slug)}`,
    posts,
    paginationBasePath: `/${
      typeof settings.tagBase === 'string' &&
      /^[a-z0-9][a-z0-9-]{0,60}$/.test(settings.tagBase)
        ? settings.tagBase
        : 'tag'
    }/${encodeURIComponent(slug)}`,
  });
}
