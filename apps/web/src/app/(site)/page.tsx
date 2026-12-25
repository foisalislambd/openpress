import type { Metadata } from 'next';
import {
  getComments,
  getPublicContentById,
  getPublicPosts,
  getSettings,
  isNotFoundError,
} from '@/lib/api';
import { resolveTheme } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';

export async function generateMetadata(): Promise<Metadata> {
  const settings = await getSettings();
  return {
    title: { absolute: settings.siteTitle },
    description: settings.siteDescription || undefined,
    alternates: { canonical: '/' },
    openGraph: {
      title: settings.siteTitle,
      description: settings.siteDescription || undefined,
      url: '/',
      siteName: settings.siteTitle,
      type: 'website',
    },
  };
}

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page } = await searchParams;
  const settings = await getSettings();
  const theme = await resolveTheme(settings.activeTheme);

  // "Reading" setting: homepage can be a static page instead of latest posts
  let staticPage: { content: Awaited<ReturnType<typeof getPublicContentById>>; comments: Awaited<ReturnType<typeof getComments>> } | null = null;
  if (settings.homepageType === 'static-page' && settings.homepageId) {
    try {
      const content = await getPublicContentById(settings.homepageId);
      const comments = await getComments(content.id);
      staticPage = { content, comments };
    } catch (error) {
      // A deleted/unpublished homepage (404) falls back to latest posts; an
      // API outage must surface as an error, not silently swap the homepage.
      if (!isNotFoundError(error)) throw error;
      staticPage = null;
    }
  }
  if (staticPage) {
    return renderTemplate(theme, staticPage.content.templates ?? ['single-page', 'page'], theme.Page, {
      settings,
      content: staticPage.content,
      comments: staticPage.comments,
    });
  }

  // No catch: API-down throws to the error boundary instead of a 200 empty home.
  const posts = await getPublicPosts({
    page: page ?? 1,
    perPage: settings.postsPerPage ?? 10,
  });
  return renderTemplate(theme, ['front-page', 'home'], theme.Home, { settings, posts });
}
