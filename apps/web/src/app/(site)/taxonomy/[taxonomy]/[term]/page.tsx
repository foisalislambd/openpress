import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getSettings } from '@/lib/api';
import { resolveThemeFor } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface TermArchive {
  taxonomy: { slug: string; label: string; rewriteBase: string | null };
  term: { name: string; slug: string; description: string | null };
  posts: {
    items: never[];
    total: number;
    page: number;
    perPage: number;
    totalPages: number;
  };
  templates: string[];
}

async function fetchArchive(
  taxonomy: string,
  term: string,
  page: number,
  perPage: number,
): Promise<TermArchive | null> {
  const res = await fetch(
    `${API_URL}/api/taxonomy/${encodeURIComponent(taxonomy)}/${encodeURIComponent(term)}/archive?page=${page}&perPage=${perPage}`,
    { cache: 'no-store' },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Taxonomy archive request failed (${res.status})`);
  return (await res.json()) as TermArchive;
}

interface Props {
  params: Promise<{ taxonomy: string; term: string }>;
  searchParams: Promise<{ page?: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { taxonomy, term } = await params;
  try {
    const archive = await fetchArchive(taxonomy, term, 1, 1);
    if (!archive) return {};
    const canonical = archive.taxonomy.rewriteBase
      ? `/${archive.taxonomy.rewriteBase}/${encodeURIComponent(term)}`
      : `/taxonomy/${encodeURIComponent(taxonomy)}/${encodeURIComponent(term)}`;
    return {
      title: `${archive.taxonomy.label}: ${archive.term.name}`,
      description: archive.term.description ?? undefined,
      alternates: { canonical },
      openGraph: {
        title: `${archive.taxonomy.label}: ${archive.term.name}`,
        url: canonical,
        type: 'website',
      },
    };
  } catch (err) {
    console.error('Taxonomy archive metadata lookup failed.', err);
    return {};
  }
}

/** Custom taxonomy term archive (WP taxonomy-{taxonomy}-{term} hierarchy). */
export default async function TaxonomyArchivePage({ params, searchParams }: Props) {
  const { taxonomy, term } = await params;
  const { page } = await searchParams;
  const settings = await getSettings();
  const theme = await resolveThemeFor(settings);
  const archive = await fetchArchive(
    taxonomy,
    term,
    Math.max(1, Number(page) || 1),
    settings.postsPerPage ?? 10,
  );
  if (!archive) notFound();
  const basePath = archive.taxonomy.rewriteBase
    ? `/${archive.taxonomy.rewriteBase}/${encodeURIComponent(term)}`
    : `/taxonomy/${encodeURIComponent(taxonomy)}/${encodeURIComponent(term)}`;
  return (
    <>
      {archive.term.description ? (
        <p className="mb-6 text-zinc-500">{archive.term.description}</p>
      ) : null}
      {renderTemplate(theme, archive.templates, theme.Archive, {
        settings,
        title: `${archive.taxonomy.label}: ${archive.term.name}`,
        posts: archive.posts,
        paginationBasePath: basePath,
      })}
    </>
  );
}
