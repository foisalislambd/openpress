import { blocksToLines } from '../cms/publishing';
import { blocksFromEncoded, isReservedMetaKey, safeImportUrl } from './wxr';

export interface EmDashEntry {
  title: string;
  slug?: string;
  type: 'POST' | 'PAGE';
  status: 'DRAFT' | 'PUBLISHED' | 'PENDING' | 'SCHEDULED' | 'TRASHED';
  visibility: 'PUBLIC' | 'PRIVATE' | 'PASSWORD';
  excerpt: string;
  blocks: unknown[];
  categories: string[];
  tags: string[];
  fields: Record<string, string>;
  publishedAt?: string;
  /** Only set when the dump carries a password for a PASSWORD entry. */
  password?: string;
}

export interface FieldMapping {
  title?: string;
  slug?: string;
  body?: string;
  excerpt?: string;
  status?: string;
  type?: string;
  categories?: string;
  tags?: string;
}

export const EMDASH_LIMITS = {
  entries: 5000,
  titleChars: 500,
  excerptChars: 10_000,
  slugChars: 200,
  bodyChars: 2_000_000,
  termsPerEntry: 50,
  termChars: 100,
  fieldsPerEntry: 100,
  fieldValueChars: 5000,
  blocksPerEntry: 2000,
} as const;

const STATUS_MAP: Record<string, EmDashEntry['status']> = {
  publish: 'PUBLISHED',
  published: 'PUBLISHED',
  public: 'PUBLISHED',
  draft: 'DRAFT',
  pending: 'PENDING',
  pending_review: 'PENDING',
  future: 'SCHEDULED',
  scheduled: 'SCHEDULED',
  trash: 'TRASHED',
  trashed: 'TRASHED',
  private: 'PUBLISHED',
};

/**
 * Reads an EmDash-style JSON dump, an OpenPress `{ posts: [] }` file, or a
 * generic `{ records, mapping }` file. Unknown status strings stay drafts.
 * Counts and field lengths are capped; meta keys and blocks are sanitized
 * exactly like the WXR import path.
 */
export function parseEmDash(input: unknown, mapping?: FieldMapping): EmDashEntry[] {
  const root = asRecord(input);
  if (!root) return [];
  const map = { ...asMapping(root.mapping), ...mapping };
  const records = firstArray(root, ['entries', 'posts', 'items', 'records', 'documents']);
  return records
    .slice(0, EMDASH_LIMITS.entries)
    .map((record) => entryFrom(record, map))
    .filter((entry): entry is EmDashEntry => Boolean(entry?.title));
}

/** HTML body to blocks, sharing the WXR converter (links/emphasis kept). */
export function htmlToBlocks(html: string): unknown[] {
  return blocksFromEncoded((html ?? '').slice(0, EMDASH_LIMITS.bodyChars));
}

export function blocksPreview(blocks: unknown) {
  return blocksToLines(blocks).join('\n');
}

/** Block types the stored document model knows how to render. */
const KNOWN_BLOCK_TYPES = new Set([
  'paragraph', 'heading', 'list', 'bulletListItem', 'numberedListItem',
  'checkListItem', 'toggleListItem', 'quote', 'pullquote', 'verse',
  'preformatted', 'codeBlock', 'image', 'gallery', 'cover', 'video', 'audio',
  'file', 'columns', 'column', 'group', 'buttons', 'button', 'separator',
  'spacer', 'table', 'details', 'html', 'embed', 'reusable', 'pluginBlock',
]);

/**
 * Validates imported block JSON instead of storing it verbatim: unknown types
 * are dropped, props are reduced to bounded primitives, inline link hrefs are
 * scheme-checked, and total nodes/depth are capped.
 */
export function validateImportedBlocks(input: unknown): unknown[] {
  if (!Array.isArray(input)) return [];
  let nodes = 0;
  const readInline = (value: unknown, depth: number): unknown[] => {
    if (!Array.isArray(value) || depth > 8) return [];
    const out: unknown[] = [];
    for (const node of value.slice(0, 500)) {
      if (!node || typeof node !== 'object') continue;
      const record = node as Record<string, unknown>;
      const styles: Record<string, boolean> = {};
      if (record.styles && typeof record.styles === 'object') {
        for (const [key, raw] of Object.entries(record.styles as Record<string, unknown>)) {
          if (typeof raw === 'boolean' && /^[a-z]{1,20}$/.test(key)) styles[key] = raw;
        }
      }
      if (record.type === 'link') {
        const href = safeImportUrl(typeof record.href === 'string' ? record.href : '');
        const inner = readInline(record.content, depth + 1);
        if (href && inner.length) out.push({ type: 'link', href, content: inner });
        else out.push(...inner);
      } else {
        const text = typeof record.text === 'string' ? record.text.slice(0, 20_000) : '';
        if (text) out.push({ type: 'text', text, styles });
      }
    }
    return out;
  };
  const readBlock = (value: unknown, depth: number): Record<string, unknown> | null => {
    nodes += 1;
    if (nodes > EMDASH_LIMITS.blocksPerEntry || depth > 12) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : '';
    if (!KNOWN_BLOCK_TYPES.has(type)) return null;
    const props: Record<string, string | number | boolean> = {};
    if (record.props && typeof record.props === 'object' && !Array.isArray(record.props)) {
      for (const [key, raw] of Object.entries(record.props as Record<string, unknown>).slice(0, 32)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
        if (typeof raw === 'string') {
          // URL-bearing props get the same scheme check as inline links.
          props[key] = /^(url|href|src)$/.test(key)
            ? safeImportUrl(raw)
            : raw.slice(0, 5000);
        } else if (typeof raw === 'boolean') props[key] = raw;
        else if (typeof raw === 'number' && Number.isFinite(raw)) props[key] = raw;
      }
    }
    // An imported raw-HTML block is re-parsed into ordinary blocks rather
    // than stored as markup.
    if (type === 'html' && typeof props.html === 'string') {
      const converted = blocksFromEncoded(props.html.slice(0, EMDASH_LIMITS.bodyChars));
      return converted.length
        ? { id: typeof record.id === 'string' ? record.id.slice(0, 80) : undefined, type: 'group', props: {}, content: [], children: converted }
        : null;
    }
    const children = Array.isArray(record.children)
      ? record.children
          .map((child) => readBlock(child, depth + 1))
          .filter((child): child is Record<string, unknown> => child !== null)
      : [];
    return {
      id: typeof record.id === 'string' ? record.id.slice(0, 80) : undefined,
      type,
      props,
      content: readInline(record.content, 0),
      children,
    };
  };
  return input
    .map((block) => readBlock(block, 0))
    .filter((block): block is Record<string, unknown> => block !== null);
}

