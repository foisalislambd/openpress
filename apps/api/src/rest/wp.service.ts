import { Injectable, NotFoundException } from '@nestjs/common';
import { blocksToHtml } from '../cms/publishing';
import { ContentService } from '../content/content.service';
import { DbService } from '../db/db.service';
import { PUBLISHED_MEDIA_MATCH } from '../content/public-media';
import { currentSiteId } from '../sites/site-context';
import { HooksService } from '../hooks/hooks.service';
import { ContentViewer } from '../content/content-access';
import { escapeHtml } from '../blocks/block-document';
import { kses } from '../html/kses';

type WpStatus = 'publish' | 'draft' | 'pending' | 'future' | 'trash';

@Injectable()
export class WpService {
  constructor(
    private content: ContentService,
    private db: DbService,
    private hooks: HooksService,
  ) {}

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
      rows.map((row) => ({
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
      })),
    );
  }

  categories() {
    return this.db.query<{ id: string; name: string; slug: string; description: string | null; parentId: string | null }>(
      'SELECT id, name, slug, description, "parentId" FROM categories WHERE "siteId" = $1 ORDER BY name LIMIT 200',
      [currentSiteId()],
    ).then((rows) =>
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        description: row.description ?? '',
        parent: row.parentId,
      })),
    );
  }

  tags() {
    return this.db.query<{ id: string; name: string; slug: string }>('SELECT id, name, slug FROM tags WHERE "siteId" = $1 ORDER BY name LIMIT 200', [currentSiteId()]).then(
      (rows) => rows.map((row) => ({ id: row.id, name: row.name, slug: row.slug })),
    );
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
    return rows.map((row) => ({
      id: row.id,
      post: row.contentId,
      parent: row.parentId ?? 0,
      content: { rendered: kses(row.body) },
      author_name: escapeHtml(row.author ?? ''),
      date: row.createdAt,
    }));
  }

  async users() {
    // Only authors with published public content on this site (WP behaviour);
    // never enumerate subscribers/admins.
    return this.db.query(
      `SELECT DISTINCT u.id, u.name, u.slug, u."avatarUrl" AS avatar_urls
       FROM users u
       JOIN contents c ON c."authorId" = u.id
       WHERE c."siteId" = $1 AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
       ORDER BY u.name ASC LIMIT 100`,
      [currentSiteId()],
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
