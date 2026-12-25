import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPublicPosts, getSettings } from '@/lib/api';
import { resolveThemeFor } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';
import {
  dateArchiveParent,
  dateArchiveTitle,
  parseDateArchive,
  parsePageParam,
} from '../../archive-helpers';

interface Props {
  params: Promise<{ parts: string[] }>;
  searchParams: Promise<{ page?: string }>;
}

// Date archives live under /date/... because a top-level [year] segment
// would collide with the existing [slug] content route.
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { parts } = await params;
  const archive = parseDateArchive(parts);
  if (!archive) return {};
  const settings = await getSettings();
  const locale = typeof settings.siteLanguage === 'string' ? settings.siteLanguage : undefined;
  const title = `Archives: ${dateArchiveTitle(archive, locale)}`;
  return {
    title,
    alternates: { canonical: archive.path },
    openGraph: { title, url: archive.path, type: 'website' },
  };
}

export default async function DateArchivePage({ params, searchParams }: Props) {
  const { parts } = await params;
  const { page: pageParam } = await searchParams;
  const archive = parseDateArchive(parts);
  if (!archive) notFound();

  const settings = await getSettings();
  const theme = await resolveThemeFor(settings);
  const locale = typeof settings.siteLanguage === 'string' ? settings.siteLanguage : undefined;
  const label = dateArchiveTitle(archive, locale);
  // No catch: API-down throws to the error boundary instead of a soft-404
  // empty archive. An empty period is a valid archive (200, no posts).
  const posts = await getPublicPosts({
    ...archive.params,
    page: parsePageParam(pageParam),
    perPage: settings.postsPerPage ?? 10,
  });
  const parent = dateArchiveParent(archive);
  const parentArchive = parent ? parseDateArchive(parent.split('/').slice(2)) : null;

  return (
    <>
      {parent && parentArchive ? (
        <nav aria-label="Breadcrumb" className="mb-4 text-sm text-zinc-500">
          <a href={parent} className="text-indigo-600 hover:underline dark:text-indigo-400">
            {dateArchiveTitle(parentArchive, locale)}
          </a>
          <span aria-hidden> / </span>
          <span aria-current="page">{label}</span>
        </nav>
      ) : null}
      {renderTemplate(
        theme,
        [
          archive.day !== undefined
            ? 'date-day'
            : archive.month !== undefined
              ? 'date-month'
              : 'date-year',
          'date',
          'archive',
        ],
        theme.Archive,
        {
          settings,
          title: `Archives: ${label}`,
          posts,
          paginationBasePath: archive.path,
        },
      )}
    </>
  );
}
