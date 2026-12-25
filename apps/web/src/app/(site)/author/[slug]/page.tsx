import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { formatSiteDate, safeMediaUrl, safeUrl, type Content } from '@openpress/shared';
import { getAuthorArchive, getSettings, isNotFoundError } from '@/lib/api';
import { resolveThemeFor } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';
import { parsePageParam } from '../../archive-helpers';

interface Props {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ page?: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const settings = await getSettings();
  let archive;
  try {
    archive = await getAuthorArchive(slug, 1, settings.postsPerPage ?? 10);
  } catch (error) {
    // Unknown author: the page render 404s; emit no metadata for it.
    if (isNotFoundError(error)) return {};
    throw error;
  }
  const { author } = archive;
  const canonical = `/author/${encodeURIComponent(author.slug)}`;
  const description = author.bio?.trim().slice(0, 200) || undefined;
  const avatar = safeMediaUrl(author.avatarUrl ?? undefined);
  return {
    title: `Author: ${author.name}`,
    description,
    alternates: { canonical },
    openGraph: {
      title: `Author: ${author.name}`,
      description,
      url: canonical,
      type: 'profile',
      images: avatar ? [avatar] : undefined,
    },
    twitter: {
      card: 'summary',
      title: `Author: ${author.name}`,
      description,
      images: avatar ? [avatar] : undefined,
    },
  };
}

export default async function AuthorPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { page: pageParam } = await searchParams;
  const settings = await getSettings();
  const theme = await resolveThemeFor(settings);

  let archive;
  try {
    archive = await getAuthorArchive(
      slug,
      parsePageParam(pageParam),
      settings.postsPerPage ?? 10,
    );
  } catch (error) {
    // Only a genuine 404 (unknown slug / no published posts) is a missing
    // author; an API outage throws to the error boundary.
    if (isNotFoundError(error)) notFound();
    throw error;
  }
  const { author, posts } = archive;
  const avatar = safeMediaUrl(author.avatarUrl ?? undefined);
  const website = safeUrl(author.website ?? undefined);
  const joined = author.joinedAt
    ? formatSiteDate(author.joinedAt, {
        dateFormat: typeof settings.dateFormat === 'string' ? settings.dateFormat : undefined,
        timeZone: typeof settings.timezone === 'string' ? settings.timezone : undefined,
        locale: typeof settings.siteLanguage === 'string' ? settings.siteLanguage : undefined,
      })
    : '';
  // The endpoint returns a partial post projection without author/categories;
  // attach the author so theme bylines can link back to this archive.
  const items = posts.items.map(
    (post) =>
      ({
        ...post,
        author: {
          id: author.id ?? '',
          name: author.name,
          avatarUrl: author.avatarUrl ?? null,
          slug: author.slug,
        },
      }) as Content,
  );

  return (
    <>
      {/* Author header above the theme Archive list (Archive props carry no
          author, so the profile block lives here for every theme). The
          Archive template renders the single <h1>. */}
      <section
        aria-label={`About ${author.name}`}
        className="mb-8 flex flex-wrap items-start gap-4 rounded-2xl border border-zinc-200 p-6 dark:border-zinc-800"
      >
        {avatar ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={avatar}
            alt=""
            width={96}
            height={96}
            decoding="async"
            className="h-24 w-24 rounded-full object-cover"
          />
        ) : null}
        <div className="min-w-0 flex-1">
          {author.bio ? (
            <p className="whitespace-pre-line text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
              {author.bio}
            </p>
          ) : null}
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-zinc-500">
            <span>
              {posts.total} {posts.total === 1 ? 'post' : 'posts'}
            </span>
            {joined ? (
              <span>
                Joined{' '}
                <time dateTime={author.joinedAt ?? undefined}>{joined}</time>
              </span>
            ) : null}
            {website ? (
              <a
                href={website}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {website.replace(/^https?:\/\//, '').replace(/\/$/, '')}
              </a>
            ) : null}
          </p>
        </div>
      </section>
      {renderTemplate(theme, [`author-${author.slug}`, 'author', 'archive'], theme.Archive, {
        settings,
        title: `Author: ${author.name}`,
        posts: { ...posts, items },
        paginationBasePath: `/author/${encodeURIComponent(author.slug)}`,
      })}
    </>
  );
}
