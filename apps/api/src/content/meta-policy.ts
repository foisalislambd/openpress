import { BadRequestException } from '@nestjs/common';

/**
 * Meta keys that core/plugins trust. Low-privilege authors must not set them
 * on their own posts (featured image, SEO overrides, internal flags).
 * Editors/admins (edit_others_posts) may.
 */

const RESERVED_EXACT = new Set([
  'featured_image',
  'featured_media',
  'thumbnail_id',
  'seo_title',
  'seo_description',
  'canonical_url',
  'redirect_url',
  'template',
  'page_template',
  'menu_order',
  'sticky',
  'password',
  'author_id',
  'site_id',
]);

const RESERVED_PREFIX = /^(openpress_|wp_|_)/;

export function isReservedMetaKey(key: string): boolean {
  return RESERVED_EXACT.has(key) || RESERVED_PREFIX.test(key);
}

export function canWriteMetaKey(key: string, privileged: boolean): boolean {
  return privileged || !isReservedMetaKey(key);
}

export const MAX_META_VALUE_BYTES = 10_000;

export function metaValueTooLarge(value: unknown): boolean {
  return JSON.stringify(value ?? null).length > MAX_META_VALUE_BYTES;
}

export function assertFieldValue(
  key: string,
  fieldType: string,
  settings: Record<string, unknown> | null | undefined,
  value: unknown,
) {
  if (value === null || value === undefined || value === '') return;
  const fail = () => {
    throw new BadRequestException(`Field ${key} must be a valid ${fieldType}`);
  };
  switch (fieldType) {
    case 'number':
      if (typeof value !== 'number' && Number.isNaN(Number(value))) fail();
      break;
    case 'boolean':
      if (typeof value !== 'boolean') fail();
      break;
    case 'url':
    case 'image': {
      if (typeof value !== 'string') fail();
      const text = String(value);
      if (text.includes('\\') || (!text.startsWith('/') && !/^https?:\/\//i.test(text))) fail();
      break;
    }
    case 'select': {
      const options = Array.isArray(settings?.options) ? settings.options.map(String) : [];
      if (options.length && !options.includes(String(value))) fail();
      break;
    }
    default:
      if (typeof value !== 'string' && typeof value !== 'number') fail();
  }
}
