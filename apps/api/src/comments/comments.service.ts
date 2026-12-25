import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DbService } from '../db/db.service';
import { HooksService } from '../hooks/hooks.service';
import { MailService } from '../jobs/mail.service';
import { newId } from '../db/ids';
import { kses } from '../html/kses';
import { firstWebOrigin } from '../auth/auth-policy';
import { currentSiteId } from '../sites/site-context';
import {
  avatarAllowed,
  avatarInitials,
  commentMaxDepth,
  initialCommentStatus,
  matchesWordList,
  parseWordList,
  spamVerdict,
} from './comment-policy';
import { commentDepth, threadComments } from './comment-thread';
import { pickOrderby, resolveListSort } from '../core/list-sort';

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
  author: {
    id: string;
    name: string;
    slug?: string | null;
    avatarUrl?: string | null;
    avatarRating?: string | null;
  } | null;
};

const COMMENT_COLUMNS = `c.id, c."contentId", c."authorId", c."guestName", c."guestEmail",
  c.body, c.status, c."parentId", c."createdAt", c."notifyReply"`;

/** Public projection: never guest e-mail. */
const PUBLIC_COMMENT_COLUMNS = `c.id, c."contentId", c."authorId", c."guestName",
  c.body, c.status, c."parentId", c."createdAt"`;

const DISCUSSION_KEYS = [
  'allowComments',
  'commentModeration',
  'commentRegistration',
  'commentRequireNameEmail',
  'commentCloseAfterDays',
  'commentMaxDepth',
  'commentPageSize',
  'commentOrder',
  'commentModerationWords',
  'commentDisallowedWords',
  'commentAvatars',
  'commentAvatarStyle',
  'commentAvatarMaxRating',
];

/** Whitelisted moderator-list sort; raw input is only a lookup key. */
export function resolveCommentSort(input: {
  orderby?: unknown;
  orderBy?: unknown;
  order?: unknown;
}) {
  return resolveListSort(
    { orderby: pickOrderby(input.orderby, input.orderBy), order: input.order },
    {
      date: 'c."createdAt"',
      created: 'c."createdAt"',
      status: 'c.status::text',
      author: `lower(coalesce(u."displayName", u.name, c."guestName", ''))`,
      content: 'lower(content.title)',
    },
    { key: 'date', direction: 'DESC' },
  );
}

@Injectable()
export class CommentsService {
  private readonly logger = new Logger('Comments');

  constructor(
    private db: DbService,
    private hooks: HooksService,
    @Optional() private mail?: MailService,
  ) {}

