import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { blocksToHtml } from '../cms/publishing';
import { ContentService } from '../content/content.service';
import { DbService } from '../db/db.service';
import { PUBLISHED_MEDIA_MATCH } from '../content/public-media';
import { currentSiteId } from '../sites/site-context';
import { HooksService } from '../hooks/hooks.service';
import { ContentViewer } from '../content/content-access';
import { escapeHtml } from '../blocks/block-document';
import { kses } from '../html/kses';
import { repickPrepared } from '../hooks/http-hooks';

type WpStatus = 'publish' | 'draft' | 'pending' | 'future' | 'trash';

@Injectable()
export class WpService implements OnModuleInit {
  private routesRegistered = false;

  constructor(
    private content: ContentService,
    private db: DbService,
    private hooks: HooksService,
  ) {
    // Plugins load before this module in app.module order, but register
    // on 'init' too and fire once, whichever path reaches us first.
    this.hooks.addAction('init', () => this.registerRoutes());
  }

  onModuleInit() {
    void this.registerRoutes();
  }

  /** rest.routes_register: fired once at REST module init. */
  private async registerRoutes() {
    if (this.routesRegistered) return;
    this.routesRegistered = true;
    await this.hooks.doAction('rest.routes_register', {});
  }

  async posts(query: { page?: string; per_page?: string; search?: string; status?: string }, embed: boolean, publicOnly: boolean, viewer?: ContentViewer) {
    const status = fromWpStatus(query.status);
    const result = await this.content.findAll(
      {
        type: 'POST',
        postType: 'post',
        status,
        search: query.search,
        page: query.page ?? '1',
        perPage: query.per_page ?? '10',
      },
      publicOnly,
      viewer,
    );
    const items = await Promise.all(result.items.map((item) => this.toPost(item, embed)));
    const payload = { items, total: result.total };
    const filtered = await this.hooks.applyFilters('rest_post_dispatch', payload, { route: 'posts' });
    return filtered && typeof filtered === 'object' ? filtered : payload;
  }

  async pages(query: { page?: string; per_page?: string; search?: string }, embed: boolean) {
    const result = await this.content.findAll(
      { type: 'PAGE', search: query.search, page: query.page ?? '1', perPage: query.per_page ?? '10' },
      true,
    );
    return Promise.all(result.items.map((item) => this.toPost(item, embed)));
  }

