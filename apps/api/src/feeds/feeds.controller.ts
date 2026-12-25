import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Request, Response } from 'express';
import {
  etagForBody,
  ifNoneMatchMatches,
  PRIVATE_CACHE_CONTROL,
  PUBLIC_CACHE_CONTROL,
  publicCacheVersion,
  requestIsCredentialed,
} from '../core/public-cache';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { blocksToHtml, buildPermalink } from '../cms/publishing';
import { DbService } from '../db/db.service';
import { requestPublic } from '../security/outbound-url';
import { SettingsService } from '../settings/settings.service';
import { currentSiteId } from '../sites/site-context';
import {
  buildAtomFeed,
  buildRssFeed,
  buildSitemap,
  buildSitemapIndex,
  feedItemLimit,
  FeedChannel,
  FeedItem,
  resolveSiteOrigin,
} from './feed-xml';
import {
  buildOwnOembed,
  discoverOembedEndpoint,
  knownEmbedIframeSrc,
  ownPostSlug,
  providerEndpoint,
  validateOembedResponse,
} from './oembed';

/**
 * Public syndication surface: RSS/Atom feeds (site, taxonomy, author,
 * post-type, comments), sitemap index + children, and oEmbed
 * provider/consumer endpoints. Everything here is published + public +
 * current-site only; a private blog (blogPublic=false) serves empty
 * feeds/sitemaps, matching the previous RSS behaviour.
 */

const SITEMAP_PAGE_SIZE = 5000;
const SLUG = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,200}$/u;
const POST_TYPE = /^[a-z0-9][a-z0-9_-]{0,40}$/;

interface PostRow {
  title: string;
  slug: string;
  excerpt: string | null;
  blocks: unknown;
  publishedAt: Date | null;
  updatedAt: Date;
  authorName: string | null;
  categories: string[] | null;
}

@Controller()
export class FeedsController {
  constructor(
    private db: DbService,
    private settings: SettingsService,
  ) {}

  // --- Feeds -----------------------------------------------------------

  @Get('feed')
  async feed(@Query('format') format: string | undefined, @Req() req: Request, @Res() res: Response) {
    return this.sendFeed(req, res, format, '/feed', await this.channel(), await this.postItems(''));
  }

  @Get('feed/atom')
  async feedAtom(@Req() req: Request, @Res() res: Response) {
    return this.sendFeed(req, res, 'atom', '/feed/atom', await this.channel(), await this.postItems(''));
  }

  @Get('feed/category/:slug')
  async categoryFeed(
    @Param('slug') slug: string,
    @Query('format') format: string | undefined,
    @Req() req: Request, @Res() res: Response,
  ) {
    const term = await this.term('categories', slug);
    const items = await this.postItems(
      `AND EXISTS (SELECT 1 FROM "_ContentCategories" cc
                    WHERE cc."B" = c.id AND cc."A" = $2)`,
      [term.id],
    );
    const channel = await this.channel(`${term.name} — `);
    return this.sendFeed(req, res, format, `/feed/category/${slug}`, channel, items);
  }

  @Get('feed/tag/:slug')
  async tagFeed(
    @Param('slug') slug: string,
    @Query('format') format: string | undefined,
    @Req() req: Request, @Res() res: Response,
  ) {
    const term = await this.term('tags', slug);
    const items = await this.postItems(
      `AND EXISTS (SELECT 1 FROM "_ContentTags" ct
                    WHERE ct."A" = c.id AND ct."B" = $2)`,
      [term.id],
    );
    const channel = await this.channel(`${term.name} — `);
    return this.sendFeed(req, res, format, `/feed/tag/${slug}`, channel, items);
  }

