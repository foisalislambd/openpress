/**
 * Typed content query. Callers pass a structure; this file is the only place
 * that turns it into SQL. Filters may change the structure, never the SQL text.
 */

import { compileMetaQuery, compileTaxQuery, MetaClause, MetaGroup, TaxGroup } from '../query/meta-tax-query';
import { ContentQueryError } from '../query/query-error';
import { normalizeSortDirection, pickOrderby } from '../core/list-sort';
import { libraryScopeSql } from './content-access';

export { ContentQueryError };
export type { MetaClause, MetaGroup, TaxGroup };

export interface ContentQueryInput {
  type?: string | string[];
  postType?: string;
  /** When listing builtin posts, hide custom post types unless one was requested. */
  constrainBuiltinPosts?: boolean;
  locale?: string;
  status?: string | string[];
  visibility?: string | string[];
  authorId?: string;
  /** Post format filter (standard/aside/gallery/...). */
  format?: string;
  /** Page hierarchy filter: parent page id, or '0'/'none' for top level. */
  parentId?: string;
  search?: string;
  category?: string | string[];
  tag?: string | string[];
  meta?: MetaClause[] | MetaGroup;
  tax?: TaxGroup;
  siteId?: string;
  after?: string;
  before?: string;
  /** YYYYMM, matched against publish, schedule, or create time. */
  month?: string;
  /** Date-archive filter (UTC): year, optional month 1-12, optional day. */
  year?: string | number;
  archiveMonth?: string | number;
  day?: string | number;
  /** WordPress `m` archive param: YYYYMM or YYYYMMDD. */
  m?: string;
  dateColumn?: 'publishedAt' | 'createdAt' | 'updatedAt';
  /** Whitelisted sort key; unknown values fall back to the default sort. */
  orderBy?: string;
  /** Alias of orderBy (WordPress spelling). */
  orderby?: string;
  /** `asc` / `desc` in any case; unknown values fall back to DESC. */
  order?: string;
  sticky?: 'only' | 'exclude';
  publicOnly?: boolean;
  /** Library viewer: restricts non-public rows to own/editor-visible content. */
  viewer?: { userId: string; editOthers: boolean; editPages: boolean };
  page?: number | string;
  perPage?: number | string;
}

export interface BuiltContentQuery {
  where: string;
  order: string;
  params: unknown[];
  page: number;
  perPage: number;
}

const TYPES = new Set(['POST', 'PAGE']);
const STATUSES = new Set(['DRAFT', 'PENDING', 'PUBLISHED', 'SCHEDULED', 'TRASHED']);
const VISIBILITY = new Set(['PUBLIC', 'PRIVATE', 'PASSWORD']);
const SLUG = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,80}$/iu;
const POST_TYPE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const LOCALE = /^[a-zA-Z0-9_-]{2,16}$/;

