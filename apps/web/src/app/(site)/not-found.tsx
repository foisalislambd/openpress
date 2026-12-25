import type { Metadata } from 'next';
import Link from 'next/link';
import { getSettings } from '@/lib/api';
import { resolveThemeFor } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';

export const metadata: Metadata = {
  title: 'Page not found',
  robots: { index: false, follow: false },
};

export default async function NotFound() {
  // Site-editor / theme '404' template wins when one exists; any failure
  // falls back to the built-in message (a 404 page must never 500).
  try {
    const settings = await getSettings();
    const theme = await resolveThemeFor(settings);
    if (theme.templates?.['404']) {
      return renderTemplate(theme, ['404'], theme.Archive, {
        settings,
        title: 'Page not found',
        posts: { items: [], total: 0, page: 1, perPage: 10, totalPages: 1 },
        paginationBasePath: '/',
      });
    }
  } catch (err) {
    console.error('Failed to render themed 404 template.', err);
  }
  return (
    <div className="py-20 text-center">
      <h1 className="text-5xl font-extrabold">404</h1>
      <p className="mt-4 text-zinc-500">This page could not be found.</p>
      <Link href="/" className="mt-6 inline-block text-indigo-600 hover:underline">
        Back to home
      </Link>
    </div>
  );
}