  @Get('feed/author/:authorId')
  async authorFeed(
    @Param('authorId') authorId: string,
    @Query('format') format: string | undefined,
    @Req() req: Request, @Res() res: Response,
  ) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(authorId)) throw new NotFoundException('Author not found');
    const author = await this.db.one<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM users u
       WHERE u.id = $1
         AND EXISTS (SELECT 1 FROM contents c
                     WHERE c."authorId" = u.id AND c."siteId" = $2
                       AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC')`,
      [authorId, currentSiteId()],
    );
    if (!author) throw new NotFoundException('Author not found');
    const items = await this.postItems('AND c."authorId" = $2', [author.id]);
    const channel = await this.channel(`${author.name} — `);
    return this.sendFeed(req, res, format, `/feed/author/${authorId}`, channel, items);
  }

  @Get('feed/type/:postType')
  async typeFeed(
    @Param('postType') postType: string,
    @Query('format') format: string | undefined,
    @Req() req: Request, @Res() res: Response,
  ) {
    if (!POST_TYPE.test(postType)) throw new NotFoundException('Post type not found');
    if (postType !== 'post' && postType !== 'page') {
      const known = await this.db.one(
        'SELECT slug FROM post_types WHERE slug = $1 AND public = true',
        [postType],
      );
      if (!known) throw new NotFoundException('Post type not found');
    }
    const items = await this.postItems('AND c."postType" = $2', [postType], false);
    const channel = await this.channel(`${postType} — `);
    return this.sendFeed(req, res, format, `/feed/type/${postType}`, channel, items);
  }

  @Get('feed/comments')
  async commentsFeed(@Query('format') format: string | undefined, @Req() req: Request, @Res() res: Response) {
    const channel = await this.channel('Comments — ');
    return this.sendFeed(req, res, format, '/feed/comments', channel, await this.commentItems(null));
  }

  @Get('feed/post/:slug/comments')
  async postCommentsFeed(
    @Param('slug') slug: string,
    @Query('format') format: string | undefined,
    @Req() req: Request, @Res() res: Response,
  ) {
    if (!SLUG.test(slug)) throw new NotFoundException('Post not found');
    const post = await this.db.one<{ id: string; title: string }>(
      `SELECT id, title FROM contents
       WHERE slug = $1 AND "siteId" = $2 AND status = 'PUBLISHED' AND visibility = 'PUBLIC'`,
      [slug, currentSiteId()],
    );
    if (!post) throw new NotFoundException('Post not found');
    const channel = await this.channel(`Comments on ${post.title} — `);
    return this.sendFeed(
      req,
      res,
      format,
      `/feed/post/${slug}/comments`,
      channel,
      await this.commentItems(post.id),
    );
  }

  // --- Sitemaps --------------------------------------------------------

  @Get('sitemap.xml')
  async sitemapIndex(@Req() req: Request, @Res() res: Response) {
    const settings = await this.settings.getAll();
    const siteUrl = resolveSiteOrigin(settings, process.env.WEB_ORIGIN);
    if (settings.blogPublic === false) {
      return this.sendXml(req, res, buildSitemapIndex([]));
    }
    const counts = await this.db.one<{ posts: number; pages: number }>(
      `SELECT
         count(*) FILTER (WHERE type = 'POST')::int AS posts,
         count(*) FILTER (WHERE type = 'PAGE')::int AS pages
       FROM contents
       WHERE status = 'PUBLISHED' AND visibility = 'PUBLIC' AND "siteId" = $1
         AND ("postType" IN ('post', 'page')
           OR EXISTS (SELECT 1 FROM post_types pt WHERE pt.slug = contents."postType" AND pt.public = true))`,
      [currentSiteId()],
    );
    const children: { loc: string }[] = [];
    const addPages = (name: string, total: number) => {
      const pages = Math.max(1, Math.ceil(total / SITEMAP_PAGE_SIZE));
      for (let page = 1; page <= pages; page += 1) {
        children.push({
          loc: `${siteUrl}/sitemaps/${name}.xml${page > 1 ? `?page=${page}` : ''}`,
        });
      }
    };
    addPages('posts', counts?.posts ?? 0);
    addPages('pages', counts?.pages ?? 0);
    children.push(
      { loc: `${siteUrl}/sitemaps/categories.xml` },
      { loc: `${siteUrl}/sitemaps/tags.xml` },
      { loc: `${siteUrl}/sitemaps/authors.xml` },
    );
    return this.sendXml(req, res, buildSitemapIndex(children));
  }

  @Get('sitemaps/:name.xml')
  async sitemapChild(
    @Param('name') name: string,
    @Query('page') pageRaw: string | undefined,
    @Req() req: Request, @Res() res: Response,
  ) {
    const settings = await this.settings.getAll();
    const siteUrl = resolveSiteOrigin(settings, process.env.WEB_ORIGIN);
    const structure = String(settings.permalinkStructure ?? '/%postname%/');
    if (settings.blogPublic === false) return this.sendXml(req, res, buildSitemap([]));
    const page = Math.min(1000, Math.max(1, Number.parseInt(pageRaw ?? '1', 10) || 1));
    const offset = (page - 1) * SITEMAP_PAGE_SIZE;

    if (name === 'posts' || name === 'pages') {
      const rows = await this.db.query<{ slug: string; updatedAt: Date; publishedAt: Date | null }>(
        `SELECT slug, "updatedAt", "publishedAt" FROM contents
         WHERE type = $2::"ContentType" AND status = 'PUBLISHED' AND visibility = 'PUBLIC'
           AND "siteId" = $1
           AND ("postType" IN ('post', 'page')
             OR EXISTS (SELECT 1 FROM post_types pt WHERE pt.slug = contents."postType" AND pt.public = true))
         ORDER BY "updatedAt" DESC
         LIMIT ${SITEMAP_PAGE_SIZE} OFFSET $3`,
        [currentSiteId(), name === 'posts' ? 'POST' : 'PAGE', offset],
      );
      const urls = rows.map((row) => ({
        loc: `${siteUrl}${buildPermalink(structure, row)}`,
        lastmod: row.updatedAt,
      }));
      if (name === 'posts' && page === 1) urls.unshift({ loc: `${siteUrl}/`, lastmod: null as never });
      return this.sendXml(req, res, buildSitemap(urls));
    }
    if (name === 'categories' || name === 'tags') {
      const table = name === 'categories' ? 'categories' : 'tags';
      const join =
        name === 'categories'
          ? `JOIN "_ContentCategories" cc ON cc."A" = t.id
             JOIN contents c ON c.id = cc."B"`
          : `JOIN "_ContentTags" ct ON ct."B" = t.id
             JOIN contents c ON c.id = ct."A"`;
      const rows = await this.db.query<{ slug: string; lastmod: Date | null }>(
        `SELECT t.slug, max(c."updatedAt") AS lastmod
         FROM ${table} t ${join}
         WHERE t."siteId" = $1 AND c."siteId" = $1
           AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
         GROUP BY t.slug
         ORDER BY t.slug
         LIMIT 50000`,
        [currentSiteId()],
      );
      const base = name === 'categories' ? 'category' : 'tag';
      return this.sendXml(
        req,
        res,
        buildSitemap(
          rows.map((row) => ({
            loc: `${siteUrl}/${base}/${encodeURIComponent(row.slug)}`,
            lastmod: row.lastmod,
          })),
        ),
      );
    }
    if (name === 'authors') {
      const rows = await this.db.query<{ id: string; slug: string | null; lastmod: Date | null }>(
        `SELECT c."authorId" AS id, u.slug AS slug, max(c."updatedAt") AS lastmod
         FROM contents c
         JOIN users u ON u.id = c."authorId"
         WHERE c."siteId" = $1 AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
         GROUP BY c."authorId", u.slug
         ORDER BY c."authorId"
         LIMIT 50000`,
        [currentSiteId()],
      );
      return this.sendXml(
        req,
        res,
        buildSitemap(
          rows.map((row) => ({
            loc: `${siteUrl}/author/${encodeURIComponent(row.slug || row.id)}`,
            lastmod: row.lastmod,
          })),
        ),
      );
    }
    throw new NotFoundException('Sitemap not found');
  }

  // --- oEmbed ----------------------------------------------------------

  /** Provider: other sites embed our published public posts/pages. */
  @Get('oembed')
  async oembed(
    @Query('url') url: string | undefined,
    @Query('format') format: string | undefined,
    @Query('maxwidth') maxWidth: string | undefined,
    @Query('maxheight') maxHeight: string | undefined,
  ) {
    if (!url) throw new BadRequestException('url is required');
    if (format && format !== 'json') {
      throw new BadRequestException('Only format=json is supported');
    }
    const settings = await this.settings.getAll();
    const siteUrl = resolveSiteOrigin(settings, process.env.WEB_ORIGIN);
    const slug = ownPostSlug(url, siteUrl);
    if (!slug || settings.blogPublic === false) throw new NotFoundException('Not embeddable');
    const row = await this.db.one<{
      title: string;
      slug: string;
      excerpt: string | null;
      publishedAt: Date | null;
      authorName: string | null;
    }>(
      `SELECT c.title, c.slug, c.excerpt, c."publishedAt", u.name AS "authorName"
       FROM contents c JOIN users u ON u.id = c."authorId"
       WHERE c.slug = $1 AND c."siteId" = $2
         AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'`,
      [slug, currentSiteId()],
    );
    if (!row) throw new NotFoundException('Not embeddable');
    const structure = String(settings.permalinkStructure ?? '/%postname%/');
    return buildOwnOembed({
      title: row.title,
      excerpt: row.excerpt,
      link: `${siteUrl}${buildPermalink(structure, row)}`,
      authorName: row.authorName,
      siteTitle: String(settings.siteTitle ?? 'OpenPress'),
      maxWidth: Number(maxWidth) || undefined,
      maxHeight: Number(maxHeight) || undefined,
    });
  }

  /**
   * Consumer discovery for the embed block. Authenticated (editor use):
   * allowlisted providers first, then strict generic discovery. The
   * response is a validated descriptor, never raw provider HTML.
   */
  @Get('oembed/discover')
  @UseGuards(JwtAuthGuard)
  async oembedDiscover(
    @Query('url') url: string | undefined,
    @Query('maxwidth') maxWidth: string | undefined,
  ) {
    if (!url) throw new BadRequestException('url is required');
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new BadRequestException('Invalid URL');
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new BadRequestException('Only HTTP(S) URLs can be embedded');
    }
    const width = Number(maxWidth) || undefined;

    const known = knownEmbedIframeSrc(url);
    const endpoint = providerEndpoint(url, width);
    if (endpoint) {
      const descriptor = await this.fetchOembed(endpoint, url);
      if (descriptor) return descriptor;
      if (known) {
        return {
          type: 'video' as const,
          title: '',
          authorName: '',
          providerName: '',
          sourceUrl: url,
          iframeSrc: known,
          width: 0,
          height: 0,
        };
      }
      throw new BadRequestException('Provider did not return embed data');
    }

    // Generic discovery: fetch the page (SSRF-safe, capped), follow its
    // oEmbed link, validate the response the same way.
    let page;
    try {
      page = await requestPublic(url, {
        timeoutMs: 8000,
        maxBytes: 512_000,
        allowedPorts: [80, 443],
        headers: { accept: 'text/html' },
      });
    } catch {
      throw new BadRequestException('Could not fetch that URL');
    }
    if (page.status < 200 || page.status >= 300) {
      throw new BadRequestException('Could not fetch that URL');
    }
    const discovered = discoverOembedEndpoint(page.body.toString('utf8'), url);
    if (!discovered) throw new BadRequestException('No oEmbed data found for that URL');
    const descriptor = await this.fetchOembed(discovered, url);
    if (!descriptor) throw new BadRequestException('Provider did not return embed data');
    return descriptor;
  }

  private async fetchOembed(endpoint: string, sourceUrl: string) {
    try {
      const res = await requestPublic(endpoint, {
        timeoutMs: 8000,
        maxBytes: 256_000,
        allowedPorts: [80, 443],
        headers: { accept: 'application/json' },
      });
      if (res.status < 200 || res.status >= 300) return null;
      return validateOembedResponse(JSON.parse(res.body.toString('utf8')), sourceUrl);
    } catch {
      return null;
    }
  }

  // --- Shared ----------------------------------------------------------

  private async channel(titlePrefix = ''): Promise<FeedChannel & { blogPublic: boolean }> {
    const settings = await this.settings.getAll();
    return {
      title: `${titlePrefix}${String(settings.siteTitle ?? 'OpenPress')}`,
      siteUrl: resolveSiteOrigin(settings, process.env.WEB_ORIGIN),
      description: String(settings.siteDescription ?? ''),
      selfUrl: '',
      language: typeof settings.siteLanguage === 'string' ? settings.siteLanguage : undefined,
      fullText: settings.feedFullText === true,
      blogPublic: settings.blogPublic !== false,
    };
  }

  private async postItems(
    extraWhere: string,
    extraParams: unknown[] = [],
    builtinPostOnly = true,
  ): Promise<FeedItem[]> {
    const settings = await this.settings.getAll();
    if (settings.blogPublic === false) return [];
    const limit = feedItemLimit(settings.feedItems);
    const structure = String(settings.permalinkStructure ?? '/%postname%/');
    const siteUrl = resolveSiteOrigin(settings, process.env.WEB_ORIGIN);
    const fullText = settings.feedFullText === true;
    const rows = await this.db.query<PostRow>(
      `SELECT c.title, c.slug, c.excerpt, c.blocks, c."publishedAt", c."updatedAt",
              u.name AS "authorName",
              (SELECT coalesce(array_agg(cat.name ORDER BY cat.name), '{}')
               FROM "_ContentCategories" cc
               JOIN categories cat ON cat.id = cc."A"
               WHERE cc."B" = c.id AND cat."siteId" = c."siteId") AS categories
       FROM contents c
       JOIN users u ON u.id = c."authorId"
       WHERE c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC' AND c."siteId" = $1
         ${builtinPostOnly ? `AND c.type = 'POST' AND c."postType" = 'post'` : ''}
         ${extraWhere}
       ORDER BY c.sticky DESC, c."publishedAt" DESC NULLS LAST
       LIMIT ${limit}`,
      [currentSiteId(), ...extraParams],
    );
    return rows.map((row) => ({
      title: row.title,
      link: `${siteUrl}${buildPermalink(structure, row)}`,
      publishedAt: row.publishedAt,
      updatedAt: row.updatedAt,
      excerpt: row.excerpt,
      html: fullText ? blocksToHtml(row.blocks) : null,
      authorName: row.authorName,
      categories: row.categories ?? [],
    }));
  }

  private async commentItems(postId: string | null): Promise<FeedItem[]> {
    const settings = await this.settings.getAll();
    if (settings.blogPublic === false) return [];
    const limit = feedItemLimit(settings.feedItems);
    const structure = String(settings.permalinkStructure ?? '/%postname%/');
    const siteUrl = resolveSiteOrigin(settings, process.env.WEB_ORIGIN);
    const rows = await this.db.query<{
      id: string;
      body: string;
      createdAt: Date;
      guestName: string | null;
      authorName: string | null;
      postTitle: string;
      postSlug: string;
      publishedAt: Date | null;
    }>(
      `SELECT cm.id, cm.body, cm."createdAt", cm."guestName",
              u.name AS "authorName",
              c.title AS "postTitle", c.slug AS "postSlug", c."publishedAt"
       FROM comments cm
       JOIN contents c ON c.id = cm."contentId"
       LEFT JOIN users u ON u.id = cm."authorId"
       WHERE cm.status = 'APPROVED'
         AND c."siteId" = $1 AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
         ${postId ? 'AND c.id = $2' : ''}
       ORDER BY cm."createdAt" DESC
       LIMIT ${limit}`,
      postId ? [currentSiteId(), postId] : [currentSiteId()],
    );
    return rows.map((row) => {
      const link = `${siteUrl}${buildPermalink(structure, { slug: row.postSlug, publishedAt: row.publishedAt })}#comment-${row.id}`;
      return {
        title: `Comment on ${row.postTitle}`,
        link,
        id: link,
        publishedAt: row.createdAt,
        updatedAt: row.createdAt,
        excerpt: row.body.slice(0, 1000),
        html: null,
        authorName: row.authorName ?? row.guestName ?? 'Anonymous',
        categories: [],
      };
    });
  }

  private async term(table: 'categories' | 'tags', slug: string) {
    if (!SLUG.test(slug)) throw new NotFoundException('Term not found');
    const row = await this.db.one<{ id: string; name: string }>(
      `SELECT id, name FROM ${table} WHERE slug = $1 AND "siteId" = $2`,
      [slug, currentSiteId()],
    );
    if (!row) throw new NotFoundException('Term not found');
    return row;
  }

  private sendFeed(
    req: Request,
    res: Response,
    format: string | undefined,
    path: string,
    channel: FeedChannel,
    items: FeedItem[],
  ) {
    const atom = format === 'atom';
    const self = { ...channel, selfUrl: `${channel.siteUrl}${path}${atom && path !== '/feed/atom' ? '?format=atom' : ''}` };
    sendPublicXml(
      req,
      res,
      atom ? buildAtomFeed(self, items) : buildRssFeed(self, items),
      atom ? 'application/atom+xml; charset=utf-8' : 'application/rss+xml; charset=utf-8',
    );
  }

  private sendXml(req: Request, res: Response, xml: string) {
    sendPublicXml(req, res, xml, 'application/xml; charset=utf-8');
  }
}

/**
 * Public-cache headers for feeds/sitemaps, mirroring sendPublicJson:
 * anonymous responses are shared-cacheable with a strong ETag and answer
 * 304 to a current If-None-Match; credentialed requests (Authorization,
 * session/unlock cookies) get private, no-store and no validator, so a
 * personalized variant can never enter a shared cache. The per-site
 * public-cache version is mixed into the ETag, so publishing invalidates
 * validators on the next revalidation.
 */
export function sendPublicXml(
  req: Request,
  res: Response,
  xml: string,
  contentType: string,
): void {
  res.setHeader('Vary', 'Authorization, Cookie, X-OpenPress-Unlock, X-OpenPress-Site');
  if (requestIsCredentialed(req.headers)) {
    res.setHeader('Cache-Control', PRIVATE_CACHE_CONTROL);
    res.type(contentType).send(xml);
    return;
  }
  const etag = etagForBody(xml, publicCacheVersion(), req.originalUrl ?? req.url ?? '');
  res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
  res.setHeader('ETag', etag);
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    ifNoneMatchMatches(req.headers['if-none-match'], etag)
  ) {
    res.status(304).end();
    return;
  }
  res.type(contentType).send(xml);
}