  /** Discussion settings with per-site option overlay, like core flags. */
  async discussionSettings(): Promise<Record<string, unknown>> {
    const rows = await this.db
      .query<{ key: string; value: unknown }>(
        `SELECT key, value FROM site_options WHERE "siteId" = $2 AND key = ANY($1::text[])
         UNION ALL
         SELECT key, value FROM settings WHERE key = ANY($1::text[])
           AND NOT EXISTS (SELECT 1 FROM site_options so WHERE so."siteId" = $2 AND so.key = settings.key)`,
        [DISCUSSION_KEYS, currentSiteId()],
      )
      .catch(async () =>
        this.db.query<{ key: string; value: unknown }>(
          `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
          [DISCUSSION_KEYS],
        ),
      )
      .catch(() => [] as { key: string; value: unknown }[]);
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  /**
   * Moderator list. Without page/perPage this returns the legacy array
   * (newest first, capped); with either it returns
   * { items, total, page, perPage, totalPages }. `search` matches body,
   * guest name/e-mail and the content title.
   */
  async findAll(
    status?: string,
    page?: number,
    perPage?: number,
    search?: string,
    sort: { orderby?: string; orderBy?: string; order?: string } = {},
  ) {
    const queryFilter = await this.hooks.applyFilters('comments.query', { status, search, page, perPage });
    if (queryFilter && typeof queryFilter === 'object') {
      const record = queryFilter as Record<string, unknown>;
      if (typeof record.search === 'string') search = record.search.slice(0, 200);
      if (typeof record.status === 'string') status = record.status;
    }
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
                   ELSE json_build_object('id', u.id, 'name', COALESCE(u."displayName", u.name), 'slug', u.slug)
              END AS author,
              json_build_object('id', content.id, 'title', content.title, 'slug', content.slug) AS content
       FROM comments c
       LEFT JOIN users u ON u.id = c."authorId"
       JOIN contents content ON content.id = c."contentId"
       WHERE ${where}
       ORDER BY ${resolveCommentSort(sort).sql}, c.id ASC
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
    const filtered = await this.hooks.applyFilters('comments_count', row?.count ?? 0, { status: status ?? null });
    const count = typeof filtered === 'number' && Number.isFinite(filtered) ? Math.max(0, Math.trunc(filtered)) : (row?.count ?? 0);
    return { count, status: status ?? null };
  }

  /**
   * Approved comments for one post, threaded. Top-level order and page
   * size come from discussion settings (explicit query params win).
   * Legacy shape is a bare array; a paginated response
   * { items, total, page, perPage, totalPages } is returned when a page
   * size applies. Avatars are our own: the author's uploaded avatar
   * (rating-gated) or initials — no external avatar service.
   */
  async findForContent(
    contentId: string,
    options: { page?: number; perPage?: number; order?: string } = {},
  ) {
    const queryFilter = await this.hooks.applyFilters('comments.query', { contentId, ...options });
    if (queryFilter && typeof queryFilter === 'object') {
      const record = queryFilter as Record<string, unknown>;
      options = {
        ...options,
        ...(typeof record.page === 'number' ? { page: record.page } : {}),
        ...(typeof record.perPage === 'number' ? { perPage: record.perPage } : {}),
        ...(record.order === 'asc' || record.order === 'desc' ? { order: record.order } : {}),
      };
    }
    const settings = await this.discussionSettings();
    const rows = await this.db.query<CommentRow>(
      `SELECT ${PUBLIC_COMMENT_COLUMNS},
              CASE WHEN u.id IS NULL THEN NULL
                   ELSE json_build_object(
                     'id', u.id,
                     'name', COALESCE(u."displayName", u.name),
                     'slug', u.slug,
                     'avatarUrl', u."avatarUrl",
                     'avatarRating', u."avatarRating"
                   )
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
    const avatarsOn = settings.commentAvatars !== false;
    const style =
      settings.commentAvatarStyle === 'blank' || settings.commentAvatarStyle === 'pattern'
        ? settings.commentAvatarStyle
        : 'initials';
    const presented = await Promise.all(rows.map(async (row) => {
      let name = row.author?.name ?? row.guestName ?? 'Anonymous';
      const filteredName = await this.hooks.applyFilters('comment_author', name, {
        comment: { id: row.id, contentId: row.contentId, authorId: row.authorId },
      });
      if (typeof filteredName === 'string' && filteredName.trim()) name = filteredName.slice(0, 200);
      const filteredUrl = await this.hooks.applyFilters('comment_author_url', '', {
        comment: { id: row.id, contentId: row.contentId, authorId: row.authorId },
      });
      const authorUrl =
        typeof filteredUrl === 'string' && /^https?:\/\//i.test(filteredUrl) && filteredUrl.length <= 500
          ? filteredUrl
          : null;
      const avatarUrl =
        avatarsOn && row.author?.avatarUrl && avatarAllowed(row.author.avatarRating, settings.commentAvatarMaxRating)
          ? row.author.avatarUrl
          : null;
      return {
        ...row,
        guestName: row.author ? row.guestName : name,
        authorUrl,
        author: row.author
          ? { id: row.author.id, name, slug: row.author.slug ?? null, avatarUrl }
          : null,
        avatar: avatarsOn
          ? { url: avatarUrl, initials: avatarInitials(name), style }
          : null,
      };
    }));
    const maxDepth = commentMaxDepth(settings.commentMaxDepth);
    const threaded = threadComments(presented, maxDepth);
    const order = options.order === 'desc' || options.order === 'asc'
      ? options.order
      : settings.commentOrder === 'desc'
        ? 'desc'
        : 'asc';
    const roots = order === 'desc' ? [...threaded].reverse() : threaded;
    const settingPageSize = Math.floor(Number(settings.commentPageSize));
    const perPage = options.perPage !== undefined
      ? Math.min(200, Math.max(1, Math.floor(options.perPage) || 1))
      : Number.isFinite(settingPageSize) && settingPageSize > 0
        ? Math.min(200, settingPageSize)
        : 0;
    if (!perPage && options.page === undefined) return roots;
    const size = perPage || 50;
    const page = Math.min(1000, Math.max(1, Math.floor(options.page ?? 1) || 1));
    const filteredTotal = await this.hooks.applyFilters('comments_count', roots.length, { contentId });
    return {
      items: roots.slice((page - 1) * size, page * size),
      total: typeof filteredTotal === 'number' && Number.isFinite(filteredTotal) ? Math.max(0, Math.trunc(filteredTotal)) : roots.length,
      page,
      perPage: size,
      totalPages: Math.max(1, Math.ceil(roots.length / size)),
    };
  }

  async create(data: {
    contentId: string;
    body: string;
    authorId?: string;
    guestName?: string;
    guestEmail?: string;
    /** Commenter website (word-list matching only; never rendered raw). */
    guestUrl?: string;
    parentId?: string;
    authorIp?: string;
    userAgent?: string;
    /** Opt-in: email me when someone replies to this comment. */
    notifyReply?: boolean;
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
      slug: string;
      publishedAt: Date | string | null;
      createdAt: Date | string;
    }>(
      'SELECT status, visibility, "commentStatus", slug, "publishedAt", "createdAt" FROM contents WHERE id = $1 AND "siteId" = $2',
      [data.contentId, currentSiteId()],
    );
    if (!content || content.status !== 'PUBLISHED' || content.visibility === 'PRIVATE') {
      throw new NotFoundException('Content not found or not published');
    }
    if (content.visibility === 'PASSWORD' && !data.passwordUnlocked && !data.trusted) {
      throw new NotFoundException('Content not found or not published');
    }
    const flag = await this.discussionSettings();
    // comments_open is deny-only: a plugin may close comments on a post,
    // never open them where core/settings closed them.
    const coreOpen = content.commentStatus !== 'closed' && flag.allowComments !== false;
    const filteredOpen = await this.hooks.applyFilters('comments_open', coreOpen, {
      contentId: data.contentId,
    });
    if (!coreOpen || filteredOpen === false) {
      throw new BadRequestException('Comments are closed');
    }
    const before = await this.hooks.applyFilters('comment.before_create', true, {
      contentId: data.contentId,
      authorId: data.authorId ?? null,
      guestName: data.guestName?.trim().slice(0, 100) ?? null,
      parentId: data.parentId ?? null,
    });
    if (before === false) throw new BadRequestException('Comment blocked by a plugin filter');
    if (!data.body?.trim()) {
      const allowEmpty = await this.hooks.applyFilters('comment.allow_empty', false, {
        contentId: data.contentId,
      });
      if (allowEmpty !== true) throw new BadRequestException('Comment body is required');
    }
    if (flag.commentRegistration === true && !data.authorId) {
      throw new BadRequestException('Sign in to leave a comment');
    }
    if (flag.commentRequireNameEmail === true && !data.authorId && !data.guestEmail?.trim()) {
      throw new BadRequestException('Email is required to comment');
    }
    const closeAfterDays = Math.floor(Number(flag.commentCloseAfterDays));
    if (!data.trusted && Number.isFinite(closeAfterDays) && closeAfterDays > 0) {
      const published = new Date(content.publishedAt ?? content.createdAt).getTime();
      if (Number.isFinite(published) && Date.now() - published > closeAfterDays * 86_400_000) {
        throw new BadRequestException('Comments are closed on older posts');
      }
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
    // Word lists see the full identity; the plugin spam-check filter
    // deliberately does not receive guest email or IP (PII stays core-side
    // unless a plugin separately holds comments:read_private).
    const identityFields = {
      body,
      name: data.guestName,
      email: data.guestEmail,
      url: data.guestUrl,
      ip: data.authorIp,
    };
    const verdict = spamVerdict(
      await this.hooks.applyFilters('comment.spam_check', null, {
        contentId: data.contentId,
        body,
        authorId: data.authorId ?? null,
        guestName: data.guestName?.trim().slice(0, 100) ?? null,
        guestUrl: data.guestUrl?.slice(0, 500) ?? null,
        parentId: data.parentId ?? null,
        previouslyApproved,
      }),
    );
    const status = initialCommentStatus({
      body,
      authenticated: Boolean(data.authorId),
      moderation: flag.commentModeration !== false,
      trusted: Boolean(data.trusted),
      previouslyApproved,
      disallowed: matchesWordList(identityFields, parseWordList(flag.commentDisallowedWords)),
      moderationWord: matchesWordList(identityFields, parseWordList(flag.commentModerationWords)),
      pluginVerdict: verdict,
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
      if ((recent?.duplicates ?? 0) > 0) {
        await this.hooks.doAction('comment.duplicate_blocked', { contentId: data.contentId });
        throw new BadRequestException('Duplicate comment');
      }
      if ((recent?.count ?? 0) >= 5) {
        await this.hooks.doAction('comment.flood_blocked', { contentId: data.contentId });
        throw new BadRequestException('Slow down: too many comments');
      }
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
      const maxDepth = commentMaxDepth(flag.commentMaxDepth);
      if (commentDepth(family, data.parentId) > maxDepth) {
        throw new BadRequestException(`Comments can be nested ${maxDepth} levels deep`);
      }
    }
    const comment = await this.db.one<Record<string, unknown>>(
      `INSERT INTO comments (
         id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId",
         "authorIp", "userAgent", "notifyReply"
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::"CommentStatus", $8, $9, $10, $11)
       RETURNING id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId", "createdAt", "notifyReply"`,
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
        Boolean(data.notifyReply),
      ],
    );
    await this.hooks.doAction('comment.created', comment);
    const defaultRedirect = `/${content.slug}#comment-${String(comment?.id ?? '')}`;
    const filteredRedirect = await this.hooks.applyFilters('comment.redirect', defaultRedirect, {
      comment: comment ? { id: comment.id, contentId: data.contentId, status } : null,
    });
    const redirectUrl =
      typeof filteredRedirect === 'string' &&
      filteredRedirect.startsWith('/') &&
      !filteredRedirect.startsWith('//') &&
      !filteredRedirect.includes('\\') &&
      filteredRedirect.length <= 500
        ? filteredRedirect
        : defaultRedirect;
    if (comment && status === 'APPROVED' && data.parentId) {
      void this.notifyParentOfReply(String(comment.id)).catch((error: unknown) => {
        this.logger.warn(`Reply notification failed: ${String(error)}`);
      });
    }
    return comment ? { ...comment, redirectUrl } : comment;
  }

  /** Admin edit of a comment body/identity (moderate_comments). */
  async update(
    id: string,
    input: { body?: string; guestName?: string; guestEmail?: string },
  ) {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.body !== undefined) {
      if (!input.body.trim()) throw new BadRequestException('Comment body is required');
      add('body', kses(input.body.slice(0, 5000)));
    }
    if (input.guestName !== undefined) add('"guestName"', input.guestName.trim().slice(0, 100) || null);
    if (input.guestEmail !== undefined) add('"guestEmail"', input.guestEmail.trim().slice(0, 254) || null);
    if (!sets.length) throw new BadRequestException('Nothing to update');
    sets.push('"updatedAt" = now()');
    params.push(id, currentSiteId());
    const comment = await this.db.one(
      `UPDATE comments SET ${sets.join(', ')}
       WHERE id = $${params.length - 1}
         AND "contentId" IN (SELECT id FROM contents WHERE "siteId" = $${params.length})
       RETURNING id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId", "createdAt", "notifyReply"`,
      params,
    );
    if (!comment) throw new NotFoundException('Comment not found');
    await this.hooks.doAction('comment.updated', comment);
    return comment;
  }

  /**
   * Reply from the admin: posted approved as the moderator, even when the
   * parent is still held (the public path requires an approved parent).
   */
  async reply(id: string, body: string, authorId: string) {
    if (!body?.trim()) throw new BadRequestException('Reply body is required');
    const parent = await this.db.one<{ contentId: string; status: string }>(
      `SELECT c."contentId", c.status FROM comments c
       JOIN contents content ON content.id = c."contentId"
       WHERE c.id = $1 AND content."siteId" = $2`,
      [id, currentSiteId()],
    );
    if (!parent) throw new NotFoundException('Comment not found');
    if (parent.status === 'SPAM' || parent.status === 'TRASHED') {
      throw new BadRequestException('Cannot reply to a spam or trashed comment');
    }
    const comment = await this.db.one<Record<string, unknown>>(
      `INSERT INTO comments (id, "contentId", "authorId", body, status, "parentId")
       VALUES ($1, $2, $3, $4, 'APPROVED', $5)
       RETURNING id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId", "createdAt", "notifyReply"`,
      [newId(), parent.contentId, authorId, kses(body.slice(0, 5000)), id],
    );
    await this.hooks.doAction('comment.created', comment);
    if (comment) {
      void this.notifyParentOfReply(String(comment.id)).catch((error: unknown) => {
        this.logger.warn(`Reply notification failed: ${String(error)}`);
      });
    }
    return comment;
  }

  async setStatus(id: string, status: string) {
    const before = await this.db.one<{ status: string }>(
      `SELECT c.status FROM comments c
       JOIN contents content ON content.id = c."contentId"
       WHERE c.id = $1 AND content."siteId" = $2`,
      [id, currentSiteId()],
    );
    if (!before) throw new NotFoundException('Comment not found');
    const comment = await this.db.one<Record<string, unknown>>(
      `UPDATE comments SET status = $2::"CommentStatus", "updatedAt" = now()
       WHERE id = $1 AND "contentId" IN (SELECT id FROM contents WHERE "siteId" = $3)
       RETURNING id, "contentId", "authorId", "guestName", "guestEmail", body, status, "parentId", "createdAt", "notifyReply"`,
      [id, status, currentSiteId()],
    );
    if (!comment) throw new NotFoundException('Comment not found');
    if (before.status !== status) {
      // Moderation feedback for spam-learning plugins, plus the generic
      // status hook. Payloads carry no guest email.
      const payload = {
        id,
        contentId: comment.contentId,
        status,
        previousStatus: before.status,
        body: comment.body,
      };
      await this.hooks.doAction('comment.moderated', payload);
      await this.hooks.doAction('comment.status_changed', payload);
      if (status === 'APPROVED' && comment.parentId) {
        void this.notifyParentOfReply(id).catch((error: unknown) => {
          this.logger.warn(`Reply notification failed: ${String(error)}`);
        });
      }
    }
    return comment;
  }

  /**
   * Email the parent commenter about an approved reply, only when they
   * opted in on their own comment. Claimed with replyNotifiedAt so the
   * create-approve and moderation-approve paths cannot double-send, and
   * never sent for a reply to your own comment.
   */
  async notifyParentOfReply(replyId: string) {
    if (!this.mail) return { sent: false };
    const row = await this.db.one<{
      parentEmail: string | null;
      parentAuthorId: string | null;
      replyAuthorId: string | null;
      replyGuestEmail: string | null;
      title: string;
      slug: string;
      body: string;
    }>(
      `SELECT COALESCE(parent_user.email, parent."guestEmail") AS "parentEmail",
              parent."authorId" AS "parentAuthorId",
              reply."authorId" AS "replyAuthorId",
              reply."guestEmail" AS "replyGuestEmail",
              content.title, content.slug, reply.body
       FROM comments reply
       JOIN comments parent ON parent.id = reply."parentId"
       JOIN contents content ON content.id = reply."contentId"
       LEFT JOIN users parent_user ON parent_user.id = parent."authorId"
       WHERE reply.id = $1 AND reply.status = 'APPROVED'
         AND parent."notifyReply" = true AND reply."replyNotifiedAt" IS NULL
         AND content."siteId" = $2`,
      [replyId, currentSiteId()],
    );
    if (!row?.parentEmail) return { sent: false };
    if (row.parentAuthorId && row.parentAuthorId === row.replyAuthorId) return { sent: false };
    if (
      row.replyGuestEmail &&
      row.replyGuestEmail.toLowerCase() === row.parentEmail.toLowerCase()
    ) {
      return { sent: false };
    }
    const claimed = await this.db.one<{ id: string }>(
      `UPDATE comments SET "replyNotifiedAt" = now()
       WHERE id = $1 AND "replyNotifiedAt" IS NULL RETURNING id`,
      [replyId],
    );
    if (!claimed) return { sent: false };
    const link = `${firstWebOrigin(process.env.WEB_ORIGIN)}/${encodeURIComponent(row.slug)}`;
    const defaultText = `Someone replied to your comment:\n\n${row.body}\n\nRead it here:\n${link}\n\nYou asked for reply notifications when you commented.`;
    const filteredText = await this.hooks.applyFilters('comment.notification_text', defaultText, {
      comment: { id: replyId },
    });
    const text = typeof filteredText === 'string' && filteredText ? filteredText.slice(0, 5000) : defaultText;
    // Recipients filter may only narrow the list core computed (the opted-in
    // parent); a plugin cannot redirect notifications to new addresses.
    const filteredRecipients = await this.hooks.applyFilters(
      'comment.notification_recipients',
      [row.parentEmail],
      { comment: { id: replyId } },
    );
    const recipients = Array.isArray(filteredRecipients)
      ? filteredRecipients.filter(
          (email): email is string =>
            typeof email === 'string' && email.toLowerCase() === row.parentEmail!.toLowerCase(),
        )
      : [row.parentEmail];
    if (!recipients.length) return { sent: false };
    await this.mail.send(recipients[0], `New reply to your comment on ${row.title}`, text);
    return { sent: true };
  }

  async remove(id: string) {
    const comment = await this.db.one<{ id: string }>(
      `DELETE FROM comments WHERE id = $1
         AND "contentId" IN (SELECT id FROM contents WHERE "siteId" = $2) RETURNING id`,
      [id, currentSiteId()],
    );
    if (!comment) throw new NotFoundException('Comment not found');
    await this.hooks.doAction('comment.deleted', { id });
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
    const prior = await this.db.one('SELECT id FROM comment_meta WHERE "commentId" = $1 AND "metaKey" = $2', [commentId, key]);
    await this.db.query(
      `INSERT INTO comment_meta (id, "commentId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT ("commentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), commentId, key, JSON.stringify(value ?? null)],
    );
    await this.hooks.doAction(prior ? 'comment.meta_updated' : 'comment.meta_added', { commentId, key });
    return { key, value };
  }

  async deleteMeta(commentId: string, key: string) {
    await this.assertCommentOnSite(commentId);
    const row = await this.db.one(
      'DELETE FROM comment_meta WHERE "commentId" = $1 AND "metaKey" = $2 RETURNING id',
      [commentId, key],
    );
    if (!row) throw new NotFoundException('Meta not found');
    await this.hooks.doAction('comment.meta_deleted', { commentId, key });
    return { deleted: true };
  }
}
