import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { safeMediaUrl } from '@openpress/shared';
import { getPublicAttachment, isNotFoundError } from '@/lib/api';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

function absolute(url: string) {
  return url.startsWith('http') ? url : `${API_URL}${url}`;
}

function titleOf(attachment: { alt?: string | null; filename: string }) {
  return attachment.alt?.trim() || attachment.filename;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  try {
    const attachment = await getPublicAttachment(slug);
    const canonical = `/attachment/${encodeURIComponent(attachment.slug || attachment.id)}`;
    const image = attachment.mimeType.startsWith('image/')
      ? safeMediaUrl(absolute(attachment.url))
      : undefined;
    return {
      title: titleOf(attachment),
      description: attachment.caption?.trim().slice(0, 200) || undefined,
      alternates: { canonical },
      openGraph: {
        title: titleOf(attachment),
        url: canonical,
        type: 'website',
        ...(image ? { images: [image] } : {}),
      },
    };
  } catch (error) {
    // Unknown/trashed attachment: the page render 404s; emit no metadata.
    if (isNotFoundError(error)) return {};
    throw error;
  }
}

/**
 * Public attachment page (/attachment/<slug-or-id>): the media itself,
 * its caption, and a link back to the parent post/page when one
 * references it. EXIF is admin-only and never reaches this page.
 */
export default async function AttachmentPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  let attachment;
  try {
    attachment = await getPublicAttachment(slug);
  } catch (error) {
    if (isNotFoundError(error)) notFound();
    throw error;
  }
  const url = safeMediaUrl(absolute(attachment.url));
  const title = titleOf(attachment);
  return (
    <main data-template="attachment">
      <h1>{title}</h1>
      {attachment.parent ? (
        <p>
          From <Link href={attachment.parent.url}>{attachment.parent.title}</Link>
        </p>
      ) : null}
      {url && attachment.mimeType.startsWith('image/') ? (
        <figure>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={url}
            srcSet={attachment.srcset || undefined}
            alt={attachment.alt ?? ''}
            width={attachment.width ?? undefined}
            height={attachment.height ?? undefined}
          />
          {attachment.caption ? <figcaption>{attachment.caption}</figcaption> : null}
        </figure>
      ) : url && attachment.mimeType.startsWith('video/') ? (
        <figure>
          <video controls src={url} />
          {attachment.caption ? <figcaption>{attachment.caption}</figcaption> : null}
        </figure>
      ) : url && attachment.mimeType.startsWith('audio/') ? (
        <figure>
          <audio controls src={url} />
          {attachment.caption ? <figcaption>{attachment.caption}</figcaption> : null}
        </figure>
      ) : (
        <>
          {attachment.caption ? <p>{attachment.caption}</p> : null}
          {url ? (
            <p>
              <a href={url}>Download {attachment.filename}</a>
            </p>
          ) : null}
        </>
      )}
      {url && attachment.mimeType.startsWith('image/') ? (
        <p>
          <a href={url}>Full size</a>
          {attachment.width && attachment.height
            ? ` (${attachment.width} × ${attachment.height})`
            : null}
        </p>
      ) : null}
    </main>
  );
}
