import { Injectable, Logger } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { currentSiteId } from '../sites/site-context';
import { nestMenuItems, type FlatMenuItem } from '../menus/menu-tree';
import { filterMenuItems } from '../menus/menu-hooks';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import {
  safeUrl,
  serializeBlocksWithHooks,
  type BlockNode,
} from '../blocks/block-document';
import {
  DYNAMIC_BLOCK_LABELS,
  DYNAMIC_BLOCK_NAMES,
  isDynamicBlockName,
  isPostContextBlockName,
  type DynamicBlockName,
} from './dynamic-names';
import {
  archivesHtml,
  authorNameOf,
  calendarHtml,
  categoriesHtml,
  latestCommentsHtml,
  loginOutHtml,
  monthArchiveHref,
  navigationHtml,
  pageListHtml,
  postAuthorHtml,
  postContentHtml,
  postDateHtml,
  postExcerptHtml,
  postFeaturedImageHtml,
  postListHtml,
  postTitleHtml,
  propBool,
  propCount,
  propStr,
  searchHtml,
  siteLogoHtml,
  siteTaglineHtml,
  siteTitleHtml,
  socialLinksHtml,
  styleProps,
  tagCloudHtml,
  type CommentRow,
  type DynamicContext,
  type DynamicProps,
  type PostRow,
  type TermRow,
} from './dynamic-render';

export type { DynamicContext } from './dynamic-render';

const MAX_DEPTH = 12;
const MAX_DYNAMIC = 100;
const SETTING_KEYS = ['siteTitle', 'siteDescription', 'siteLogo', 'siteIcon'];

interface BlockRecord {
  id?: string;
  type?: string;
  props?: DynamicProps;
  content?: unknown;
  children?: unknown[];
  [key: string]: unknown;
}

interface ExpandState {
  dynamic: number;
  cache: Map<string, Promise<string>>;
  postContentDepth: number;
  preservePostContext: boolean;
  /**
   * While expanding a postContent body: token -> server-rendered dynamic
   * html. serializeBlocks kses-sanitizes html blocks (right for authored
   * html, wrong for trusted dynamic markup like the search form), so
   * dynamic html rides through serialization as a placeholder token and
   * is substituted back afterwards.
   */
  dynamicHtmlTokens: Map<string, string> | null;
}

@Injectable()
export class DynamicBlocksService {
  private readonly logger = new Logger('DynamicBlocks');
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  types() {
    return DYNAMIC_BLOCK_NAMES.map((name) => ({ name, label: DYNAMIC_BLOCK_LABELS[name] }));
  }

  /**
   * Replace every dynamic block with an html block holding its
   * server-rendered markup. Non-dynamic blocks pass through with
   * their children expanded. Depth and total dynamic blocks are
   * capped; a failing data query degrades that block to empty
   * rather than breaking the whole page.
   */
  async expand(
    blocks: unknown[],
    context: DynamicContext = {},
    options: { preservePostContext?: boolean } = {},
  ): Promise<unknown[]> {
    const state: ExpandState = {
      dynamic: 0,
      cache: new Map<string, Promise<string>>(),
      postContentDepth: 0,
      preservePostContext: options.preservePostContext === true,
      dynamicHtmlTokens: null,
    };
    return this.expandList(Array.isArray(blocks) ? blocks : [], context, state, 0);
  }

  private async expandList(
    blocks: unknown[],
    context: DynamicContext,
    state: ExpandState,
    depth: number,
  ): Promise<unknown[]> {
    if (depth > MAX_DEPTH) return [];
    const out: unknown[] = [];
    for (const block of blocks.slice(0, 2000)) {
      if (!block || typeof block !== 'object') {
        out.push(block);
        continue;
      }
      const record = block as BlockRecord;
      if (isDynamicBlockName(record.type) && state.preservePostContext && isPostContextBlockName(record.type)) {
        // Template expansion with no single post: leave post-context
        // blocks in place for the web renderer to bind to the current
        // content instead of expanding them to empty html here.
        out.push(
          Array.isArray(record.children) && record.children.length
            ? { ...record, children: await this.expandList(record.children, context, state, depth + 1) }
            : block,
        );
        continue;
      }
      if (isDynamicBlockName(record.type)) {
        state.dynamic += 1;
        const html =
          state.dynamic > MAX_DYNAMIC
            ? ''
            : record.type === 'postContent'
              ? await this.postContent(record.props, context, state, depth)
              : await this.renderCached(record.type, record.props, context, state.cache);
        let blockHtml = html;
        if (state.dynamicHtmlTokens && html) {
          const token = `op-dynamic-html-${state.dynamicHtmlTokens.size}`;
          state.dynamicHtmlTokens.set(token, html);
          blockHtml = token;
        }
        out.push({
          ...(record.id ? { id: record.id } : {}),
          type: 'html',
          props: { ...styleProps(record.props), html: blockHtml },
          content: [],
          children: [],
        });
        continue;
      }
      if (Array.isArray(record.children) && record.children.length) {
        out.push({ ...record, children: await this.expandList(record.children, context, state, depth + 1) });
      } else {
        out.push(block);
      }
    }
    return out;
  }

