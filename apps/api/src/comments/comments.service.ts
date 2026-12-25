import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DbService } from '../db/db.service';
import { HooksService } from '../hooks/hooks.service';
import { newId } from '../db/ids';
import { kses } from '../html/kses';
import { currentSiteId } from '../sites/site-context';
import { initialCommentStatus } from './comment-policy';
import { MAX_COMMENT_DEPTH, commentDepth, threadComments } from './comment-thread';

type CommentRow = {
  id: string;
  contentId: string;
  authorId: string | null;
  guestName: string | null;
  guestEmail: string | null;
  body: string;
  status: string;
  parentId: string | null;
  createdAt: Date;
  author: { id: string; name: string; avatarUrl?: string | null } | null;
};

const COMMENT_COLUMNS = `c.id, c."contentId", c."authorId", c."guestName", c."guestEmail",
  c.body, c.status, c."parentId", c."createdAt"`;

/** Public projection: never guest e-mail. */
const PUBLIC_COMMENT_COLUMNS = `c.id, c."contentId", c."authorId", c."guestName",
  c.body, c.status, c."parentId", c."createdAt"`;

@Injectable()
export class CommentsService {
  constructor(
    private db: DbService,
    private hooks: HooksService,
  ) {}

  /**
   * Moderator list. Without page/perPage this returns the legacy array
   * (newest first, capped); with either it returns
   * { items, total, page, perPage, totalPages }. `search` matches body,
   * guest name/e-mail and the content title.
   */
  async findAll(status?: string, page?: number, perPage?: number, search?: string) {
    const allowed = ['PENDING', 'APPROVED', 'SPAM', 'TRASHED'];
    if (status && !allowed.includes(status)) {
      throw new BadRequestException('Invalid comment status');
    }
    const paginated = page !== undefined || perPage !== undefined;
    const limit = Math.min(200, Math.max(1, Math.floor(perPage ?? 100) || 100));
    const currentPage = Math.min(1000, Math.max(1, Math.floor(page ?? 1) || 1));
    const clauses = ['content."siteId" = $1'];
    const params: unknown[] = [currentSiteId()];
    if (status) {
      params.push(status);
      clauses.push(`c.status = $${params.length}::"CommentStatus"`);
    }
    if (search?.trim()) {
      const like = `%${search.trim().slice(0, 200).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      params.push(like);
      const at = params.length;
      clauses.push(
        `(c.body ILIKE $${at} ESCAPE '\\' OR c."guestName" ILIKE $${at} ESCAPE '\\'
          OR c."guestEmail" ILIKE $${at} ESCAPE '\\' OR content.title ILIKE $${at} ESCAPE '\\')`,
      );
    }
    const where = clauses.join(' AND ');
    const items = await this.db.query(
      `SELECT ${COMMENT_COLUMNS},
              CASE WHEN u.id IS NULL THEN NULL
                   ELSE json_build_object('id', u.id, 'name', u.name)
              END AS author,
              json_build_object('id', content.id, 'title', content.title, 'slug', content.slug) AS content
       FROM comments c
       LEFT JOIN users u ON u.id = c."authorId"
       JOIN contents content ON content.id = c."contentId"
       WHERE ${where}
       ORDER BY c."createdAt" DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (currentPage - 1) * limit],
    );
    if (!paginated) return items;
    const row = await this.db.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM comments c
       JOIN contents content ON content.id = c."contentId" WHERE ${where}`,
      params,
    );
    const total = row?.count ?? 0;
    return {
      items,
      total,
      page: currentPage,
      perPage: limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /** Moderation badge count without downloading the list. */
  async count(status?: string) {
    const allowed = ['PENDING', 'APPROVED', 'SPAM', 'TRASHED'];
    if (status && !allowed.includes(status)) {
      throw new BadRequestException('Invalid comment status');
    }
    const row = await this.db.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM comments c
       JOIN contents content ON content.id = c."contentId"
       WHERE content."siteId" = $1 AND ($2::text IS NULL OR c.status = $2::"CommentStatus")`,
      [currentSiteId(), status ?? null],
    );
    return { count: row?.count ?? 0, status: status ?? null };
  }

  async findForContent(contentId: string) {
    const rows = await this.db.query<CommentRow>(
      `SELECT ${PUBLIC_COMMENT_COLUMNS},
              CASE WHEN u.id IS NULL THEN NULL
                   ELSE json_build_object('id', u.id, 'name', u.name, 'avatarUrl', u."avatarUrl")
              END AS author
       FROM comments c
       LEFT JOIN users u ON u.id = c."authorId"
       JOIN contents content ON content.id = c."contentId"
       WHERE c."contentId" = $1 AND c.status = 'APPROVED' AND content."siteId" = $2
         AND content.status = 'PUBLISHED' AND content.visibility = 'PUBLIC'
       ORDER BY c."createdAt" ASC
       LIMIT 1000`,
      [contentId, currentSiteId()],
    );
    return threadComments(rows);
  }

  async create(data: {
    contentId: string;
    body: string;
    authorId?: string;
    guestName?: string;
    guestEmail?: string;
    parentId?: string;
    authorIp?: string;
    userAgent?: string;
    /** True when the caller proved the post password (unlock token). */
    passwordUnlocked?: boolean;
    /** Editor/admin/moderator identity, resolved by the controller. */
    trusted?: boolean;
  }) {
    // Guests must identify themselves
    if (!data.authorId && !data.guestName?.trim()) {
      throw new BadRequestException('Name is required to comment');
    }
    // Comments are only allowed on published content
    const content = await this.db.one<{
      status: string;
      visibility: string;
      commentStatus: string;
    }>(
      'SELECT status, visibility, "commentStatus" FROM contents WHERE id = $1 AND "siteId" = $2',
      [data.contentId, currentSiteId()],
    );
    if (!content || content.status !== 'PUBLISHED' || content.visibility === 'PRIVATE') {
      throw new NotFoundException('Content not found or not published');
    }
    if (content.visibility === 'PASSWORD' && !data.passwordUnlocked && !data.trusted) {
      throw new NotFoundException('Content not found or not published');
    }
    if (content.commentStatus === 'closed') {
      throw new BadRequestException('Comments are closed');
    }
    const flags = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM site_options WHERE "siteId" = $2 AND key = ANY($1::text[])
       UNION ALL
       SELECT key, value FROM settings WHERE key = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM site_options so WHERE so."siteId" = $2 AND so.key = settings.key)`,
      [['allowComments', 'commentModeration', 'commentRegistration'], currentSiteId()],
    ).catch(async () =>
      this.db.query<{ key: string; value: unknown }>(
        `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
        [['allowComments', 'commentModeration', 'commentRegistration']],
      ),
    );
    const flag = Object.fromEntries(flags.map((row) => [row.key, row.value]));
    if (flag.allowComments === false) {
      throw new BadRequestException('Comments are closed');
    }
    if (flag.commentRegistration === true && !data.authorId) {
      throw new BadRequestException('Sign in to leave a comment');
    }
    const filteredBody = await this.hooks.applyFilters('comment_text', data.body, { contentId: data.contentId });
    const body = typeof filteredBody === 'string' ? filteredBody : data.body;
    const previouslyApproved = data.authorId
      ? Boolean(
          await this.db.one(
            `SELECT c.id FROM comments c JOIN contents content ON content.id = c."contentId"
             WHERE c."authorId" = $1 AND c.status = 'APPROVED' AND content."siteId" = $2 LIMIT 1`,
            [data.authorId, currentSiteId()],
          ),
        )
      : data.guestEmail
        ? Boolean(
            await this.db.one(
              `SELECT c.id FROM comments c JOIN contents content ON content.id = c."contentId"
               WHERE lower(c."guestEmail") = lower($1) AND c.status = 'APPROVED' AND content."siteId" = $2 LIMIT 1`,
              [data.guestEmail, currentSiteId()],
            ),
          )
        : false;
    const status = initialCommentStatus({
      body,
      authenticated: Boolean(data.authorId),
      moderation: flag.commentModeration !== false,
      trusted: Boolean(data.trusted),
      previouslyApproved,
    });
    // Duplicate + flood guard: same identity, same body, or >5 comments/minute.
    const identity = data.authorId ?? data.guestEmail?.toLowerCase() ?? data.authorIp ?? '';
    if (identity) {
      const recent = await this.db.one<{ count: number; duplicates: number }>(
        `SELECT count(*)::int AS count,
                count(*) FILTER (WHERE body = $3)::int AS duplicates
         FROM comments
         WHERE "createdAt" > now() - interval '1 minute'
           AND (("authorId" IS NOT NULL AND "authorId" = $1)
             OR (lower(coalesce("guestEmail", '')) = $2 AND $2 <> '')
             OR ("authorIp" = $4 AND $4 <> ''))`,
        [data.authorId ?? '', data.guestEmail?.toLowerCase() ?? '', kses(body), data.authorIp ?? ''],
      );
      if ((recent?.duplicates ?? 0) > 0) throw new BadRequestException('Duplicate comment');
      if ((recent?.count ?? 0) >= 5) throw new BadRequestException('Slow down: too many comments');
    }
    if (data.parentId) {
      const parent = await this.db.one<{ contentId: string; status: string }>(
        'SELECT "contentId", status FROM comments WHERE id = $1',
        [data.parentId],
      );
      if (!parent || parent.contentId !== data.contentId || parent.status !== 'APPROVED') {
        throw new BadRequestException('Invalid parent comment');
      }
      const family = await this.db.query<{ id: string; parentId: string | null }>(
        'SELECT id, "parentId" FROM comments WHERE "contentId" = $1',
        [data.contentId],
      );
      if (commentDepth(family, data.parentId) > MAX_COMMENT_DEPTH) {
        throw new BadRequestException(`Comments can be nested ${MAX_COMMENT_DEPTH} levels deep`);
      }
    }
    const comment = await this.db.one(
      `INSERT INTO comments (
         id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId",
         "authorIp", "userAgent"
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::"CommentStatus", $8, $9, $10)
       RETURNING id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId", "createdAt"`,
      [
        newId(),
        data.contentId,
        data.authorId ?? null,
        data.guestName?.trim().slice(0, 100) ?? null,
        data.guestEmail?.trim().slice(0, 254) ?? null,
        kses(body),
        status,
        data.parentId ?? null,
        data.authorIp?.slice(0, 64) ?? null,
        data.userAgent?.slice(0, 300) ?? null,
      ],
    );
    await this.hooks.doAction('comment.created', comment);
    return comment;
  }

  async setStatus(id: string, status: string) {
    const comment = await this.db.one(
      `UPDATE comments SET status = $2::"CommentStatus"
       WHERE id = $1 AND "contentId" IN (SELECT id FROM contents WHERE "siteId" = $3)
       RETURNING id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId", "createdAt"`,
      [id, status, currentSiteId()],
    );
    if (!comment) throw new NotFoundException('Comment not found');
    return comment;
  }

  async remove(id: string) {
    const comment = await this.db.one<{ id: string }>(
      `DELETE FROM comments WHERE id = $1
         AND "contentId" IN (SELECT id FROM contents WHERE "siteId" = $2) RETURNING id`,
      [id, currentSiteId()],
    );
    if (!comment) throw new NotFoundException('Comment not found');
    return comment;
  }

  async listMeta(commentId: string) {
    await this.assertCommentOnSite(commentId);
    return this.db.query(
      `SELECT "metaKey", "metaValue" FROM comment_meta WHERE "commentId" = $1 ORDER BY "metaKey" LIMIT 200`,
      [commentId],
    );
  }

  private async assertCommentOnSite(commentId: string) {
    const comment = await this.db.one(
      `SELECT c.id FROM comments c JOIN contents content ON content.id = c."contentId"
       WHERE c.id = $1 AND content."siteId" = $2`,
      [commentId, currentSiteId()],
    );
    if (!comment) throw new NotFoundException('Comment not found');
  }

  async upsertMeta(commentId: string, key: string, value: unknown) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) throw new BadRequestException('Invalid meta key');
    if (JSON.stringify(value ?? null).length > 10_000) throw new BadRequestException('Meta value is too large');
    await this.assertCommentOnSite(commentId);
    await this.db.query(
      `INSERT INTO comment_meta (id, "commentId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT ("commentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), commentId, key, JSON.stringify(value ?? null)],
    );
    return { key, value };
  }

  async deleteMeta(commentId: string, key: string) {
    await this.assertCommentOnSite(commentId);
    const row = await this.db.one(
      'DELETE FROM comment_meta WHERE "commentId" = $1 AND "metaKey" = $2 RETURNING id',
      [commentId, key],
    );
    if (!row) throw new NotFoundException('Meta not found');
    return { deleted: true };
  }
}
