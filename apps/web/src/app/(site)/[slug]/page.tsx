import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { PasswordGate } from '@/components/password-gate';
import { getComments, getPublicContentBySlug, getSettings, isNotFoundError } from '@/lib/api';
import { resolveTheme } from '@/lib/themes';
import { renderTemplate } from '@/lib/templates';
import { jsonForScript } from '@/lib/safe-html';

interface Props {
  params: Promise<{ slug: string }>;
}

/**
 * Cookie-safe unlock cookie name for a slug. Must stay in sync with the same
 * helper in components/password-gate.tsx, which sets the cookie.
 */
function unlockCookieName(slug: string): string {
  const encoded = encodeURIComponent(slug).replace(/_/g, '__').replace(/%/g, '_');
  return `op_unlock_${encoded}`;
}

async function readUnlockToken(slug: string): Promise<string | undefined> {
  const jar = await cookies();
  // Fall back to the pre-sanitization raw-slug name so existing unlocks keep working.
  const value = jar.get(unlockCookieName(slug))?.value ?? jar.get(`op_unlock_${slug}`)?.value;
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  let content;
  try {
    // Pass the unlock token so an unlocked visitor gets full metadata; a
    // locked post is handled below without leaking excerpt/SEO fields.
    content = await getPublicContentBySlug(slug, await readUnlockToken(slug));
  } catch (error) {
    if (isNotFoundError(error)) return {};
    throw error;
  }
  if (content.passwordRequired) {
    // The API still returns excerpt/seo for locked posts (only blocks are
    // redacted), so emit no description/OG/Twitter until unlocked.
    return {
      title: content.title,
      alternates: { canonical: `/${encodeURIComponent(slug)}` },
      robots: { index: false, follow: false },
    };
  }
  const seo = content.seoHead;
  const legacy = content.seo as { title?: string; description?: string };
  const languages = Object.fromEntries((seo?.hreflang ?? []).map((item) => [item.locale, item.href]));
  return {
    title: seo?.title || legacy.title || content.title,
    description: seo?.description || legacy.description || content.excerpt || undefined,
    alternates: {
      canonical: seo?.canonical || `/${encodeURIComponent(slug)}`,
      languages: Object.keys(languages).length ? languages : undefined,
    },
    robots: seo?.robots,
    openGraph: seo
      ? {
          title: String(seo.openGraph.title ?? seo.title),
          description: String(seo.openGraph.description ?? seo.description),
          url: String(seo.openGraph.url ?? seo.canonical),
          images: Array.isArray(seo.openGraph.images) ? seo.openGraph.images.map(String) : undefined,
        }
      : {
          title: content.title,
          description: content.excerpt || undefined,
          url: `/${encodeURIComponent(slug)}`,
          type: content.type === 'PAGE' ? 'website' : 'article',
        },
    twitter: seo
      ? {
          card: seo.twitter.card === 'summary_large_image' ? 'summary_large_image' : 'summary',
          title: String(seo.twitter.title ?? seo.title),
          description: String(seo.twitter.description ?? seo.description),
          images: seo.twitter.image ? [String(seo.twitter.image)] : undefined,
        }
      : undefined,
  };
}

export default async function ContentPage({ params }: Props) {
  const { slug } = await params;
  const settings = await getSettings();
  const theme = await resolveTheme(settings.activeTheme);
  const unlock = await readUnlockToken(slug);

  let content;
  try {
    content = await getPublicContentBySlug(slug, unlock);
  } catch (error) {
    // Only a genuine 404 is a missing post. An API outage/5xx throws so the
    // error boundary serves a 5xx instead of deindexing every post as 404.
    if (isNotFoundError(error)) notFound();
    throw error;
  }

  if (content.passwordRequired) {
    return <PasswordGate slug={slug} title={content.title} excerpt={content.excerpt} />;
  }

  const comments = await getComments(content.id);
  const fallback = content.type === 'PAGE' ? theme.Page : theme.Post;
  return (
    <>
      {content.seoHead ? (
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonForScript(content.seoHead.jsonLd) }} />
      ) : null}
      {renderTemplate(theme, content.templates ?? [], fallback, { settings, content, comments })}
    </>
  );
}