function entryFrom(value: unknown, mapping: FieldMapping): EmDashEntry | null {
  const record = asRecord(value);
  if (!record) return null;
  const title = pick(record, mapping.title, ['title', 'name', 'headline']).slice(0, EMDASH_LIMITS.titleChars);
  if (!title) return null;
  const body = pick(record, mapping.body, ['html', 'body', 'content', 'markdown', 'text']);
  const statusRaw = pick(record, mapping.status, ['status', 'state']).toLowerCase();
  const typeRaw = pick(record, mapping.type, ['type', 'kind']).toLowerCase();
  const visibilityRaw = String(record.visibility ?? record.access ?? '').toLowerCase();
  const postPassword = typeof record.password === 'string' ? record.password : '';
  const status = STATUS_MAP[statusRaw] ?? 'DRAFT';
  // Private wins over password; a password visibility with no password in the
  // dump degrades to private instead of publishing unprotected.
  const visibility: EmDashEntry['visibility'] =
    statusRaw === 'private' || visibilityRaw === 'private'
      ? 'PRIVATE'
      : visibilityRaw === 'password'
        ? postPassword
          ? 'PASSWORD'
          : 'PRIVATE'
        : 'PUBLIC';
  const fromBlocks = Array.isArray(record.blocks) ? validateImportedBlocks(record.blocks) : [];
  const blocks = fromBlocks.length ? fromBlocks : htmlToBlocks(body);
  return {
    title,
    slug: pick(record, mapping.slug, ['slug', 'path', 'name']).slice(0, EMDASH_LIMITS.slugChars) || undefined,
    type: typeRaw === 'page' ? 'PAGE' : 'POST',
    status,
    visibility,
    excerpt: pick(record, mapping.excerpt, ['excerpt', 'summary', 'description']).slice(0, EMDASH_LIMITS.excerptChars),
    blocks,
    categories: stringList(record, mapping.categories, ['categories', 'category']),
    tags: stringList(record, mapping.tags, ['tags', 'tag']),
    fields: stringFields(record.fields ?? record.meta),
    publishedAt: pick(record, undefined, ['publishedAt', 'published_at', 'date']) || undefined,
    password: visibility === 'PASSWORD' ? postPassword : undefined,
  };
}

function pick(record: Record<string, unknown>, mapped: string | undefined, keys: string[]) {
  const names = mapped ? [mapped, ...keys] : keys;
  for (const name of names) {
    const value = record[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
  }
  return '';
}

function stringList(record: Record<string, unknown>, mapped: string | undefined, keys: string[]) {
  const names = mapped ? [mapped, ...keys] : keys;
  for (const name of names) {
    const value = record[name];
    if (Array.isArray(value)) {
      return value
        .map((item) => {
          if (typeof item === 'string') return item.trim();
          if (item && typeof item === 'object' && 'name' in item) return String((item as { name: unknown }).name);
          return '';
        })
        .filter(Boolean)
        .map((item) => item.slice(0, EMDASH_LIMITS.termChars))
        .slice(0, EMDASH_LIMITS.termsPerEntry);
    }
    if (typeof value === 'string' && value.trim()) {
      return value
        .split(',')
        .map((item) => item.trim().slice(0, EMDASH_LIMITS.termChars))
        .filter(Boolean)
        .slice(0, EMDASH_LIMITS.termsPerEntry);
    }
  }
  return [];
}

function stringFields(value: unknown) {
  const record = asRecord(value);
  if (!record) return {};
  const fields: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (Object.keys(fields).length >= EMDASH_LIMITS.fieldsPerEntry) break;
    const cleanKey = key.trim().slice(0, 80);
    if (isReservedMetaKey(cleanKey)) continue;
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      fields[cleanKey] = String(item).slice(0, EMDASH_LIMITS.fieldValueChars);
    }
  }
  return fields;
}

function firstArray(root: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  return [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asMapping(value: unknown): FieldMapping {
  const record = asRecord(value);
  if (!record) return {};
  const mapping: FieldMapping = {};
  for (const key of ['title', 'slug', 'body', 'excerpt', 'status', 'type', 'categories', 'tags'] as const) {
    if (typeof record[key] === 'string') mapping[key] = (record[key] as string).slice(0, 100);
  }
  return mapping;
}
