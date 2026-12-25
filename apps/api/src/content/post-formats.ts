/**
 * Post formats (WordPress parity, our own storage): a post carries one
 * format slug; 'standard' is the default and renders no format class.
 * Pure helpers so DTO validation, the query builder, settings and the
 * theme class all agree on the same list.
 */
export const POST_FORMATS = [
  'standard',
  'aside',
  'gallery',
  'link',
  'image',
  'quote',
  'status',
  'video',
  'audio',
  'chat',
] as const;

export type PostFormat = (typeof POST_FORMATS)[number];

export const POST_FORMAT_LABELS: Record<PostFormat, string> = {
  standard: 'Standard',
  aside: 'Aside',
  gallery: 'Gallery',
  link: 'Link',
  image: 'Image',
  quote: 'Quote',
  status: 'Status',
  video: 'Video',
  audio: 'Audio',
  chat: 'Chat',
};

export function isPostFormat(value: unknown): value is PostFormat {
  return typeof value === 'string' && (POST_FORMATS as readonly string[]).includes(value);
}

/** Unknown/empty input falls back to the supplied default, then standard. */
export function normalizePostFormat(value: unknown, fallback: unknown = 'standard'): PostFormat {
  if (isPostFormat(value)) return value;
  return isPostFormat(fallback) ? fallback : 'standard';
}

/** Theme/API render class: format-<slug> for every non-standard format. */
export function postFormatClass(value: unknown): string {
  const format = normalizePostFormat(value);
  return format === 'standard' ? 'format-standard' : `format-${format}`;
}