  async one(id: string, embed: boolean) {
    const content = await this.content.findOne(id, true).catch((error) => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    if (!content) throw new NotFoundException('Post not found');
    return this.toPost(content, embed);
  }

  async media(page = '1', perPage = '10', publicOnly = true) {
    const limit = Math.min(100, Math.max(1, Number(perPage) || 10));
    const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
    const visibility = publicOnly ? `AND ${PUBLISHED_MEDIA_MATCH}` : '';
    return this.db.query(
      `SELECT m.id, m.filename, m.url, m.alt, m.caption, m."mimeType", m.width, m.height, m."createdAt"
       FROM media m
       WHERE m."siteId" = $3
       ${visibility}
       ORDER BY m."createdAt" DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset, currentSiteId()],
    ).then((rows) =>
      Promise.all(
        rows.map(async (row) => {
          const media = {
            id: row.id,
            date: row.createdAt,
            slug: row.filename,
            type: 'attachment',
            link: row.url,
            title: { rendered: escapeHtml(row.filename) },
            alt_text: row.alt ?? '',
            caption: { rendered: kses(row.caption ?? '') },
            mime_type: row.mimeType,
            media_details: { width: row.width, height: row.height },
            source_url: row.url,
          };
          // rest.prepare_media: allowlist re-pick after the filter, so
          // keys a plugin adds never reach the public response.
          const filtered = await this.hooks.applyFilters('rest.prepare_media', { media });
          const candidate =
            filtered && typeof filtered === 'object'
              ? (filtered as { media?: unknown }).media ?? filtered
              : null;
          return repickPrepared(media, candidate, {
            rendered: 'html',
            alt_text: 'text',
            source_url: 'url',
            link: 'url',
          });
        }),
      ),
    );
  }

  async categories() {
    const rows = await this.db.query<{ id: string; name: string; slug: string; description: string | null; parentId: string | null }>(
      'SELECT id, name, slug, description, "parentId" FROM categories WHERE "siteId" = $1 ORDER BY name LIMIT 200',
      [currentSiteId()],
    );
    return Promise.all(
      rows.map((row) =>
        this.prepareTaxonomy({
          id: row.id,
          name: row.name,
          slug: row.slug,
          description: row.description ?? '',
          parent: row.parentId,
          taxonomy: 'category',
        }),
      ),
    );
  }

  async tags() {
    const rows = await this.db.query<{ id: string; name: string; slug: string }>(
      'SELECT id, name, slug FROM tags WHERE "siteId" = $1 ORDER BY name LIMIT 200',
      [currentSiteId()],
    );
    return Promise.all(
      rows.map((row) =>
        this.prepareTaxonomy({
          id: row.id,
          name: row.name,
          slug: row.slug,
          description: '',
          parent: null as string | null,
          taxonomy: 'tag',
        }),
      ),
    );
  }

  /** rest.prepare_taxonomy: public fields only, re-picked after filter. */
  private async prepareTaxonomy<T extends Record<string, unknown>>(taxonomy: T) {
    const filtered = await this.hooks.applyFilters('rest.prepare_taxonomy', { taxonomy });
    const candidate =
      filtered && typeof filtered === 'object'
        ? (filtered as { taxonomy?: unknown }).taxonomy ?? filtered
        : null;
    return repickPrepared(taxonomy, candidate, { name: 'text', description: 'text' });
  }

  /** rest.prepare_comment for a single public comment shape. */
  async prepareComment<T extends Record<string, unknown>>(comment: T) {
    const filtered = await this.hooks.applyFilters('rest.prepare_comment', { comment });
    const candidate =
      filtered && typeof filtered === 'object'
        ? (filtered as { comment?: unknown }).comment ?? filtered
        : null;
    return repickPrepared(comment, candidate, {
      rendered: 'html',
      author_name: 'text',
    });
  }

  private async toPost(item: Record<string, unknown>, embed: boolean) {
    const author = item.author as { id?: string; name?: string; slug?: string | null } | undefined;
    const categories = (item.categories as { id: string; name: string; slug: string }[] | undefined) ?? [];
    const tags = (item.tags as { id: string; name: string; slug: string }[] | undefined) ?? [];
    const rendered = blocksToHtml(item.blocks);
    const featured = await this.featuredMedia(item.coverImage);
    const post = {
      id: item.id,
      date: item.publishedAt ?? item.createdAt,
      slug: item.slug,
      status: toWpStatus(String(item.status)),
      type: item.type === 'PAGE' ? 'page' : 'post',
      link: item.permalink ?? `/${item.slug}`,
      title: { rendered: escapeHtml(String(item.title ?? '')) },
      content: { rendered, protected: Boolean(item.passwordRequired) },
      excerpt: { rendered: item.excerpt ? `<p>${escapeHtml(String(item.excerpt))}</p>` : '' },
      author: author?.id ?? item.authorId,
      featured_media: featured?.id ?? 0,
      categories: categories.map((term) => term.id),
      tags: tags.map((term) => term.id),
    };
    if (!embed) return post;
    return {
      ...post,
      _embedded: {
        author: author ? [{ id: author.id, name: author.name, slug: author.slug ?? null }] : [],
        'wp:term': [categories, tags],
        ...(featured
          ? {
              'wp:featuredmedia': [
                {
                  id: featured.id,
                  source_url: featured.url,
                  alt_text: featured.alt ?? '',
                  caption: { rendered: kses(featured.caption ?? '') },
                  media_details: { width: featured.width, height: featured.height },
                },
              ],
            }
          : {}),
      },
    };
  }

  private async featuredMedia(coverImage: unknown) {
    if (typeof coverImage !== 'string' || !coverImage) return null;
    return this.db.one<{ id: string; url: string; alt: string | null; caption: string | null; width: number | null; height: number | null }>(
      `SELECT id, url, alt, caption, width, height FROM media
       WHERE url = $1 AND "siteId" = $2 LIMIT 1`,
      [coverImage, currentSiteId()],
    );
  }

  async comments(contentId?: string) {
    const rows = await this.db.query<{
      id: string;
      contentId: string;
      body: string;
      parentId: string | null;
      createdAt: Date;
      author: string | null;
    }>(
      `SELECT c.id, c."contentId", c.body, c."parentId", c."createdAt",
              COALESCE(u.name, c."guestName") AS author
       FROM comments c
       LEFT JOIN users u ON u.id = c."authorId"
       JOIN contents content ON content.id = c."contentId"
       WHERE c.status = 'APPROVED' AND content."siteId" = $1
         AND content.status = 'PUBLISHED' AND content.visibility = 'PUBLIC'
         AND ($2::text IS NULL OR c."contentId" = $2)
       ORDER BY c."createdAt" ASC
       LIMIT 100`,
      [currentSiteId(), contentId ?? null],
    );
    return Promise.all(
      rows.map((row) =>
        this.prepareComment({
          id: row.id,
          post: row.contentId,
          parent: row.parentId ?? 0,
          content: { rendered: kses(row.body) },
          author_name: escapeHtml(row.author ?? ''),
          date: row.createdAt,
        }),
      ),
    );
  }

  async users() {
    // Only authors with published public content on this site (WP behaviour);
    // never enumerate subscribers/admins.
    const rows = await this.db.query<{
      id: string;
      name: string;
      slug: string | null;
      avatar_urls: string | null;
    }>(
      `SELECT DISTINCT u.id, u.name, u.slug, u."avatarUrl" AS avatar_urls
       FROM users u
       JOIN contents c ON c."authorId" = u.id
       WHERE c."siteId" = $1 AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
       ORDER BY u.name ASC LIMIT 100`,
      [currentSiteId()],
    );
    // rest.prepare_user: public fields only; the re-pick strips any
    // email/passwordHash/etc. a plugin tries to add.
    return Promise.all(
      rows.map(async (row) => {
        const user = { ...row };
        const filtered = await this.hooks.applyFilters('rest.prepare_user', { user });
        const candidate =
          filtered && typeof filtered === 'object'
            ? (filtered as { user?: unknown }).user ?? filtered
            : null;
        return repickPrepared(user, candidate, {
          name: 'text',
          avatar_urls: 'url',
        });
      }),
    );
  }
}

function toWpStatus(status: string): WpStatus {
  switch (status) {
    case 'PUBLISHED':
      return 'publish';
    case 'PENDING':
      return 'pending';
    case 'SCHEDULED':
      return 'future';
    case 'TRASHED':
      return 'trash';
    default:
      return 'draft';
  }
}

function fromWpStatus(status?: string) {
  switch (status) {
    case 'publish':
      return 'PUBLISHED';
    case 'pending':
      return 'PENDING';
    case 'future':
      return 'SCHEDULED';
    case 'trash':
      return 'TRASHED';
    case 'draft':
      return 'DRAFT';
    default:
      return undefined;
  }
}