  /**
   * Render the current post body for a postContent block. The body is
   * dynamic-expanded first (nested query loops etc. resolve), under a
   * recursion guard: a postContent inside the body itself renders
   * empty, so a body containing postContent cannot recurse or loop.
   */
  private async postContent(
    _props: DynamicProps | undefined,
    context: DynamicContext,
    state: ExpandState,
    depth: number,
  ): Promise<string> {
    if (state.postContentDepth > 0) return '';
    if (!Array.isArray(context.blocks) || context.blocks.length === 0) {
      return postContentHtml(context);
    }
    state.postContentDepth += 1;
    const tokens = new Map<string, string>();
    const previousTokens = state.dynamicHtmlTokens;
    state.dynamicHtmlTokens = tokens;
    try {
      const expanded = await this.expandList(context.blocks, context, state, depth + 1);
      let html = await serializeBlocksWithHooks(expanded as BlockNode[], this.hooks, {
        id: context.id,
        slug: context.slug,
      });
      for (const [token, raw] of tokens) html = html.split(token).join(raw);
      return postContentHtml(context, html);
    } finally {
      state.dynamicHtmlTokens = previousTokens;
      state.postContentDepth -= 1;
    }
  }

  private renderCached(
    name: DynamicBlockName,
    props: DynamicProps | undefined,
    context: DynamicContext,
    cache: Map<string, Promise<string>>,
  ): Promise<string> {
    const key = `${name}:${JSON.stringify(props ?? {})}:${context.id ?? ''}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = this.render(name, props, context).catch((error) => {
        this.logger.warn(`dynamic block ${name} failed: ${(error as Error).message}`);
        return '';
      });
      cache.set(key, pending);
    }
    return pending;
  }

  private async render(
    name: DynamicBlockName,
    props: DynamicProps | undefined,
    context: DynamicContext,
  ): Promise<string> {
    switch (name) {
      case 'queryLoop':
      case 'latestPosts':
        return postListHtml(name, await this.posts(props, context, name === 'queryLoop' ? 10 : 5), props);
      case 'latestComments':
        return latestCommentsHtml(await this.comments(props), props);
      case 'navigation':
        return navigationHtml(await this.navigation(props), props);
      case 'siteTitle':
        return siteTitleHtml((await this.settings()).siteTitle, props);
      case 'siteTagline':
        return siteTaglineHtml((await this.settings()).siteDescription);
      case 'siteLogo': {
        const settings = await this.settings();
        return siteLogoHtml(settings.siteLogo, settings.siteIcon, settings.siteTitle, props);
      }
      case 'postTitle':
        return postTitleHtml(await this.boundContext(name, context), props);
      case 'postDate':
        return postDateHtml(await this.boundContext(name, context), props);
      case 'postAuthor':
        return postAuthorHtml(await this.boundContext(name, context), props);
      case 'postFeaturedImage':
        return postFeaturedImageHtml(await this.boundContext(name, context), props);
      case 'postExcerpt':
        return postExcerptHtml(await this.boundContext(name, context));
      case 'postContent':
        return postContentHtml(context);
      case 'socialLinks':
        return socialLinksHtml(props);
      case 'search':
        return searchHtml(props);
      case 'calendar':
        return this.calendar(props);
      case 'archives': {
        const rows = await this.archives(props);
        const links = await this.dateLinks(
          rows.map((row) => {
            const date = row.month instanceof Date ? row.month : new Date(row.month);
            return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
          }),
        );
        return archivesHtml(rows, props, (year, month) => links.get(`${year}-${month}`) ?? monthArchiveHref(year, month));
      }
      case 'tagCloud':
        return tagCloudHtml(await this.terms('tag', props), props);
      case 'categories':
        return categoriesHtml(await this.terms('category', props), props);
      case 'loginOut':
        return loginOutHtml(props);
      case 'pageList':
        return pageListHtml(await this.pages(props), props);
    }
  }

  /**
   * block.binding_value: post-context dynamic blocks bind one value from
   * the current post (title/date/author/featured image/excerpt). There is
   * no generic block-bindings registry in core, so this filters exactly
   * those bound values; builders escape/validate after the filter.
   */
  private async boundContext(
    name: DynamicBlockName,
    context: DynamicContext,
  ): Promise<DynamicContext> {
    const binding: Record<string, { source: string; value: string }> = {
      postTitle: { source: 'post/title', value: context.title ?? '' },
      postExcerpt: { source: 'post/excerpt', value: context.excerpt ?? '' },
      postAuthor: { source: 'post/author', value: authorNameOf(context) },
      postFeaturedImage: { source: 'post/featured-image', value: context.coverImage ?? '' },
      postDate: {
        source: 'post/date',
        value:
          context.publishedAt instanceof Date
            ? context.publishedAt.toISOString()
            : String(context.publishedAt ?? ''),
      },
    };
    const bound = binding[name];
    if (!bound) return context;
    const filtered = await this.hooks.applyFilters('block.binding_value', bound.value, {
      source: bound.source,
      block: name,
      content: { id: context.id ?? null, slug: context.slug ?? null },
    });
    if (typeof filtered !== 'string' || filtered === bound.value) return context;
    const value = filtered.slice(0, 2000);
    switch (name) {
      case 'postTitle':
        return { ...context, title: value };
      case 'postExcerpt':
        return { ...context, excerpt: value };
      case 'postAuthor':
        return { ...context, author: value };
      case 'postFeaturedImage':
        // Only a URL the renderer's own safeUrl accepts may replace it.
        return safeUrl(value) ? { ...context, coverImage: value } : context;
      case 'postDate':
        return Number.isNaN(new Date(value).getTime())
          ? context
          : { ...context, publishedAt: value };
      default:
        return context;
    }
  }

  /** Published + public contents of one post type on the current site. */
  private async posts(
    props: DynamicProps | undefined,
    context: DynamicContext,
    fallbackCount: number,
  ): Promise<PostRow[]> {
    const requested = propStr(props, 'postType', 'type').toLowerCase();
    const postType = /^[a-z][a-z0-9_-]{0,60}$/.test(requested) ? requested : 'post';
    const count = propCount(props, fallbackCount);
    const order = propStr(props, 'order').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const orderBy = propStr(props, 'orderBy', 'orderby').toLowerCase() === 'title' ? 'c.title' : 'c."publishedAt"';
    const category = propStr(props, 'category', 'categorySlug').toLowerCase();
    const tag = propStr(props, 'tag', 'tagSlug').toLowerCase();
    const params: unknown[] = [currentSiteId(), postType];
    const filters: string[] = [];
    if (/^[a-z0-9][a-z0-9-]{0,100}$/.test(category)) {
      params.push(category);
      filters.push(
        `AND EXISTS (SELECT 1 FROM "_ContentCategories" cc
           JOIN categories cat ON cat.id = cc."A"
          WHERE cc."B" = c.id AND cat."siteId" = c."siteId" AND cat.slug = $${params.length})`,
      );
    }
    if (/^[a-z0-9][a-z0-9-]{0,100}$/.test(tag)) {
      params.push(tag);
      filters.push(
        `AND EXISTS (SELECT 1 FROM "_ContentTags" ct
           JOIN tags tg ON tg.id = ct."B"
          WHERE ct."A" = c.id AND tg."siteId" = c."siteId" AND tg.slug = $${params.length})`,
      );
    }
    if (context.id && propBool(props, false, 'excludeCurrent')) {
      params.push(context.id);
      filters.push(`AND c.id <> $${params.length}`);
    }
    params.push(count);
    return this.db.query<PostRow>(
      `SELECT c.id, c.title, c.slug, c.excerpt, c."coverImage", c."publishedAt",
              COALESCE(u."displayName", u.name) AS "authorName"
         FROM contents c
         JOIN users u ON u.id = c."authorId"
         JOIN post_types pt ON pt.slug = c."postType" AND pt.public = true
        WHERE c."siteId" = $1 AND c."postType" = $2
          AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
          AND (c."publishedAt" IS NULL OR c."publishedAt" <= now())
          ${filters.join('\n')}
        ORDER BY ${orderBy} ${order} NULLS LAST, c.title ASC
        LIMIT $${params.length}`,
      params,
    );
  }

  private async pages(props: DynamicProps | undefined): Promise<PostRow[]> {
    const count = propCount(props, 20);
    const sort = propStr(props, 'sortBy', 'orderBy').toLowerCase();
    const orderBy =
      sort === 'date'
        ? 'c."publishedAt" DESC NULLS LAST'
        : sort === 'title'
          ? 'c.title ASC'
          : 'c."menuOrder" ASC, c.title ASC';
    return this.db.query<PostRow>(
      `SELECT c.id, c.title, c.slug, c.excerpt, c."coverImage", c."publishedAt",
              c."parentId", c."menuOrder",
              COALESCE(u."displayName", u.name) AS "authorName"
         FROM contents c
         JOIN users u ON u.id = c."authorId"
        WHERE c."siteId" = $1 AND c."postType" = 'page'
          AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
          AND (c."publishedAt" IS NULL OR c."publishedAt" <= now())
        ORDER BY ${orderBy}
        LIMIT $2`,
      [currentSiteId(), count],
    );
  }

  /** Approved comments on published/public contents of this site. */
  private async comments(props: DynamicProps | undefined): Promise<CommentRow[]> {
    return this.db.query<CommentRow>(
      `SELECT cm.id, cm.body, cm."guestName", cm."createdAt",
              COALESCE(u."displayName", u.name) AS "authorName",
              c.title AS "contentTitle", c.slug AS "contentSlug"
         FROM comments cm
         JOIN contents c ON c.id = cm."contentId"
         LEFT JOIN users u ON u.id = cm."authorId"
        WHERE c."siteId" = $1
          AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
          AND cm.status = 'APPROVED'
        ORDER BY cm."createdAt" DESC
        LIMIT $2`,
      [currentSiteId(), propCount(props, 5)],
    );
  }

  private async navigation(props: DynamicProps | undefined) {
    const slug = propStr(props, 'menuSlug', 'slug', 'menu').toLowerCase();
    const location = propStr(props, 'location', 'menuLocation').toLowerCase() || 'primary';
    let menu: { id: string; name: string; slug: string } | null = null;
    if (/^[a-z0-9][a-z0-9-]{0,100}$/.test(slug)) {
      menu = await this.db.one<{ id: string; name: string; slug: string }>(
        'SELECT id, name, slug FROM nav_menus WHERE "siteId" = $1 AND slug = $2',
        [currentSiteId(), slug],
      );
    } else if (/^[a-z][a-z0-9-]{0,40}$/.test(location)) {
      menu = await this.db.one<{ id: string; name: string; slug: string }>(
        `SELECT m.id, m.name, m.slug FROM menu_locations ml
           JOIN nav_menus m ON m.id = ml."menuId" AND m."siteId" = ml."siteId"
          WHERE ml."siteId" = $1 AND ml.location = $2`,
        [currentSiteId(), location],
      );
      if (!menu) {
        // No menu assigned to the location: fall back to the first menu.
        menu = await this.db.one<{ id: string; name: string; slug: string }>(
          'SELECT id, name, slug FROM nav_menus WHERE "siteId" = $1 ORDER BY name ASC LIMIT 1',
          [currentSiteId()],
        );
      }
    }
    if (!menu) return [];
    const items = await this.db.query<FlatMenuItem>(
      `SELECT i.id, i."parentId", i.position, i.title, i.url, i.type, i."objectId", i.target
         FROM nav_menu_items i
         JOIN nav_menus m ON m.id = i."menuId"
        WHERE i."menuId" = $1 AND m."siteId" = $2
        ORDER BY i.position ASC, i.title ASC
        LIMIT 500`,
      [menu.id, currentSiteId()],
    );
    // Public navigation rendering: menu.items / menu.item_title /
    // menu.item_link_attrs (see menus/menu-hooks.ts for semantics).
    return filterMenuItems(this.hooks, nestMenuItems(items), {
      menu,
      location: slug ? null : location,
    });
  }

  /** Site identity settings with the per-site option overlay. */
  private async settings(): Promise<Record<string, string>> {
    const rows = await this.db
      .query<{ key: string; value: unknown }>(
        `SELECT key, value FROM site_options WHERE "siteId" = $2 AND key = ANY($1::text[])
         UNION ALL
         SELECT key, value FROM settings WHERE key = ANY($1::text[])
           AND NOT EXISTS (SELECT 1 FROM site_options so WHERE so."siteId" = $2 AND so.key = settings.key)`,
        [SETTING_KEYS, currentSiteId()],
      )
      .catch(async () =>
        this.db.query<{ key: string; value: unknown }>(
          'SELECT key, value FROM settings WHERE key = ANY($1::text[])',
          [SETTING_KEYS],
        ),
      )
      .catch(() => [] as { key: string; value: unknown }[]);
    const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const text = (key: string, fallback: string) =>
      typeof stored[key] === 'string' && stored[key] ? (stored[key] as string) : fallback;
    return {
      siteTitle: text('siteTitle', 'OpenPress Site'),
      siteDescription: text('siteDescription', ''),
      siteLogo: text('siteLogo', ''),
      siteIcon: text('siteIcon', ''),
    };
  }

  private async terms(kind: 'category' | 'tag', props: DynamicProps | undefined): Promise<TermRow[]> {
    const count = propCount(props, 50);
    const hideEmpty = !propBool(props, false, 'showEmpty');
    if (kind === 'category') {
      return this.db.query<TermRow>(
        `SELECT cat.name, cat.slug, cat."parentId",
                (SELECT count(*)::int FROM "_ContentCategories" cc
                   JOIN contents post ON post.id = cc."B"
                  WHERE cc."A" = cat.id AND post."siteId" = cat."siteId"
                    AND post.status = 'PUBLISHED' AND post.visibility = 'PUBLIC') AS "contentCount"
           FROM categories cat
          WHERE cat."siteId" = $1
          ORDER BY cat.name ASC
          LIMIT $2`,
        [currentSiteId(), count],
      ).then((rows) => (hideEmpty ? rows.filter((row) => row.contentCount > 0) : rows));
    }
    return this.db.query<TermRow>(
      `SELECT tg.name, tg.slug,
              (SELECT count(*)::int FROM "_ContentTags" ct
                 JOIN contents post ON post.id = ct."A"
                WHERE ct."B" = tg.id AND post."siteId" = tg."siteId"
                  AND post.status = 'PUBLISHED' AND post.visibility = 'PUBLIC') AS "contentCount"
         FROM tags tg
        WHERE tg."siteId" = $1
        ORDER BY "contentCount" DESC, tg.name ASC
        LIMIT $2`,
      [currentSiteId(), count],
    ).then((rows) => (hideEmpty ? rows.filter((row) => row.contentCount > 0) : rows));
  }

  private async archives(props: DynamicProps | undefined) {
    return this.db.query<{ month: string | Date; count: number }>(
      `SELECT date_trunc('month', c."publishedAt") AS month, count(*)::int AS count
         FROM contents c
        WHERE c."siteId" = $1 AND c."postType" = 'post'
          AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
          AND c."publishedAt" IS NOT NULL AND c."publishedAt" <= now()
        GROUP BY month
        ORDER BY month DESC
        LIMIT $2`,
      [currentSiteId(), propCount(props, 12)],
    );
  }

  private async calendar(props: DynamicProps | undefined): Promise<string> {
    const now = new Date();
    const yearRaw = Number.parseInt(propStr(props, 'year'), 10);
    const monthRaw = Number.parseInt(propStr(props, 'month'), 10);
    const year = yearRaw >= 1970 && yearRaw <= 2100 ? yearRaw : now.getUTCFullYear();
    const month = monthRaw >= 1 && monthRaw <= 12 ? monthRaw : now.getUTCMonth() + 1;
    const rows = await this.db.query<{ day: number }>(
      `SELECT DISTINCT extract(day FROM c."publishedAt")::int AS day
         FROM contents c
        WHERE c."siteId" = $1 AND c."postType" = 'post'
          AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
          AND c."publishedAt" >= make_date($2, $3, 1)
          AND c."publishedAt" < make_date($2, $3, 1) + interval '1 month'
          AND c."publishedAt" <= now()`,
      [currentSiteId(), year, month],
    );
    const links = await this.dateLinks([{ year, month }]);
    return calendarHtml(year, month, new Set(rows.map((row) => row.day)), props, now, (y, m) =>
      links.get(`${y}-${m}`) ?? monthArchiveHref(y, m),
    );
  }

  /**
   * date_link filter (WP day/month/year_link) over date-archive hrefs.
   * Only relative internal paths survive; anything else (external,
   * protocol-relative, traversal, control chars) keeps the core href.
   */
  private async dateLinks(dates: { year: number; month: number }[]): Promise<Map<string, string>> {
    const links = new Map<string, string>();
    const unique = [...new Map(dates.filter((d) => Number.isFinite(d.year) && d.month >= 1 && d.month <= 12).map((d) => [`${d.year}-${d.month}`, d])).values()];
    await Promise.all(
      unique.map(async ({ year, month }) => {
        const core = monthArchiveHref(year, month);
        const filtered: unknown = await this.hooks.applyFilters('date_link', core, {
          url: core,
          year,
          month,
        });
        links.set(`${year}-${month}`, safeDateLink(filtered, core));
      }),
    );
    return links;
  }
}

function safeDateLink(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500 || trimmed.includes('\\')) return fallback;
  if (/[\u0000-\u0020\u007f]/.test(trimmed)) return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('..')) return fallback;
  return trimmed;
}