export function buildContentQuery(input: ContentQueryInput): BuiltContentQuery {
  const params: unknown[] = [];
  const clauses: string[] = [];
  const add = (sql: string, ...values: unknown[]) => {
    let text = sql;
    for (const value of values) {
      params.push(value);
      text = text.replace('$?', () => `$${params.length}`);
    }
    clauses.push(text);
  };

  const types = asList(input.type);
  if (types.some((type) => !TYPES.has(type))) throw new ContentQueryError('Invalid content type');
  if (types.length === 1) add('c.type = $?::"ContentType"', types[0]);
  else if (types.length > 1) add('c.type = ANY($?::"ContentType"[])', types);

  if (input.postType) {
    if (!POST_TYPE.test(input.postType)) throw new ContentQueryError('Invalid post type');
    add('c."postType" = $?', input.postType);
  } else if (input.constrainBuiltinPosts) {
    clauses.push(`c."postType" = 'post'`);
  }

  if (input.locale) {
    if (!LOCALE.test(input.locale)) throw new ContentQueryError('Invalid locale');
    add('c.locale = $?', input.locale);
  }

  if (input.publicOnly) {
    clauses.push(`c.status = 'PUBLISHED'`);
    clauses.push(`c.visibility IN ('PUBLIC', 'PASSWORD')`);
    // Non-public custom post types never leak publicly (post/page are builtin public).
    clauses.push(
      `(c."postType" IN ('post', 'page') OR EXISTS (SELECT 1 FROM post_types pt WHERE pt.slug = c."postType" AND pt.public = true))`,
    );
  } else {
    const statuses = asList(input.status);
    if (statuses.some((status) => !STATUSES.has(status))) throw new ContentQueryError('Invalid status');
    if (statuses.length === 1) add('c.status = $?::"ContentStatus"', statuses[0]);
    else if (statuses.length > 1) add('c.status = ANY($?::"ContentStatus"[])', statuses);
    else clauses.push(`c.status <> 'TRASHED'`);
    const visibility = asList(input.visibility);
    if (visibility.some((item) => !VISIBILITY.has(item))) throw new ContentQueryError('Invalid visibility');
    if (visibility.length) add('c.visibility = ANY($?::text[])', visibility);
  }

  if (!input.publicOnly && input.viewer) {
    clauses.push(
      libraryScopeSql(input.viewer, (value) => {
        params.push(value);
        return `$${params.length}`;
      }),
    );
  }

  if (input.siteId) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.siteId)) throw new ContentQueryError('Invalid site');
    add('c."siteId" = $?', input.siteId);
  }

  if (input.authorId) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.authorId)) throw new ContentQueryError('Invalid author');
    add('c."authorId" = $?', input.authorId);
  }

  if (input.format) {
    if (
      !['standard', 'aside', 'gallery', 'link', 'image', 'quote', 'status', 'video', 'audio', 'chat'].includes(
        input.format,
      )
    ) {
      throw new ContentQueryError('Invalid post format');
    }
    add('c.format = $?', input.format);
  }

  if (input.parentId) {
    if (input.parentId === '0' || input.parentId === 'none') {
      clauses.push('c."parentId" IS NULL');
    } else {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.parentId)) throw new ContentQueryError('Invalid parent');
      add('c."parentId" = $?', input.parentId);
    }
  }

  let searchParam: number | null = null;
  if (input.search?.trim()) {
    if (input.search.length > 200) throw new ContentQueryError('Search is too long');
    const like = `%${input.search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    const text = input.search.replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
    // Body text (searchText/searchVector, maintained by the 013 trigger)
    // only matches where the viewer may read the body: public rows, or
    // library rows the viewer owns / may edit. A password or private
    // body must never become a search oracle.
    const pushParam = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const likeParam = pushParam(like);
    let bodyGuard = `c.visibility = 'PUBLIC'`;
    if (!input.publicOnly && input.viewer) {
      const viewer = input.viewer;
      if (viewer.editOthers && viewer.editPages) {
        bodyGuard = 'TRUE';
      } else {
        const parts = [`c.visibility = 'PUBLIC'`, `c."authorId" = ${pushParam(viewer.userId)}`];
        if (viewer.editOthers) parts.push(`c.type <> 'PAGE'`);
        if (viewer.editPages) parts.push(`c.type = 'PAGE'`);
        bodyGuard = `(${parts.join(' OR ')})`;
      }
    }
    if (text) {
      const textParam = pushParam(text);
      clauses.push(
        `(c.title ILIKE ${likeParam} ESCAPE '\\' OR c.excerpt ILIKE ${likeParam} ESCAPE '\\'
          OR (${bodyGuard} AND (coalesce(c."searchVector", ''::tsvector)
                @@ plainto_tsquery('english', ${textParam})
              OR c."searchText" ILIKE ${likeParam} ESCAPE '\\')))`,
      );
      searchParam = params.length;
    } else {
      clauses.push(
        `(c.title ILIKE ${likeParam} ESCAPE '\\' OR c.excerpt ILIKE ${likeParam} ESCAPE '\\'
          OR (${bodyGuard} AND c."searchText" ILIKE ${likeParam} ESCAPE '\\'))`,
      );
    }
  }

  for (const slug of asList(input.category)) {
    if (!SLUG.test(slug)) throw new ContentQueryError('Invalid category');
    add(
      `EXISTS (
         SELECT 1 FROM "_ContentCategories" cc
         JOIN categories cat ON cat.id = cc."A"
         WHERE cc."B" = c.id AND cat.slug = $? AND cat."siteId" = c."siteId"
       )`,
      slug,
    );
  }
  for (const slug of asList(input.tag)) {
    if (!SLUG.test(slug)) throw new ContentQueryError('Invalid tag');
    add(
      `EXISTS (
         SELECT 1 FROM "_ContentTags" ct
         JOIN tags tag ON tag.id = ct."B"
         WHERE ct."A" = c.id AND tag.slug = $? AND tag."siteId" = c."siteId"
       )`,
      slug,
    );
  }

  const column = input.dateColumn ?? 'publishedAt';
  if (!['publishedAt', 'createdAt', 'updatedAt'].includes(column)) {
    throw new ContentQueryError('Invalid date column');
  }
  if (input.after) add(`c."${column}" >= $?::timestamptz`, iso(input.after));
  if (input.before) add(`c."${column}" < $?::timestamptz`, iso(input.before));
  if (input.month) {
    if (!/^\d{6}$/.test(input.month)) throw new ContentQueryError('Invalid month');
    add(
      `to_char(date_trunc('month', coalesce(c."publishedAt", c."scheduledAt", c."createdAt")), 'YYYYMM') = $?`,
      input.month,
    );
  }
  const archive = parseDateArchive({
    year: input.year,
    month: input.archiveMonth,
    day: input.day,
    m: input.m,
  });
  if (archive) {
    // Public archives filter on publish time; the library falls back to
    // schedule/create time so drafts still land in their month.
    const expr = input.publicOnly
      ? `c."${column}"`
      : `coalesce(c."publishedAt", c."scheduledAt", c."createdAt")`;
    add(`${expr} >= $?::timestamptz`, archive.after);
    add(`${expr} < $?::timestamptz`, archive.before);
  }

  if (input.sticky === 'only') clauses.push('c.sticky = true');
  if (input.sticky === 'exclude') clauses.push('c.sticky = false');

  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const metaSql = compileMetaQuery(input.meta, push);
  if (metaSql) clauses.push(metaSql);
  const taxSql = compileTaxQuery(input.tax, push, input.siteId);
  if (taxSql) clauses.push(taxSql);

  const page = clamp(input.page, 1, 1, 1000);
  const perPage = clamp(input.perPage, 10, 1, 100);
  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    order: orderClause(input, searchParam),
    params,
    page,
    perPage,
  };
}

/**
 * Whitelisted sort keys -> fixed SQL expressions. Raw `orderby` input is
 * only a lookup key here, never SQL text. `author` needs the `users u`
 * join the list query already performs. Unknown keys fall back to the
 * default sort (sticky-first publish date publicly, publish date in the
 * library, relevance for search).
 */
export const CONTENT_SORT_COLUMNS: Record<string, string> = {
  title: 'c.title',
  date: 'c."publishedAt"',
  published: 'c."publishedAt"',
  updated: 'c."updatedAt"',
  modified: 'c."updatedAt"',
  created: 'c."createdAt"',
  author: 'lower(u.name)',
  status: 'c.status::text',
  menuorder: 'c."menuOrder"',
  menu_order: 'c."menuOrder"',
};

function orderClause(input: ContentQueryInput, searchParam: number | null) {
  const requested = pickOrderby(input.orderby, input.orderBy)?.trim().toLowerCase();
  const explicit =
    requested !== undefined &&
    Object.prototype.hasOwnProperty.call(CONTENT_SORT_COLUMNS, requested);
  const dir = normalizeSortDirection(input.order) ?? (requested === 'menuorder' || requested === 'menu_order' ? 'ASC' : 'DESC');
  if (searchParam && (!explicit || requested === 'relevance')) {
    // Ranked search by default. Non-public bodies contribute nothing to
    // the rank either (same oracle guard as the match clause).
    return `ORDER BY ts_rank(
        CASE WHEN c.visibility = 'PUBLIC' THEN coalesce(c."searchVector", ''::tsvector)
             ELSE to_tsvector('english', coalesce(c.title, '') || ' ' || coalesce(c.excerpt, '')) END,
        plainto_tsquery('english', $${searchParam})) DESC,
      c."publishedAt" DESC NULLS LAST, c.id ASC`;
  }
  if (explicit) {
    const column = CONTENT_SORT_COLUMNS[requested as string];
    const nulls =
      requested === 'date' || requested === 'published'
        ? input.publicOnly
          ? ' NULLS LAST'
          : ' NULLS FIRST'
        : '';
    return `ORDER BY ${column} ${dir}${nulls}, c.id ASC`;
  }
  if (!input.publicOnly) {
    return `ORDER BY c."publishedAt" ${dir} NULLS FIRST, c."createdAt" ${dir}`;
  }
  return `ORDER BY c.sticky DESC, c."publishedAt" ${dir} NULLS LAST, c."createdAt" ${dir}`;
}

/**
 * Parse a date-archive filter into a half-open UTC range
 * [after, before). Accepts year (+ month 1-12 + day) or the WordPress
 * `m` param (YYYYMM / YYYYMMDD). Returns null when no archive param is
 * present; throws ContentQueryError on out-of-range or impossible dates.
 */
export function parseDateArchive(input: {
  year?: string | number;
  month?: string | number;
  day?: string | number;
  m?: string;
}): { after: string; before: string } | null {
  let { year, month, day } = input;
  if (input.m !== undefined && input.m !== '') {
    if (!/^\d{6}(\d{2})?$/.test(input.m)) throw new ContentQueryError('Invalid date archive');
    year = input.m.slice(0, 4);
    month = input.m.slice(4, 6);
    if (input.m.length === 8) day = input.m.slice(6, 8);
  }
  const has = (value: string | number | undefined) => value !== undefined && value !== '';
  if (!has(year) && !has(month) && !has(day)) return null;
  if (!has(year)) throw new ContentQueryError('Date archive month/day requires a year');
  if (has(day) && !has(month)) throw new ContentQueryError('Date archive day requires a month');
  const y = archivePart(year, 'year');
  const mo = has(month) ? archivePart(month, 'month') : undefined;
  const d = has(day) ? archivePart(day, 'day') : undefined;
  if (y < 1900 || y > 2100) throw new ContentQueryError('Invalid archive year');
  if (mo !== undefined && (mo < 1 || mo > 12)) throw new ContentQueryError('Invalid archive month');
  if (d !== undefined) {
    const daysInMonth = new Date(Date.UTC(y, mo as number, 0)).getUTCDate();
    if (d < 1 || d > daysInMonth) throw new ContentQueryError('Invalid archive day');
  }
  const start = Date.UTC(y, (mo ?? 1) - 1, d ?? 1);
  const end =
    d !== undefined
      ? Date.UTC(y, (mo as number) - 1, d + 1)
      : mo !== undefined
        ? Date.UTC(y, mo, 1)
        : Date.UTC(y + 1, 0, 1);
  return { after: new Date(start).toISOString(), before: new Date(end).toISOString() };
}

function archivePart(value: string | number | undefined, label: string): number {
  const text = String(value).trim();
  if (!/^\d{1,4}$/.test(text)) throw new ContentQueryError(`Invalid archive ${label}`);
  return Number(text);
}

function asList(value: string | string[] | undefined) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => item.trim()).filter(Boolean);
}

function iso(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ContentQueryError('Invalid date');
  return date.toISOString();
}

function clamp(value: number | string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}
