/**
 * Core GraphQL mutation input validation and authorization helpers.
 * Kept pure so the rules are unit-testable without a database; the
 * controller additionally runs every write through ContentService /
 * CommentsService, which re-check capabilities and ownership.
 */

export interface GraphqlUser {
  sub: string;
  email?: string;
  role?: string;
}

const STATUSES = ['DRAFT', 'PENDING', 'PUBLISHED'] as const;
const TYPES = ['POST', 'PAGE'] as const;
const POST_TYPE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

function text(value: unknown, field: string, max: number, required = false): string | undefined {
  if (value == null) {
    if (required) throw new Error(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`${field} is required`);
  if (trimmed.length > max) throw new Error(`${field} is too long`);
  return trimmed || undefined;
}

/** Paragraph blocks from plain text (blank-line separated). */
export function blocksFromBody(body: string | undefined): unknown[] | undefined {
  if (!body) return undefined;
  return body
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .slice(0, 200)
    .map((paragraph) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: paragraph.slice(0, 5000) }],
    }));
}

function parseBlocks(args: Record<string, unknown>): unknown[] | undefined {
  if (typeof args.blocksJson === 'string' && args.blocksJson.trim()) {
    if (args.blocksJson.length > 200_000) throw new Error('blocksJson is too large');
    let parsed: unknown;
    try {
      parsed = JSON.parse(args.blocksJson);
    } catch {
      throw new Error('blocksJson must be a JSON array of blocks');
    }
    if (!Array.isArray(parsed) || parsed.length > 2000) {
      throw new Error('blocksJson must be a JSON array of blocks');
    }
    return parsed;
  }
  return blocksFromBody(text(args.body, 'body', 100_000));
}

export interface CreateContentInput {
  title: string;
  type: 'POST' | 'PAGE';
  postType?: string;
  status: (typeof STATUSES)[number];
  excerpt?: string;
  slug?: string;
  blocks?: unknown[];
}

export function validateCreateContentInput(args: Record<string, unknown>): CreateContentInput {
  const type = args.type == null ? 'POST' : String(args.type).toUpperCase();
  if (!TYPES.includes(type as (typeof TYPES)[number])) throw new Error('type must be POST or PAGE');
  const status = args.status == null ? 'DRAFT' : String(args.status).toUpperCase();
  if (!STATUSES.includes(status as (typeof STATUSES)[number])) {
    throw new Error('status must be DRAFT, PENDING, or PUBLISHED');
  }
  const postType = text(args.postType, 'postType', 40);
  if (postType && !POST_TYPE_RE.test(postType)) throw new Error('postType is invalid');
  return {
    title: text(args.title, 'title', 300, true) as string,
    type: type as CreateContentInput['type'],
    postType,
    status: status as CreateContentInput['status'],
    excerpt: text(args.excerpt, 'excerpt', 5000),
    slug: text(args.slug, 'slug', 200),
    blocks: parseBlocks(args),
  };
}

export interface UpdateContentInput {
  id: string;
  title?: string;
  status?: (typeof STATUSES)[number] | 'TRASHED';
  excerpt?: string;
  slug?: string;
  blocks?: unknown[];
}

export function validateUpdateContentInput(args: Record<string, unknown>): UpdateContentInput {
  const id = text(args.id, 'id', 80, true) as string;
  if (!ID_RE.test(id)) throw new Error('id is invalid');
  const status =
    args.status == null ? undefined : String(args.status).toUpperCase();
  if (status && ![...STATUSES, 'TRASHED'].includes(status as never)) {
    throw new Error('status must be DRAFT, PENDING, PUBLISHED, or TRASHED');
  }
  const input: UpdateContentInput = {
    id,
    title: text(args.title, 'title', 300),
    status: status as UpdateContentInput['status'],
    excerpt: text(args.excerpt, 'excerpt', 5000),
    slug: text(args.slug, 'slug', 200),
    blocks: parseBlocks(args),
  };
  if (
    input.title === undefined &&
    input.status === undefined &&
    input.excerpt === undefined &&
    input.slug === undefined &&
    input.blocks === undefined
  ) {
    throw new Error('Nothing to update');
  }
  return input;
}

export interface CreateCommentInput {
  contentId: string;
  body: string;
  parentId?: string;
}

export function validateCreateCommentInput(args: Record<string, unknown>): CreateCommentInput {
  const contentId = text(args.contentId, 'contentId', 80, true) as string;
  if (!ID_RE.test(contentId)) throw new Error('contentId is invalid');
  const parentId = text(args.parentId, 'parentId', 80);
  if (parentId && !ID_RE.test(parentId)) throw new Error('parentId is invalid');
  return {
    contentId,
    body: text(args.body, 'body', 10_000, true) as string,
    parentId,
  };
}

/**
 * Capability gate for core mutations. Content writes need an editing
 * capability (ContentService then enforces per-item ownership, page
 * rules, and publish rights); commenting needs a signed-in reader.
 * Returns an error message, or null when allowed.
 */
export function graphqlMutationError(
  user: GraphqlUser | null,
  capabilities: readonly string[],
  mutation: 'createContent' | 'updateContent' | 'deleteContent' | 'createComment',
  input?: { type?: string; status?: string },
): string | null {
  if (!user) return 'Sign in required';
  const caps = new Set(capabilities);
  if (mutation === 'createComment') {
    return caps.has('read') || caps.has('moderate_comments')
      ? null
      : 'Missing capability: read';
  }
  const isPage = input?.type === 'PAGE';
  if (mutation === 'createContent') {
    if (isPage && !caps.has('edit_pages')) return 'Missing capability: edit_pages';
    if (!isPage && !caps.has('edit_posts') && !caps.has('edit_pages')) {
      return 'Missing capability: edit_posts';
    }
  } else if (!caps.has('edit_posts') && !caps.has('edit_pages')) {
    return 'Missing capability: edit_posts';
  }
  if (input?.status === 'PUBLISHED' && !caps.has('publish_posts') && !caps.has('publish_pages')) {
    return 'Missing capability: publish_posts';
  }
  return null;
}

/** GraphQL field name for a custom post type slug, or null if unusable. */
export function cptFieldName(slug: string): string | null {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(slug)) return null;
  if (slug === 'post' || slug === 'page') return null;
  const camel = slug.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase());
  const plural = camel.endsWith('s') ? camel : `${camel}s`;
  const reserved = new Set([
    'posts', 'post', 'media', 'categories', 'tags', 'comments',
    'createContent', 'updateContent', 'deleteContent', 'createComment',
  ]);
  return reserved.has(plural) ? null : plural;
}
