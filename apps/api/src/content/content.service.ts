import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { publishCapability } from '../auth/capabilities';
import { CapabilitiesService } from '../auth/capabilities.service';
import { validateBlocks } from '../blocks/block-document';
import { validateClassList } from '../blocks/render-hooks';
import { buildContentQuery, ContentQueryError, ContentQueryInput } from './content-query';
import { lockIsHeld, lockUntil } from './content-lock';
import { TaxGroup } from '../query/meta-tax-query';
import { currentSiteId, runWithSite } from '../sites/site-context';
import { JwtPayload } from '../auth/jwt.strategy';
import { Db, DbService } from '../db/db.service';
import { isUndefinedTable, isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { buildPermalink, buildSeoDocument, templateCandidates } from '../cms/publishing';
import { ExtensionRegistry, validateAdminFieldValue } from '../extensions/extension-registry';
import { HooksService } from '../hooks/hooks.service';
import { ModelingService } from '../modeling/modeling.service';
import { DynamicBlocksService } from '../dynamic-blocks/dynamic-blocks.service';
import { SettingsService } from '../settings/settings.service';
import {
  AutosaveDto,
  CreateContentDto,
  QueryContentDto,
  UpdateContentDto,
} from './content.dto';
import { categoryIdsForPost } from './default-category';
import { normalizePostFormat, postFormatClass } from './post-formats';
import { termArchivePath } from '../settings/permalink-bases';
import { ContentViewer, canReadFull, canReadInLibrary, needsBodyRedaction } from './content-access';
import { assertFieldValue, canWriteMetaKey, metaValueTooLarge } from './meta-policy';
import { findUniqueSlug, slugBase } from '../db/slug';
import { normalizeSchedule, redactPasswordContent, signUnlock, unlockSecret, verifyUnlock } from './visibility';
import { bumpPublicCacheVersion } from '../core/public-cache';

const CONTENT_COLUMNS = `c.id, c.type, c.status, c.visibility, c.sticky, c."commentStatus",
  c.title, c.slug, c.excerpt, c.blocks, c.seo, c."postType", c.locale, c."translationGroup",
  c."parentId", c."menuOrder", c."pageTemplate", c.format,
  c."coverImage", c."publishedAt", c."scheduledAt", c."authorId", c."createdAt", c."updatedAt"`;

const META_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

type Author = { id: string; name: string; avatarUrl: string | null };

type ContentRow = {
  id: string;
  type: string;
  postType: string;
  locale: string;
  translationGroup: string | null;
  status: string;
  visibility: string;
  sticky: boolean;
  commentStatus: string;
  title: string;
  slug: string;
  excerpt: string | null;
  blocks: unknown[];
  seo: unknown;
  coverImage: string | null;
  publishedAt: Date | null;
  scheduledAt: Date | null;
  parentId: string | null;
  menuOrder: number;
  pageTemplate: string | null;
  format: string;
  authorId: string;
  createdAt: Date;
  updatedAt: Date;
  author: Author;
};

type CategoryLink = {
  contentId: string;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  parentId: string | null;
  createdAt: Date;
};

type TagLink = {
  contentId: string;
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
};

@Injectable()
export class ContentService {
  private readonly logger = new Logger('Content');
  private readonly unlockSecret: string;

  constructor(
    private db: DbService,
    private hooks: HooksService,
    private registry: ExtensionRegistry,
    private settings: SettingsService,
    private modeling: ModelingService,
    private caps: CapabilitiesService,
    config: ConfigService,
    @Optional() private dynamicBlocks?: DynamicBlocksService,
  ) {
    // Never a known fallback: without JWT_SECRET, unlock tokens use an
    // ephemeral per-process secret (unforgeable, invalid after restart).
    this.unlockSecret = unlockSecret(config.get<string>('JWT_SECRET'));
  }

  async viewerFor(user: JwtPayload): Promise<ContentViewer> {
    const [editOthers, editPages] = await Promise.all([
      this.caps.allows(user.sub, 'edit_others_posts'),
      this.caps.allows(user.sub, 'edit_pages'),
    ]);
    return { userId: user.sub, editOthers, editPages };
  }

  async tableMeta(type: 'POST' | 'PAGE', authorId: string, viewer?: ContentViewer) {
    const scope =
      viewer && !viewer.editOthers && !(type === 'PAGE' && viewer.editPages)
        ? `AND (c."authorId" = $3 OR (c.status = 'PUBLISHED' AND c.visibility <> 'PRIVATE'))`
        : '';
    const siteId = currentSiteId();
    const postType = type === 'POST' ? `AND c."postType" = 'post'` : '';
    const views = await this.db.one<{
      all: number;
      mine: number;
      published: number;
      drafts: number;
      pending: number;
      scheduled: number;
      private: number;
      sticky: number;
      trash: number;
    }>(
      `SELECT
         count(*) FILTER (WHERE c.status <> 'TRASHED')::int AS all,
         count(*) FILTER (WHERE c.status <> 'TRASHED' AND c."authorId" = $3)::int AS mine,
         count(*) FILTER (WHERE c.status = 'PUBLISHED' AND c.visibility <> 'PRIVATE')::int AS published,
         count(*) FILTER (WHERE c.status <> 'TRASHED' AND c.sticky = true)::int AS sticky,
         count(*) FILTER (WHERE c.status = 'DRAFT')::int AS drafts,
         count(*) FILTER (WHERE c.status = 'PENDING')::int AS pending,
         count(*) FILTER (WHERE c.status = 'SCHEDULED')::int AS scheduled,
         count(*) FILTER (WHERE c.status = 'PUBLISHED' AND c.visibility = 'PRIVATE')::int AS private,
         count(*) FILTER (WHERE c.status = 'TRASHED')::int AS trash
       FROM contents c
       WHERE c.type = $1::"ContentType" AND c."siteId" = $2 ${postType} ${scope}`,
      [type, siteId, authorId],
    );
    const months = await this.db.query<{ value: string; label: string; count: number }>(
      `SELECT to_char(date_trunc('month', coalesce(c."publishedAt", c."scheduledAt", c."createdAt")), 'YYYYMM') AS value,
              trim(to_char(date_trunc('month', coalesce(c."publishedAt", c."scheduledAt", c."createdAt")), 'FMMonth YYYY')) AS label,
              count(*)::int AS count
       FROM contents c
       WHERE c.type = $1::"ContentType" AND c."siteId" = $2 AND c.status <> 'TRASHED' ${postType}
         ${viewer && !viewer.editOthers && !(type === 'PAGE' && viewer.editPages) ? `AND (c."authorId" = $3 OR (c.status = 'PUBLISHED' AND c.visibility <> 'PRIVATE'))` : ''}
       GROUP BY 1, 2
       ORDER BY 1 DESC`,
      viewer && !viewer.editOthers && !(type === 'PAGE' && viewer.editPages) ? [type, siteId, authorId] : [type, siteId],
    );
    const categories =
      type === 'POST'
        ? await this.db.query<{ slug: string; name: string; count: number }>(
            `SELECT cat.slug, cat.name, count(c.id)::int AS count
             FROM categories cat
             LEFT JOIN "_ContentCategories" cc ON cc."A" = cat.id
             LEFT JOIN contents c ON c.id = cc."B"
               AND c.type = 'POST' AND c.status <> 'TRASHED' AND c."siteId" = $1 AND c."postType" = 'post'
             WHERE cat."siteId" = $1
             GROUP BY cat.id, cat.slug, cat.name
             HAVING count(c.id) > 0
             ORDER BY cat.name`,
            [siteId],
          )
        : [];
    return { views, months, categories };
  }

  async emptyTrash(type: 'POST' | 'PAGE', user: JwtPayload) {
    const canDeleteOthers = await this.caps.allowsAny(user.sub, ['delete_others_posts', 'delete_pages']);
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM contents
       WHERE type = $1::"ContentType" AND status = 'TRASHED' AND "siteId" = $2
       ${type === 'POST' ? `AND "postType" = 'post'` : ''}
       ${canDeleteOthers ? '' : 'AND "authorId" = $3'}
       LIMIT 500`,
      canDeleteOthers ? [type, currentSiteId()] : [type, currentSiteId(), user.sub],
    );
    let deleted = 0;
    let skipped = 0;
    for (const row of rows) {
      try {
        await this.remove(row.id, user, true);
        deleted += 1;
      } catch (error) {
        if (error instanceof ForbiddenException || error instanceof NotFoundException) skipped += 1;
        else throw error;
      }
    }
    return { deleted, skipped };
  }

  async findAll(query: QueryContentDto, publicOnly = false, viewer?: ContentViewer) {
    // A non-public list without a viewer is never unscoped: fall back to public.
    if (!publicOnly && !viewer) publicOnly = true;
    if (query.search) {
      const filteredSearch = await this.hooks.applyFilters('search.query', query.search, {
        siteId: currentSiteId(),
        publicOnly,
      });
      if (typeof filteredSearch === 'string') query = { ...query, search: filteredSearch.slice(0, 200) };
    }
    const shaped = publicOnly ? await this.shapePublicQuery(query) : query;
    if (publicOnly) {
      // No private-meta oracle / tax probing on public routes.
      shaped.metaKey = undefined;
      shaped.metaValue = undefined;
      shaped.metaCompare = undefined;
      shaped.metaQuery = undefined;
      shaped.taxQuery = undefined;
      shaped.authorId = query.authorId;
      shaped.format = query.format;
      shaped.visibility = undefined;
      shaped.status = undefined;
    }
    const filtered = await this.hooks.applyFilters('content.query', this.toQueryInput(shaped, publicOnly));
    const request = filtered && typeof filtered === 'object' ? (filtered as ContentQueryInput) : this.toQueryInput(shaped, publicOnly);
    if (publicOnly) {
      request.publicOnly = true;
      request.meta = undefined;
      request.tax = undefined;
      request.viewer = undefined;
    } else {
      request.viewer = viewer;
    }
    request.siteId = currentSiteId();
    let built;
    try {
      built = buildContentQuery(request);
    } catch (error) {
      if (error instanceof ContentQueryError) throw new BadRequestException(error.message);
      throw error;
    }
    const { where, params, order, page, perPage } = built;
    const limit = params.length + 1;
    const offset = params.length + 2;
    const [rows, totalRow] = await Promise.all([
      this.db.query<ContentRow>(
        `SELECT ${CONTENT_COLUMNS},
                json_build_object('id', u.id, 'name', u.name, 'avatarUrl', u."avatarUrl", 'slug', u.slug) AS author
         FROM contents c
         JOIN users u ON u.id = c."authorId"
         ${where}
         ${order}
         LIMIT $${limit} OFFSET $${offset}`,
        [...params, perPage, (page - 1) * perPage],
      ),
      this.db.one<{ count: number }>(
        `SELECT count(*)::int AS count FROM contents c ${where}`,
        params,
      ),
    ]);
    let items = await this.hydrate(rows, publicOnly);
    if (publicOnly) {
      const settings = await this.settings.getAll();
      items = await Promise.all(
        items.map(async (item) => this.decoratePublic(redactPasswordContent(item, false), settings)),
      );
    } else if (viewer) {
      items = items.map((item) =>
        needsBodyRedaction(viewer, item) ? { ...item, blocks: [], passwordRequired: true } : item,
      ) as typeof items;
    }
    let total = totalRow?.count ?? 0;
    if (publicOnly) {
      await this.hooks.doAction('content.loop_start', { query: request, count: items.length });
      const filteredItems = await this.hooks.applyFilters('content.results', items, { query: request });
      if (Array.isArray(filteredItems)) items = filteredItems as typeof items;
      await this.hooks.doAction('content.loop_end', { query: request, count: items.length });
      const filteredTotal = await this.hooks.applyFilters('content.found_count', total, { query: request });
      if (typeof filteredTotal === 'number' && Number.isFinite(filteredTotal)) {
        total = Math.max(0, Math.trunc(filteredTotal));
      }
    }
    return { items, total, page, perPage, totalPages: Math.ceil(total / perPage) };
  }

  async findBySlug(slug: string, publicOnly = false, unlock?: string | string[], viewer?: ContentViewer) {
    const content = await this.findRow('slug', slug, publicOnly);
    if (!content) throw new NotFoundException('Content not found');
    if (publicOnly) return this.presentPublic(content, unlock);
    if (viewer && !canReadInLibrary(viewer, content)) throw new NotFoundException('Content not found');
    if (viewer && needsBodyRedaction(viewer, content)) {
      return { ...content, blocks: [], passwordRequired: true };
    }
    return content;
  }

  async findOne(id: string, publicOnly = false, unlock?: string | string[], viewer?: ContentViewer) {
    const content = await this.findRow('id', id, publicOnly);
    if (!content) throw new NotFoundException('Content not found');
    if (publicOnly) return this.presentPublic(content, unlock);
    if (viewer && !canReadInLibrary(viewer, content)) throw new NotFoundException('Content not found');
    const redacted =
      viewer && needsBodyRedaction(viewer, content)
        ? { ...content, blocks: [], passwordRequired: true }
        : content;
    return {
      ...redacted,
      meta: viewer && !canReadFull(viewer, content) ? [] : await this.listMeta(id),
      lock: await this.currentLock(id),
    };
  }

  async acquireLock(id: string, user: JwtPayload) {
    const existing = await this.findRow('id', id);
    if (!existing) throw new NotFoundException('Content not found');
    await this.assertCanEdit(user, existing);
    const now = new Date();
    const held = await this.currentLock(id);
    if (lockIsHeld(held, user.sub, now) && !await this.caps.allows(user.sub, 'edit_others_posts')) {
      throw new ConflictException('Someone else is editing this');
    }
    const expiresAt = lockUntil(now);
    await this.db.query(
      `INSERT INTO content_locks ("contentId", "userId", "expiresAt")
       VALUES ($1, $2, $3)
       ON CONFLICT ("contentId") DO UPDATE SET "userId" = EXCLUDED."userId", "expiresAt" = EXCLUDED."expiresAt"`,
      [id, user.sub, expiresAt],
    );
    return { userId: user.sub, expiresAt };
  }

  async releaseLock(id: string, user: JwtPayload) {
    const existing = await this.findRow('id', id);
    if (!existing) throw new NotFoundException('Content not found');
    await this.assertCanEdit(user, existing);
    await this.db.query(
      `DELETE FROM content_locks WHERE "contentId" = $1 AND ("userId" = $2 OR $3::boolean)`,
      [id, user.sub, await this.caps.allows(user.sub, 'edit_others_posts')],
    );
    return { released: true };
  }

  async unlock(slug: string, password: string) {
    const content = await this.findRow('slug', slug);
    if (!content || content.status !== 'PUBLISHED' || content.visibility !== 'PASSWORD') {
      throw new NotFoundException('Content not found');
    }
    const hash = await this.passwordHashOf(content.id);
    if (!hash || !(await bcrypt.compare(password, hash))) {
      throw new UnauthorizedException('Incorrect password');
    }
    return { token: signUnlock(this.unlockSecret, content.slug), slug: content.slug };
  }

  async create(dto: CreateContentDto, user: JwtPayload) {
    dto = await this.beforeWrite('content.before_create', dto, user);
    if (!dto.title?.trim()) {
      const title = await this.hooks.applyFilters('default_title', '', { type: dto.type ?? 'POST', postType: dto.postType });
      if (typeof title === 'string' && title.trim()) dto = { ...dto, title: title.slice(0, 300) };
    }
    if (dto.excerpt === undefined) {
      const excerpt = await this.hooks.applyFilters('default_excerpt', '', { type: dto.type ?? 'POST', postType: dto.postType });
      if (typeof excerpt === 'string' && excerpt) dto = { ...dto, excerpt: excerpt.slice(0, 2000) };
    }
    if (!dto.blocks?.length) {
      const blocks = await this.hooks.applyFilters('default_content', [], { type: dto.type ?? 'POST', postType: dto.postType });
      if (Array.isArray(blocks) && blocks.length) dto = { ...dto, blocks };
    }
    const resolved = await this.resolvedPostType(dto.type ?? 'POST', dto.postType);
    const type = resolved.type;
    await this.assertCanCreate(user, type, resolved.postType);
    const scheduled = normalizeSchedule(dto.status ?? 'DRAFT', dto.scheduledAt);
    const status = scheduled.status;
    await this.assertCanSetStatus(user, status, type, undefined, resolved.postType);
    if (status === 'SCHEDULED' && !scheduled.scheduledAt) {
      throw new BadRequestException('scheduledAt is required to schedule');
    }
    const visibility = dto.visibility ?? 'PUBLIC';
    if (visibility === 'PASSWORD' && !dto.password) {
      throw new BadRequestException('A password is required for password-protected content');
    }
    this.assertSeoSize(dto.seo);
    const translationGroup = await this.assertTranslationGroup(dto.translationGroup, user);
    const passwordHash = await this.passwordForWrite(visibility, dto.password, null);
    const blocks = await this.filterBlocks(dto.blocks ?? [], user);
    await this.assertNotEmpty(dto.title, blocks, dto);
    const fields = await this.validatedFields(dto.fields, resolved.postType, user);
    const categoryIds = await this.categoriesFor(type, dto.categoryIds, true);
    const authorId = await this.validatedAuthorId(dto.authorId, user, type, user.sub);
    const format = await this.formatForCreate(dto.format, type);
    const parentId = await this.validatedParentId(dto.parentId, type, null);
    const pageTemplate = this.validatedPageTemplate(dto.pageTemplate);
    const id = newId();
    // Slug allocation races another create: retry with the next suffix
    // instead of surfacing a spurious 409. Terms/fields are written inside
    // the same transaction, so a bad term/field cannot leave saved content.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const slug = await this.uniqueSlug(dto.slug || dto.title);
      try {
        await this.db.tx(async (sql) => {
          await sql.query(
            `INSERT INTO contents (
               id, type, "postType", locale, "translationGroup", status, visibility, sticky, "commentStatus", title, slug, excerpt,
               blocks, seo, "coverImage", "passwordHash", "publishedAt", "scheduledAt",
               "authorId", "updatedAt", "siteId", "parentId", "menuOrder", "pageTemplate", format
             ) VALUES (
               $1, $2::"ContentType", $3, $4, $5, $6::"ContentStatus", $7, $8, $9, $10, $11, $12,
               $13::jsonb, $14::jsonb, $15, $16, $17, $18, $19, now(), $20, $21, $22, $23, $24
             )`,
            [
              id,
              type,
              resolved.postType,
              (dto.locale || 'en').toLowerCase(),
              translationGroup,
              status,
              visibility,
              dto.sticky ?? false,
              dto.commentStatus ?? 'open',
              dto.title,
              slug,
              dto.excerpt ?? null,
              JSON.stringify(blocks),
              JSON.stringify(dto.seo ?? {}),
              dto.coverImage ?? null,
              passwordHash,
              status === 'PUBLISHED' ? (scheduled.scheduledAt ?? new Date()) : null,
              scheduled.scheduledAt,
              authorId,
              currentSiteId(),
              parentId,
              dto.menuOrder ?? 0,
              pageTemplate,
              format,
            ],
          );
          await this.linkTerms(sql, id, categoryIds, dto.tagIds, false);
          if (dto.termIds) await this.modeling.replaceContentTermsInTx(sql, id, dto.termIds);
          await this.writeFieldsInTx(sql, id, fields);
        });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (!isUniqueViolation(error)) throw error;
      }
    }
    if (lastError) throw new ConflictException('Slug already in use');
    const content = await this.findOne(id);
    bumpPublicCacheVersion();
    await this.hooks.doAction('content.created', content);
    await this.hooks.doAction('save_post', content);
    await this.emitTransition(content, null, status);
    if (dto.sticky) await this.hooks.doAction('content.stuck', { contentId: id });
    if (status === 'PUBLISHED') await this.hooks.doAction('content.published', content);
    return content;
  }

  async update(id: string, dto: UpdateContentDto, user: JwtPayload) {
    const existing = await this.findOne(id);
    await this.assertCanEdit(user, existing);
    if (dto.type === 'PAGE' || existing.type === 'PAGE') {
      if (!await this.caps.allows(user.sub, 'edit_pages')) {
        throw new ForbiddenException('Only editors and admins can edit pages');
      }
    }
    // Edit lock is enforced, not advisory (editors may override).
    const held = await this.currentLock(id);
    if (lockIsHeld(held, user.sub, new Date()) && !await this.caps.allows(user.sub, 'edit_others_posts')) {
      throw new ConflictException('Someone else is editing this');
    }
    dto = await this.beforeWrite('content.before_update', dto, user, existing);
    const structuralChange =
      (dto.type != null && dto.type !== existing.type) ||
      (dto.postType != null && dto.postType !== existing.postType) ||
      (dto.locale != null && dto.locale.toLowerCase() !== existing.locale) ||
      (dto.translationGroup !== undefined && (dto.translationGroup || null) !== existing.translationGroup);
    if (structuralChange && !await this.caps.allows(user.sub, 'edit_others_posts')) {
      throw new ForbiddenException('Only editors and admins can change type, post type, locale, or translation group');
    }
    const nextAuthorId =
      dto.authorId !== undefined && dto.authorId !== existing.authorId
        ? await this.validatedAuthorId(dto.authorId, user, dto.type ?? existing.type, existing.authorId)
        : undefined;
    const translationGroup =
      dto.translationGroup !== undefined
        ? await this.assertTranslationGroup(dto.translationGroup ?? undefined, user, id)
        : undefined;
    const nextStatusRaw = dto.status ?? existing.status;
    if (dto.status) await this.assertCanSetStatus(user, dto.status, dto.type ?? existing.type, existing.status, existing.postType);
    const scheduled = normalizeSchedule(
      nextStatusRaw,
      dto.scheduledAt ?? (existing.scheduledAt ? new Date(existing.scheduledAt) : null),
    );
    const nextStatus = scheduled.status;
    if (nextStatus === 'SCHEDULED' && !scheduled.scheduledAt) {
      throw new BadRequestException('scheduledAt is required to schedule');
    }
    if (nextStatus !== nextStatusRaw) {
      await this.assertCanSetStatus(user, nextStatus, dto.type ?? existing.type, existing.status, existing.postType);
    }
    const nextVisibility = dto.visibility ?? existing.visibility;
    const currentHash = await this.passwordHashOf(id);
    const passwordHash = await this.passwordForWrite(nextVisibility, dto.password, currentHash);
    if (nextVisibility === 'PASSWORD' && !dto.password && !currentHash) {
      throw new BadRequestException('A password is required for password-protected content');
    }
    this.assertSeoSize(dto.seo);
    const becomingPublished = nextStatus === 'PUBLISHED' && existing.status !== 'PUBLISHED';
    const resolvedPostType =
      dto.postType != null
        ? (await this.resolvedPostType(dto.type ?? existing.type, dto.postType)).postType
        : existing.postType;
    const fields = await this.validatedFields(dto.fields, resolvedPostType, user);
    const categoryIds = await this.categoriesFor(
      dto.type ?? existing.type,
      dto.categoryIds,
      dto.categoryIds !== undefined,
    );
    const blocks = dto.blocks !== undefined ? await this.filterBlocks(dto.blocks, user, id) : undefined;
    await this.assertNotEmpty(dto.title ?? existing.title, blocks ?? existing.blocks, dto);
    const nextParentId =
      dto.parentId !== undefined
        ? await this.validatedParentId(dto.parentId, dto.type ?? existing.type, id)
        : undefined;
    const nextPageTemplate =
      dto.pageTemplate !== undefined ? this.validatedPageTemplate(dto.pageTemplate) : undefined;

    let lastError: unknown = null;
    const purgedRevisionIds: string[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await this.db.tx(async (sql) => {
          await sql.query(
            `INSERT INTO revisions (id, "contentId", title, blocks, "authorId")
             VALUES ($1, $2, $3, $4::jsonb, $5)`,
            [newId(), id, existing.title, JSON.stringify(existing.blocks ?? []), user.sub],
          );
          // Keep the newest 20 revisions; history must not grow unbounded.
          const purged = await sql.query<{ id: string }>(
            `DELETE FROM revisions WHERE "contentId" = $1 AND id NOT IN (
               SELECT id FROM revisions WHERE "contentId" = $1 ORDER BY "createdAt" DESC LIMIT 20
             ) RETURNING id`,
            [id],
          );
          purgedRevisionIds.push(...purged.map((row) => row.id));

          const sets: string[] = [];
          const params: unknown[] = [];
          const add = (column: string, value: unknown, cast = '') => {
            params.push(value);
            sets.push(`${column} = $${params.length}${cast}`);
          };
          if (dto.title != null) add('title', dto.title);
          let nextSlug: string | null = null;
          if (dto.slug) {
            nextSlug = await this.uniqueSlug(dto.slug, id, sql);
            add('slug', nextSlug);
          }
          if (dto.type != null) add('type', dto.type, '::"ContentType"');
          if (dto.postType != null) add('"postType"', resolvedPostType);
          if (dto.locale != null) add('locale', dto.locale.toLowerCase());
          if (dto.translationGroup !== undefined) add('"translationGroup"', translationGroup);
          if (dto.status != null || nextStatus !== existing.status) add('status', nextStatus, '::"ContentStatus"');
          if (dto.visibility != null) add('visibility', dto.visibility);
          if (dto.sticky != null) add('sticky', dto.sticky);
          if (dto.commentStatus != null) add('"commentStatus"', dto.commentStatus);
          if (nextParentId !== undefined) add('"parentId"', nextParentId);
          if (dto.menuOrder != null) add('"menuOrder"', dto.menuOrder);
          if (nextPageTemplate !== undefined) add('"pageTemplate"', nextPageTemplate);
          if (dto.format !== undefined) add('format', normalizePostFormat(dto.format));
          if (nextAuthorId !== undefined) add('"authorId"', nextAuthorId);
          if (dto.excerpt != null) add('excerpt', dto.excerpt);
          if (blocks !== undefined) add('blocks', JSON.stringify(blocks), '::jsonb');
          if (dto.seo !== undefined) add('seo', JSON.stringify(dto.seo), '::jsonb');
          if (dto.coverImage != null) add('"coverImage"', dto.coverImage);
          if (nextVisibility !== 'PASSWORD') add('"passwordHash"', null);
          else if (dto.password) add('"passwordHash"', passwordHash);
          if (becomingPublished) add('"publishedAt"', scheduled.scheduledAt ?? new Date());
          if (dto.scheduledAt || nextStatus !== nextStatusRaw) add('"scheduledAt"', scheduled.scheduledAt);
          sets.push('"updatedAt" = now()');
          params.push(id, currentSiteId());
          await sql.query(
            `UPDATE contents SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND "siteId" = $${params.length}`,
            params,
          );
          // Published slug change keeps the old URL working via a redirect.
          if (nextSlug && nextSlug !== existing.slug && existing.status === 'PUBLISHED') {
            await sql.query(
              `INSERT INTO redirects (id, "fromPath", "toPath", "statusCode")
               VALUES ($1, $2, $3, 301)
               ON CONFLICT ("fromPath") DO UPDATE SET "toPath" = EXCLUDED."toPath"`,
              [newId(), `/${existing.slug}`, `/${nextSlug}`],
            );
          }
          await sql.query(
            'DELETE FROM autosaves WHERE "contentId" = $1 AND "authorId" = $2',
            [id, user.sub],
          );
          await this.linkTerms(sql, id, categoryIds, dto.tagIds, true);
          if (dto.termIds) await this.modeling.replaceContentTermsInTx(sql, id, dto.termIds);
          await this.writeFieldsInTx(sql, id, fields);
        });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (!isUniqueViolation(error)) throw error;
      }
    }
    if (lastError) throw new ConflictException('Slug already in use');

    const content = await this.findOne(id);
    bumpPublicCacheVersion();
    await this.hooks.doAction('content.updated', content);
    await this.hooks.doAction('save_post', content);
    for (const revisionId of purgedRevisionIds) {
      await this.hooks.doAction('content.revision_deleted', { contentId: id, revisionId });
    }
    if (existing.status !== nextStatus) await this.emitTransition(content, existing.status, nextStatus);
    if (existing.status === 'TRASHED' && nextStatus !== 'TRASHED') {
      await this.hooks.doAction('content.untrashed', { content: this.hookSummary(content) });
    }
    if (dto.sticky != null && dto.sticky !== existing.sticky) {
      await this.hooks.doAction(dto.sticky ? 'content.stuck' : 'content.unstuck', { contentId: id });
    }
    if (becomingPublished) await this.hooks.doAction('content.published', content);
    return content;
  }

  /**
   * WordPress trash semantics: first delete trashes, deleting trashed
   * content (or force=true from empty-trash) removes it permanently.
   */
  async remove(id: string, user: JwtPayload, force = false) {
    const existing = await this.findOne(id);
    await this.assertCanDelete(user, existing);
    if (!force && existing.status !== 'TRASHED') {
      await this.db.query(
        `UPDATE contents SET status = 'TRASHED', "updatedAt" = now() WHERE id = $1 AND "siteId" = $2`,
        [id, currentSiteId()],
      );
      const trashed = { id, type: existing.type, status: 'TRASHED', title: existing.title, slug: existing.slug };
      bumpPublicCacheVersion();
      await this.hooks.doAction('content.trashed', trashed);
      await this.emitTransition(trashed, existing.status, 'TRASHED');
      return { id, trashed: true };
    }
    const removed = await this.db.one(
      `DELETE FROM contents WHERE id = $1 AND "siteId" = $2
       RETURNING id, type, status, title, slug`,
      [id, currentSiteId()],
    );
    if (!removed) throw new NotFoundException('Content not found');
    bumpPublicCacheVersion();
    await this.hooks.doAction('content.deleted', removed);
    await this.hooks.doAction('delete_post', removed);
    return { id, deleted: true };
  }

  async revisions(contentId: string, viewer?: ContentViewer) {
    const existing = await this.findRow('id', contentId);
    if (!existing) throw new NotFoundException('Content not found');
    if (viewer && !canReadFull(viewer, existing)) throw new NotFoundException('Content not found');
    return this.db.query(
      `SELECT r.id, r."contentId", r.title, r.blocks, r."authorId", r."createdAt",
              json_build_object('id', u.id, 'name', u.name, 'slug', u.slug) AS author
       FROM revisions r
       JOIN users u ON u.id = r."authorId"
       WHERE r."contentId" = $1
       ORDER BY r."createdAt" DESC
       LIMIT 20`,
      [contentId],
    );
  }

  async restoreRevision(contentId: string, revisionId: string, user: JwtPayload) {
    const existing = await this.findOne(contentId);
    await this.assertCanEdit(user, existing);
    const revision = await this.db.one<{ title: string; blocks: unknown }>(
      `SELECT title, blocks FROM revisions WHERE id = $1 AND "contentId" = $2`,
      [revisionId, contentId],
    );
    if (!revision) throw new NotFoundException('Revision not found');
    const blocks = Array.isArray(revision.blocks) ? revision.blocks : [];
    const sameTitle = existing.title === revision.title;
    const sameBlocks = JSON.stringify(existing.blocks ?? []) === JSON.stringify(blocks);
    if (sameTitle && sameBlocks) return existing;
    const restored = await this.update(contentId, { title: revision.title, blocks }, user);
    await this.hooks.doAction('content.revision_restored', {
      contentId,
      revisionId,
      userId: user.sub,
    });
    return restored;
  }

  async getAutosave(contentId: string, user: JwtPayload) {
    const existing = await this.findRow('id', contentId);
    if (!existing) throw new NotFoundException('Content not found');
    await this.assertCanEdit(user, existing);
    return this.db.one(
      `SELECT id, "contentId", title, blocks, excerpt, "updatedAt"
       FROM autosaves
       WHERE "contentId" = $1 AND "authorId" = $2`,
      [contentId, user.sub],
    );
  }

  async autosave(contentId: string, dto: AutosaveDto, user: JwtPayload) {
    const existing = await this.findOne(contentId);
    await this.assertCanEdit(user, existing);
    const blocks = await this.filterBlocks(dto.blocks, user, contentId);
    await this.db.query(
      `INSERT INTO autosaves (id, "contentId", "authorId", title, blocks, excerpt, "updatedAt")
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, now())
       ON CONFLICT ("contentId", "authorId") DO UPDATE
       SET title = EXCLUDED.title, blocks = EXCLUDED.blocks, excerpt = EXCLUDED.excerpt, "updatedAt" = now()`,
      [newId(), contentId, user.sub, dto.title, JSON.stringify(blocks), dto.excerpt ?? null],
    );
    const saved = await this.getAutosave(contentId, user);
    await this.hooks.doAction('content.autosave_created', { contentId, userId: user.sub });
    return saved;
  }

  async listMeta(contentId: string, viewer?: ContentViewer) {
    if (viewer) {
      const existing = await this.findRow('id', contentId);
      if (!existing || !canReadFull(viewer, existing)) throw new NotFoundException('Content not found');
    }
    return this.db.query<{ id: string; key: string; value: unknown }>(
      `SELECT id, "metaKey" AS key, "metaValue" AS value
       FROM content_meta
       WHERE "contentId" = $1
       ORDER BY "metaKey" ASC
       LIMIT 200`,
      [contentId],
    );
  }

  async upsertMeta(contentId: string, key: string, value: unknown, user: JwtPayload) {
    const existing = await this.findOne(contentId);
    await this.assertCanEdit(user, existing);
    if (!META_KEY.test(key)) {
      throw new BadRequestException('Meta keys must start with a letter and use letters, numbers, or underscores');
    }
    if (!canWriteMetaKey(key, await this.caps.allows(user.sub, 'edit_others_posts'))) {
      throw new ForbiddenException('That meta key is reserved');
    }
    const json = JSON.stringify(value ?? null);
    if (json.length > 10_000) throw new BadRequestException('Meta value is too large');
    const prior = await this.db.one('SELECT id FROM content_meta WHERE "contentId" = $1 AND "metaKey" = $2', [contentId, key]);
    await this.db.query(
      `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), contentId, key, json],
    );
    bumpPublicCacheVersion();
    // Key only: meta values may be sensitive and never ride the hook.
    await this.hooks.doAction(prior ? 'content.meta_updated' : 'content.meta_added', { contentId, key });
    return this.listMeta(contentId);
  }

  async deleteMeta(contentId: string, key: string, user: JwtPayload) {
    const existing = await this.findOne(contentId);
    await this.assertCanEdit(user, existing);
    if (!canWriteMetaKey(key, await this.caps.allows(user.sub, 'edit_others_posts'))) {
      throw new ForbiddenException('That meta key is reserved');
    }
    const removed = await this.db.one(
      'DELETE FROM content_meta WHERE "contentId" = $1 AND "metaKey" = $2 RETURNING id',
      [contentId, key],
    );
    bumpPublicCacheVersion();
    if (removed) await this.hooks.doAction('content.meta_deleted', { contentId, key });
    return this.listMeta(contentId);
  }

  async publishDue() {
    const rows = await this.db.query<{ id: string; siteId: string }>(
      `UPDATE contents
       SET status = 'PUBLISHED',
           "publishedAt" = "scheduledAt",
           "updatedAt" = now()
       WHERE status = 'SCHEDULED'
         AND "scheduledAt" IS NOT NULL
         AND "scheduledAt" <= now()
       RETURNING id, "siteId"`,
    );
    for (const row of rows) bumpPublicCacheVersion(row.siteId);
    for (const row of rows) {
      try {
        await runWithSite(row.siteId, async () => {
          const content = await this.findOne(row.id);
          await this.emitTransition(content, 'SCHEDULED', 'PUBLISHED');
          await this.hooks.doAction('content.published', content);
        });
      } catch (error) {
        this.logger.error(`publishDue hook failed for ${row.id}: ${String(error)}`);
      }
    }
    return rows.length;
  }

  async purgeStale() {
    // Bounded batches; a site can opt out with site_options purgeTrash=false.
    const trashed = await this.db.query(
      `DELETE FROM contents WHERE id IN (
         SELECT c.id FROM contents c
         WHERE c.status = 'TRASHED' AND c."updatedAt" < now() - interval '30 days'
           AND NOT EXISTS (
             SELECT 1 FROM site_options so
             WHERE so."siteId" = c."siteId" AND so.key = 'purgeTrash' AND so.value = 'false'::jsonb
           )
         LIMIT 500
       ) RETURNING id`,
    ).catch(async (error) => {
      if (!isUndefinedTable(error)) throw error;
      return this.db.query(
        `DELETE FROM contents WHERE id IN (
           SELECT id FROM contents WHERE status = 'TRASHED' AND "updatedAt" < now() - interval '30 days' LIMIT 500
         ) RETURNING id`,
      );
    });
    const autosaves = await this.db.query(
      `DELETE FROM autosaves WHERE id IN (
         SELECT id FROM autosaves WHERE "updatedAt" < now() - interval '7 days' LIMIT 500
       ) RETURNING id`,
    );
    return { trashed: trashed.length, autosaves: autosaves.length };
  }

  private async presentPublic(
    content: Awaited<ReturnType<ContentService['hydrate']>>[number],
    unlock?: string | string[],
  ) {
    if (content.status !== 'PUBLISHED' || content.visibility === 'PRIVATE') {
      throw new NotFoundException('Content not found');
    }
    if (content.postType !== 'post' && content.postType !== 'page') {
      const row = await this.db.one<{ public: boolean }>(
        'SELECT public FROM post_types WHERE slug = $1',
        [content.postType],
      );
      if (!row?.public) throw new NotFoundException('Content not found');
    }
    await this.hooks.doAction('template_redirect', {
      id: content.id,
      slug: content.slug,
      type: content.type,
      postType: content.postType,
    });
    const unlocked =
      content.visibility === 'PASSWORD' &&
      verifyUnlock(this.unlockSecret, unlock, content.slug);
    return this.decoratePublic(redactPasswordContent(content, unlocked));
  }

  /** Public query fields a filter may change. SQL is still built by core. */
  private async shapePublicQuery(query: QueryContentDto): Promise<QueryContentDto> {
    const next = await this.hooks.applyFilters('pre_get_posts', {
      type: query.type,
      search: query.search,
      category: query.category,
      tag: query.tag,
      page: query.page,
      perPage: query.perPage,
    });
    if (!next || typeof next !== 'object') return query;
    const record = next as Record<string, unknown>;
    const text = (key: string, max = 200) => {
      const value = record[key];
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim().slice(0, max);
      return trimmed || undefined;
    };
    const type = text('type', 16);
    return {
      ...query,
      type: type === 'POST' || type === 'PAGE' ? type : query.type,
      search: text('search') ?? query.search,
      category: text('category', 80) ?? query.category,
      tag: text('tag', 80) ?? query.tag,
      page: text('page', 8) ?? query.page,
      perPage: text('perPage', 4) ?? query.perPage,
    };
  }

  private async decoratePublic<T extends { title: string; excerpt: string | null; blocks: unknown }>(view: T, settings?: Record<string, unknown>) {
    const withPatterns = await this.modeling.expandSyncedPatterns(Array.isArray(view.blocks) ? view.blocks : []);
    const withPlugins = await this.registry.expandBlocks(withPatterns);
    // Dynamic blocks expand last, after patterns and plugin blocks,
    // with this content as their post context.
    const source = view as unknown as {
      id?: string;
      slug?: string;
      coverImage?: string | null;
      publishedAt?: string | Date | null;
      author?: { name?: string } | string | null;
    };
    const expanded = this.dynamicBlocks
      ? await this.dynamicBlocks.expand(withPlugins, {
          id: source.id,
          title: view.title,
          slug: source.slug,
          excerpt: view.excerpt,
          coverImage: source.coverImage,
          publishedAt: source.publishedAt,
          author: source.author,
          // Body context so a postContent block (in the body or a
          // template bound to this post) renders the current post.
          // withPlugins derives from the (possibly password-redacted)
          // view blocks, so locked content never leaks through it.
          blocks: withPlugins,
        })
      : withPlugins;
    const filteredRaw = await this.hooks.applyFilters('content.public', { ...view, blocks: expanded });
    const filtered =
      filteredRaw && typeof filteredRaw === 'object'
        ? filteredRaw
        : { ...view, blocks: expanded };
    let title = await this.hooks.applyFilters('the_title', filtered.title, filtered);
    const visibility = (filtered as { visibility?: unknown }).visibility;
    if (visibility === 'PASSWORD' || visibility === 'PRIVATE') {
      const hook = visibility === 'PASSWORD' ? 'protected_title_format' : 'private_title_format';
      const fallback = visibility === 'PASSWORD' ? 'Protected: %s' : 'Private: %s';
      const format = await this.hooks.applyFilters(hook, fallback, filtered);
      if (typeof format === 'string' && format.includes('%s') && typeof title === 'string') {
        title = format.slice(0, 200).replace('%s', title);
      }
    }
    let excerptValue = filtered.excerpt ?? '';
    if (!excerptValue) {
      const generated = plainTextFromBlocks(Array.isArray(filtered.blocks) ? filtered.blocks : [])
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 55)
        .join(' ');
      const filteredGenerated = await this.hooks.applyFilters('excerpt.generated', generated, filtered);
      if (typeof filteredGenerated === 'string') excerptValue = filteredGenerated.slice(0, 2000);
    }
    const excerpt = await this.hooks.applyFilters('the_excerpt', excerptValue, filtered);
    const blocks = await this.hooks.applyFilters('the_content', filtered.blocks, filtered);
    const templateSource = filtered as unknown as { templates?: unknown };
    const incomingTemplates = Array.isArray(templateSource.templates)
      ? templateSource.templates.filter((item): item is string => typeof item === 'string')
      : undefined;
    const templated = incomingTemplates
      ? await this.hooks.applyFilters('template_include', incomingTemplates, filtered)
      : incomingTemplates;
    const templates = Array.isArray(templated)
      ? templated.filter((item): item is string => typeof item === 'string' && /^[a-z0-9-]{1,80}$/.test(item)).slice(0, 12)
      : incomingTemplates;
    const stickyFiltered = await this.hooks.applyFilters(
      'is_sticky',
      Boolean((filtered as { sticky?: unknown }).sticky),
      filtered,
    );
    const authorRecord = (filtered as { author?: unknown }).author;
    let authorOut: unknown = authorRecord;
    if (authorRecord && typeof authorRecord === 'object') {
      const authorName = await this.hooks.applyFilters(
        'the_author',
        String((authorRecord as { name?: unknown }).name ?? ''),
        filtered,
      );
      if (typeof authorName === 'string' && authorName) {
        authorOut = { ...(authorRecord as Record<string, unknown>), name: authorName.slice(0, 200) };
      }
    }
    const formatClass = postFormatClass((filtered as { format?: unknown }).format);
    const filteredRecord = filtered as {
      id?: unknown;
      slug?: unknown;
      type?: unknown;
      postType?: unknown;
      status?: unknown;
    };
    const defaultPostClasses = [
      'post',
      typeof filteredRecord.postType === 'string'
        ? `type-${filteredRecord.postType.toLowerCase()}`
        : '',
      typeof filteredRecord.status === 'string'
        ? `status-${filteredRecord.status.toLowerCase()}`
        : '',
      formatClass,
      stickyFiltered === true ? 'sticky' : '',
    ].filter(Boolean);
    const postClasses = validateClassList(
      await this.hooks.applyFilters('post_class', defaultPostClasses, {
        content: {
          id: typeof filteredRecord.id === 'string' ? filteredRecord.id : null,
          slug: typeof filteredRecord.slug === 'string' ? filteredRecord.slug : null,
          type: typeof filteredRecord.type === 'string' ? filteredRecord.type : null,
          postType:
            typeof filteredRecord.postType === 'string' ? filteredRecord.postType : null,
        },
      }),
      defaultPostClasses,
    );
    const viewOut = {
      ...filtered,
      ...(typeof stickyFiltered === 'boolean' ? { sticky: stickyFiltered } : {}),
      ...(authorOut !== undefined ? { author: authorOut } : {}),
      format: normalizePostFormat((filtered as { format?: unknown }).format),
      formatClass,
      postClasses,
      ...(templates ? { templates } : {}),
      title: typeof title === 'string' ? title : filtered.title,
      excerpt: typeof excerpt === 'string' ? excerpt : filtered.excerpt,
      blocks: Array.isArray(blocks) ? blocks : filtered.blocks,
    };
    const seoHead = await this.seoHead(viewOut as Parameters<ContentService['seoHead']>[0], settings);
    const documentTitle = await this.hooks.applyFilters('document_title', seoHead.title, viewOut);
    return {
      ...viewOut,
      seoHead: { ...seoHead, title: typeof documentTitle === 'string' ? documentTitle : seoHead.title },
    };
  }

  /** Hook payload summary: never blocks, password, or other private body data. */
  private hookSummary(content: Record<string, unknown>) {
    return {
      id: content.id,
      type: content.type,
      postType: content.postType,
      status: content.status,
      visibility: content.visibility,
      slug: content.slug,
      title: content.title,
      authorId: content.authorId,
      sticky: content.sticky,
    };
  }

  private async emitTransition(
    content: Record<string, unknown>,
    oldStatus: string | null,
    newStatus: string,
  ) {
    const payload = { content: this.hookSummary(content), oldStatus, newStatus };
    await this.hooks.doAction('transition_post_status', payload);
    await this.hooks.doAction('content.status_transition', payload);
  }

  private async filterPermalink(hook: string, url: string, content: unknown) {
    const filtered = await this.hooks.applyFilters(hook, url, content);
    if (
      typeof filtered === 'string' &&
      filtered.startsWith('/') &&
      !filtered.startsWith('//') &&
      !filtered.includes('\\') &&
      !/[\u0000-\u001f\u007f]/.test(filtered) &&
      filtered.length <= 500
    ) {
      return filtered;
    }
    return url;
  }

  /**
   * content.before_create / content.before_update: a filter may veto
   * (return false) or adjust a small allowlist of fields. The payload
   * never carries the post password, and status/visibility/author/type
   * cannot be changed by a plugin through this hook.
   */
  private async beforeWrite<T extends CreateContentDto | UpdateContentDto>(
    hook: string,
    dto: T,
    user: JwtPayload,
    existing?: Record<string, unknown>,
  ): Promise<T> {
    const { password: _password, ...safe } = dto as unknown as Record<string, unknown>;
    const result = await this.hooks.applyFilters<unknown>(hook, safe, {
      userId: user.sub,
      ...(existing ? { id: existing.id, content: this.hookSummary(existing) } : {}),
    });
    if (result === false) throw new ForbiddenException('Blocked by a plugin filter');
    if (!result || typeof result !== 'object') return dto;
    const next = { ...dto } as unknown as Record<string, unknown>;
    const record = result as Record<string, unknown>;
    for (const key of ['title', 'excerpt', 'slug', 'commentStatus', 'coverImage', 'format']) {
      if (typeof record[key] === 'string') next[key] = (record[key] as string).slice(0, 2000);
    }
    if (typeof record.sticky === 'boolean') next.sticky = record.sticky;
    if (typeof record.menuOrder === 'number' && Number.isFinite(record.menuOrder)) {
      next.menuOrder = Math.trunc(record.menuOrder);
    }
    return next as T;
  }

  private async assertNotEmpty(title: string | undefined, blocks: unknown, dto: unknown) {
    const empty = !title?.trim() && (!Array.isArray(blocks) || blocks.length === 0);
    void dto;
    const verdict = await this.hooks.applyFilters('content.empty_check', empty, { title: title ?? null });
    if (verdict === true) throw new BadRequestException('Content is empty');
  }

  private async filterBlocks(blocks: unknown[], user: JwtPayload, id?: string) {
    const filtered = await this.hooks.applyFilters('content.blocks', blocks, {
      id,
      userId: user.sub,
    });
    if (!Array.isArray(filtered)) {
      throw new BadRequestException('content.blocks filter must return an array');
    }
    const extra = [...this.registry.blocksForEditor().map((block) => block.name), 'pattern'];
    const validated = validateBlocks(filtered, extra);
    if (!validated.ok) throw new BadRequestException(validated.errors[0] ?? 'Invalid blocks');
    return validated.blocks;
  }

  private async passwordForWrite(
    visibility: string,
    password: string | undefined,
    _current: string | null,
  ) {
    if (visibility !== 'PASSWORD' || !password) return null;
    return bcrypt.hash(password, 10);
  }

  private async passwordHashOf(id: string) {
    const row = await this.db.one<{ passwordHash: string | null }>(
      'SELECT "passwordHash" FROM contents WHERE id = $1',
      [id],
    );
    return row?.passwordHash ?? null;
  }

  async createTranslation(id: string, locale: string, user: JwtPayload) {
    const existing = await this.findOne(id);
    await this.assertCanEdit(user, existing);
    const normalized = locale.trim().toLowerCase();
    if (!/^[a-z]{2}(-[a-z0-9]{2,8})?$/.test(normalized)) {
      throw new BadRequestException('Locale looks like en or en-gb');
    }
    const group = existing.translationGroup || newId();
    if (!existing.translationGroup) {
      await this.db.query('UPDATE contents SET "translationGroup" = $2 WHERE id = $1', [id, group]);
    }
    const duplicate = (existing.translations ?? []).find((item) => item.locale === normalized);
    if (duplicate) return this.findOne(duplicate.id);
    return this.create(
      {
        title: `${existing.title}`,
        type: existing.type === 'PAGE' ? 'PAGE' : 'POST',
        postType: existing.postType,
        locale: normalized,
        translationGroup: group,
        status: 'DRAFT',
        excerpt: existing.excerpt ?? undefined,
        blocks: existing.blocks,
        format: normalizePostFormat((existing as { format?: unknown }).format),
        authorId: existing.authorId,
      },
      user,
    );
  }

  private async resolvedPostType(type: string, requested?: string) {
    const postType = (requested || (type === 'PAGE' ? 'page' : 'post')).trim().toLowerCase();
    if (postType === 'page') return { type: 'PAGE' as const, postType, public: true };
    if (postType === 'post') return { type: 'POST' as const, postType, public: true };
    const row = await this.db.one<{ slug: string; public: boolean }>(
      'SELECT slug, public FROM post_types WHERE slug = $1',
      [postType],
    );
    if (!row) throw new BadRequestException('Unknown post type');
    return { type: 'POST' as const, postType, public: row.public };
  }

  private assertSeoSize(seo: Record<string, unknown> | undefined) {
    if (seo && JSON.stringify(seo).length > 10_000) {
      throw new BadRequestException('SEO data is too large');
    }
  }

  /** A translation group may only be joined by its owner or an editor. */
  private async assertTranslationGroup(
    group: string | undefined,
    user: JwtPayload,
    excludeId?: string,
  ): Promise<string | null> {
    if (!group) return null;
    if (group.length > 64) throw new BadRequestException('Invalid translation group');
    const member = await this.db.one<{ authorId: string }>(
      `SELECT "authorId" FROM contents
       WHERE "translationGroup" = $1 AND "siteId" = $2 AND ($3::text IS NULL OR id <> $3)
       ORDER BY ("authorId" = $4) DESC
       LIMIT 1`,
      [group, currentSiteId(), excludeId ?? null, user.sub],
    );
    if (!member) return group;
    if (member.authorId === user.sub) return group;
    if (await this.caps.allows(user.sub, 'edit_others_posts')) return group;
    throw new ForbiddenException('You cannot join that translation group');
  }

  /** Validate custom field values against field definitions before any write. */
  private async validatedFields(
    fields: Record<string, unknown> | undefined,
    postType: string,
    user: JwtPayload,
  ): Promise<[string, unknown][]> {
    if (!fields) return [];
    const entries = Object.entries(fields);
    if (entries.length > 100) throw new BadRequestException('Too many fields');
    const privileged = await this.caps.allows(user.sub, 'edit_others_posts');
    const definitions = entries.length
      ? await this.db.query<{ fieldKey: string; fieldType: string; settings: Record<string, unknown> }>(
          `SELECT f."fieldKey", f."fieldType", f.settings
           FROM field_definitions f
           JOIN field_groups g ON g.id = f."groupId"
           WHERE g."postTypes" ? $1 AND g."siteId" = $2`,
          [postType, currentSiteId()],
        ).catch(() => [])
      : [];
    const byKey = new Map(definitions.map((row) => [row.fieldKey, row]));
    // Plugin metabox definitions for this post type (the editor also
    // shows generic post/page boxes on custom types, so mirror that).
    const metaboxFields = this.registry.metaboxFieldsFor?.([
      postType,
      postType === 'page' ? 'page' : 'post',
    ]) ?? new Map();
    const validated: [string, unknown][] = [];
    for (const [key, value] of entries) {
      if (!META_KEY.test(key)) throw new BadRequestException(`Invalid field key ${key}`);
      if (!canWriteMetaKey(key, privileged)) throw new ForbiddenException('That field key is reserved');
      if (metaValueTooLarge(value)) throw new BadRequestException('Field value is too large');
      const definition = byKey.get(key);
      if (definition) {
        assertFieldValue(key, definition.fieldType, definition.settings, value);
        validated.push([key, value]);
        continue;
      }
      const metaboxField = metaboxFields.get(key);
      if (metaboxField) {
        try {
          validated.push([key, validateAdminFieldValue(metaboxField, value)]);
        } catch (error) {
          throw new BadRequestException(error instanceof Error ? error.message : `Invalid field ${key}`);
        }
        continue;
      }
      validated.push([key, value]);
    }
    return validated;
  }

  private async writeFieldsInTx(sql: Db, contentId: string, entries: [string, unknown][]) {
    for (const [key, value] of entries) {
      await sql.query(
        `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
        [newId(), contentId, key, JSON.stringify(value ?? null)],
      );
    }
  }

  private async seoHead(view: {
    title: string;
    excerpt?: string | null;
    slug?: string;
    permalink?: string;
    type?: string;
    coverImage?: string | null;
    publishedAt?: Date | string | null;
    seo?: unknown;
    author?: { name?: string };
    translations?: { locale: string; permalink: string }[];
  }, provided?: Record<string, unknown>) {
    const settings = provided ?? (await this.settings.getAll());
    const siteUrl = (process.env.WEB_ORIGIN ?? 'http://localhost:3000').replace(/\/$/, '');
    return buildSeoDocument({
      siteTitle: String(settings.siteTitle ?? 'OpenPress'),
      siteDescription: String(settings.siteDescription ?? ''),
      siteUrl,
      blogPublic: settings.blogPublic !== false,
      defaultOgImage: typeof settings.defaultOgImage === 'string' ? settings.defaultOgImage : '',
      twitterSite: typeof settings.twitterSite === 'string' ? settings.twitterSite : '',
      title: view.title,
      description: view.excerpt,
      permalink: view.permalink || `/${view.slug ?? ''}`,
      type: view.type || 'POST',
      coverImage: view.coverImage,
      publishedAt: view.publishedAt,
      authorName: view.author?.name,
      seo: view.seo && typeof view.seo === 'object' ? (view.seo as Record<string, unknown>) : {},
      alternates: view.translations,
    });
  }

  /**
   * Per-post-type capability map (post_types.capabilities, migration 020):
   * { edit, editOthers, publish, delete, deleteOthers }. Empty/absent keys
   * fall back to the built-in post/page capabilities. manage_options
   * holders always pass a custom capability (admins must not lock
   * themselves out by registering a capability no role carries yet).
   */
  private async postTypeCaps(postType?: string): Promise<Record<string, string>> {
    if (!postType || postType === 'post' || postType === 'page') return {};
    try {
      const row = await this.db.one<{ capabilities: unknown }>(
        'SELECT capabilities FROM post_types WHERE slug = $1',
        [postType],
      );
      const caps = row?.capabilities;
      if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return {};
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(caps as Record<string, unknown>)) {
        if (typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)) out[key] = value;
      }
      return out;
    } catch (error) {
      if (isUndefinedTable(error)) return {};
      throw error;
    }
  }

  private async hasCap(user: JwtPayload, capability: string, custom = false) {
    if (await this.caps.allows(user.sub, capability)) return true;
    return custom && (await this.caps.allows(user.sub, 'manage_options'));
  }

  /** Page parent: same-site page, never self or a descendant (cycle-safe). */
  private async validatedParentId(
    parentId: string | null | undefined,
    type: string,
    selfId: string | null,
  ): Promise<string | null> {
    if (!parentId) return null;
    if (type !== 'PAGE') throw new BadRequestException('Only pages can have a parent page');
    if (selfId && parentId === selfId) throw new BadRequestException('A page cannot be its own parent');
    const parent = await this.db.one<{ id: string; type: string }>(
      'SELECT id, type FROM contents WHERE id = $1 AND "siteId" = $2',
      [parentId, currentSiteId()],
    );
    if (!parent || parent.type !== 'PAGE') throw new BadRequestException('Parent page was not found');
    // Walk up from the proposed parent; reaching self means a cycle.
    let cursor: string | null = parentId;
    for (let depth = 0; depth < 50 && cursor; depth += 1) {
      if (selfId && cursor === selfId) {
        throw new BadRequestException('A page cannot be moved under its own descendant');
      }
      const row: { parentId: string | null } | null = await this.db.one(
        'SELECT "parentId" FROM contents WHERE id = $1 AND "siteId" = $2',
        [cursor, currentSiteId()],
      );
      cursor = row?.parentId ?? null;
    }
    return parentId;
  }

  private validatedPageTemplate(value: string | null | undefined): string | null {
    if (!value) return null;
    const name = value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) {
      throw new BadRequestException('Invalid page template name');
    }
    return name;
  }

  private async assertCanCreate(user: JwtPayload, type: string, postType?: string) {
    const caps = await this.postTypeCaps(postType);
    if (caps.edit) {
      if (!await this.hasCap(user, caps.edit, true)) {
        throw new ForbiddenException('You cannot create content of this type');
      }
      return;
    }
    if (type === 'PAGE') {
      if (!await this.caps.allows(user.sub, 'edit_pages')) {
        throw new ForbiddenException('Only editors and admins can create pages');
      }
      return;
    }
    if (!await this.caps.allows(user.sub, 'edit_posts')) {
      throw new ForbiddenException('You cannot create posts');
    }
  }

  private async assertCanEdit(
    user: JwtPayload,
    existing: { type: string; authorId: string; postType?: string },
  ) {
    const caps = await this.postTypeCaps(existing.postType);
    if (caps.edit || caps.editOthers) {
      const own = existing.authorId === user.sub;
      const needed = own ? caps.edit : (caps.editOthers ?? caps.edit);
      if (needed && !await this.hasCap(user, needed, true)) {
        throw new ForbiddenException('You cannot edit this content');
      }
      if (needed) return;
    }
    if (existing.type === 'PAGE') {
      if (!await this.caps.allows(user.sub, 'edit_pages')) {
        throw new ForbiddenException('Only editors and admins can edit pages');
      }
      return;
    }
    if (!await this.caps.allows(user.sub, 'edit_posts')) {
      throw new ForbiddenException('You cannot edit posts');
    }
    if (existing.authorId !== user.sub && !await this.caps.allows(user.sub, 'edit_others_posts')) {
      throw new ForbiddenException('You can only edit your own content');
    }
  }

  private async assertCanDelete(
    user: JwtPayload,
    existing: { type: string; authorId: string; postType?: string },
  ) {
    const caps = await this.postTypeCaps(existing.postType);
    if (caps.delete || caps.deleteOthers) {
      const own = existing.authorId === user.sub;
      const needed = own ? caps.delete : (caps.deleteOthers ?? caps.delete);
      if (needed && !await this.hasCap(user, needed, true)) {
        throw new ForbiddenException('You cannot delete this content');
      }
      if (needed) return;
    }
    if (existing.type === 'PAGE') {
      if (!await this.caps.allows(user.sub, 'delete_pages')) {
        throw new ForbiddenException('Only editors and admins can delete pages');
      }
      return;
    }
    if (existing.authorId !== user.sub && !await this.caps.allows(user.sub, 'delete_others_posts')) {
      throw new ForbiddenException('You can only delete your own content');
    }
    if (!await this.caps.allows(user.sub, 'delete_posts') && !await this.caps.allows(user.sub, 'delete_others_posts')) {
      throw new ForbiddenException('You cannot delete posts');
    }
  }

  private async assertCanSetStatus(
    user: JwtPayload,
    status: string,
    type: string,
    fromStatus?: string,
    postType?: string,
  ) {
    const caps = await this.postTypeCaps(postType);
    if (status === 'PUBLISHED' || status === 'SCHEDULED') {
      const publishCap = caps.publish ?? publishCapability(type);
      if (!await this.hasCap(user, publishCap, Boolean(caps.publish))) {
        throw new ForbiddenException('You do not have permission to publish');
      }
    }
    if (status === 'TRASHED' || fromStatus === 'TRASHED') {
      if (caps.delete) {
        if (!await this.hasCap(user, caps.delete, true)) {
          throw new ForbiddenException('You cannot trash or restore content');
        }
      } else {
        const deleteCap = type === 'PAGE' ? 'delete_pages' : 'delete_posts';
        if (!await this.caps.allowsAny(user.sub, [deleteCap, 'delete_others_posts', 'edit_others_posts'])) {
          throw new ForbiddenException('You cannot trash or restore content');
        }
      }
    }
  }

  private toQueryInput(query: QueryContentDto, publicOnly: boolean): ContentQueryInput {
    const meta = query.metaKey
      ? [{
          key: query.metaKey,
          value: parseMetaValue(query.metaValue),
          compare: query.metaCompare ?? (query.metaValue === undefined ? 'exists' : 'eq'),
        }]
      : [];
    return {
      type: query.type,
      postType: query.postType,
      constrainBuiltinPosts: !query.postType && query.type === 'POST',
      locale: query.locale,
      status: query.status,
      authorId: query.authorId,
      format: query.format,
      parentId: query.parentId,
      search: query.search,
      category: query.category,
      tag: query.tag,
      after: query.after,
      before: query.before,
      // `month` is the legacy YYYYMM library filter; a 1-2 digit month is
      // the date-archive month and pairs with year/day instead.
      month: query.month && query.month.length === 6 ? query.month : undefined,
      year: query.year,
      archiveMonth: query.month && query.month.length !== 6 ? query.month : undefined,
      day: query.day,
      m: query.m,
      visibility: query.visibility?.includes(',') ? query.visibility.split(',') : query.visibility,
      orderBy: query.orderBy,
      orderby: query.orderby,
      order: query.order,
      sticky: query.sticky === 'only' || query.sticky === 'exclude' ? query.sticky : undefined,
      publicOnly,
      page: query.page,
      perPage: query.perPage,
      siteId: currentSiteId(),
      meta: publicOnly ? undefined : query.metaQuery ? parseQueryJson<MetaClauseList>(query.metaQuery, 'meta') : meta,
      tax: publicOnly || !query.taxQuery ? undefined : parseQueryJson<TaxGroup>(query.taxQuery, 'tax'),
    };
  }

  private async currentLock(id: string) {
    try {
      const row = await this.db.one<{ userId: string; expiresAt: Date; name: string }>(
        `SELECT l."userId", l."expiresAt", u.name
         FROM content_locks l JOIN users u ON u.id = l."userId"
         WHERE l."contentId" = $1 AND l."expiresAt" > now()`,
        [id],
      );
      return row ?? null;
    } catch (error) {
      if (isUndefinedTable(error)) return null;
      throw error;
    }
  }

  private async findRow(column: 'id' | 'slug', value: string, publicOnly = false) {
    const row = await this.db.one<ContentRow>(
      `SELECT ${CONTENT_COLUMNS},
              json_build_object('id', u.id, 'name', u.name, 'avatarUrl', u."avatarUrl", 'slug', u.slug) AS author
       FROM contents c
       JOIN users u ON u.id = c."authorId"
       WHERE c."${column}" = $1 AND c."siteId" = $2`,
      [value, currentSiteId()],
    );
    if (!row) return null;
    const [content] = await this.hydrate([row], publicOnly);
    return content;
  }

  private async hydrate(rows: ContentRow[], publicOnly = false) {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const [categories, tags, counts] = await Promise.all([
      this.db.query<CategoryLink>(
        `SELECT cc."B" AS "contentId", cat.id, cat.name, cat.slug, cat.description,
                cat."parentId", cat."createdAt"
         FROM categories cat
         JOIN "_ContentCategories" cc ON cc."A" = cat.id
         WHERE cc."B" = ANY($1::text[]) AND cat."siteId" = $2
         ORDER BY cat.name ASC`,
        [ids, currentSiteId()],
      ),
      this.db.query<TagLink>(
        `SELECT ct."A" AS "contentId", tag.id, tag.name, tag.slug, tag."createdAt"
         FROM tags tag
         JOIN "_ContentTags" ct ON ct."B" = tag.id
         WHERE ct."A" = ANY($1::text[]) AND tag."siteId" = $2
         ORDER BY tag.name ASC`,
        [ids, currentSiteId()],
      ),
      this.db.query<{ contentId: string; count: number }>(
        `SELECT "contentId", count(*)::int AS count
         FROM comments
         WHERE "contentId" = ANY($1::text[]) AND status = 'APPROVED'
         GROUP BY "contentId"`,
        [ids],
      ),
    ]);

    const categoriesByContent = group(categories);
    const tagsByContent = group(tags);
    const countsByContent = new Map(counts.map((row) => [row.contentId, row.count]));
    const settings = await this.settings.getAll();
    const structure = String(settings.permalinkStructure ?? '/%postname%/');
    const bases = { categoryBase: settings.categoryBase, tagBase: settings.tagBase };
    const groups = rows.map((row) => row.translationGroup).filter((group): group is string => Boolean(group));
    const translations = groups.length
      ? await this.db.query<{ id: string; slug: string; locale: string; translationGroup: string; publishedAt: Date | null; postType: string }>(
          `SELECT id, slug, locale, "translationGroup", "publishedAt", "postType"
           FROM contents
           WHERE "translationGroup" = ANY($1::text[]) AND "siteId" = $2
             ${publicOnly ? `AND status = 'PUBLISHED' AND visibility = 'PUBLIC'` : ''}`,
          [groups, currentSiteId()],
        )
      : [];
    const customTerms = await this.db.query<{ contentId: string; id: string; taxonomy: string; name: string; slug: string }>(
      `SELECT ct."contentId", t.id, t.taxonomy, t.name, t.slug
       FROM content_terms ct
       JOIN terms t ON t.id = ct."termId"
       WHERE ct."contentId" = ANY($1::text[]) AND t."siteId" = $2`,
      [ids, currentSiteId()],
    );

    return Promise.all(rows.map(async (row) => {
      const rowCategories = categoriesByContent.get(row.id) ?? [];
      const authorName = row.author?.name;
      let permalink = buildPermalink(structure, {
        slug: row.slug,
        publishedAt: row.publishedAt,
        category: rowCategories[0]?.slug,
        author: authorName ? slugBase(authorName, 'author') : null,
      });
      const summary = this.hookSummary(row);
      permalink = await this.filterPermalink('post_type_link', permalink, summary);
      permalink = await this.filterPermalink(row.type === 'PAGE' ? 'page_link' : 'post_link', permalink, summary);
      const siblings = translations
        .filter((item) => item.translationGroup === row.translationGroup)
        .map((item) => ({
          id: item.id,
          locale: item.locale,
          slug: item.slug,
          permalink: buildPermalink(structure, { slug: item.slug, publishedAt: item.publishedAt }),
        }));
      return {
        ...row,
        format: normalizePostFormat(row.format),
        formatClass: postFormatClass(row.format),
        passwordProtected: row.visibility === 'PASSWORD',
        categories: rowCategories.map((category) => ({
          ...category,
          link: termArchivePath('category', category.slug, bases),
        })),
        tags: (tagsByContent.get(row.id) ?? []).map((tag) => ({
          ...tag,
          link: termArchivePath('tag', tag.slug, bases),
        })),
        terms: customTerms.filter((term) => term.contentId === row.id),
        translations: siblings,
        permalink,
        templates: [
          ...(row.pageTemplate ? [row.pageTemplate] : []),
          ...templateCandidates({ kind: 'single', postType: row.postType, slug: row.slug }),
        ],
        _count: { comments: countsByContent.get(row.id) ?? 0 },
      };
    }));
  }

  /**
   * Author list for quick/bulk edit + editor author select: site members
   * who can edit posts (or pages). Requires the same capability as
   * changing an author, so the list never leaks to plain authors.
   */
  async listAuthors(user: JwtPayload, type: 'POST' | 'PAGE' = 'POST') {
    await this.assertCanChangeAuthor(user, type);
    const needed = type === 'PAGE' ? 'edit_pages' : 'edit_posts';
    const rows = await this.db.query<{
      id: string;
      name: string;
      displayName: string | null;
      role: string;
    }>(
      `SELECT u.id, u.name, u."displayName", COALESCE(su.role, u.role) AS role
       FROM users u
       LEFT JOIN site_users su ON su."userId" = u.id AND su."siteId" = $1
       WHERE ($1 = 'site_main' OR su."userId" IS NOT NULL)
       ORDER BY lower(u.name) ASC
       LIMIT 500`,
      [currentSiteId()],
    );
    const authors: { id: string; name: string; role: string }[] = [];
    for (const row of rows) {
      const caps = await this.caps.roleCapabilities(row.role);
      if (caps.includes(needed) || caps.includes('manage_options')) {
        authors.push({
          id: row.id,
          name: row.displayName || row.name,
          role: row.role,
        });
      }
    }
    return authors;
  }

  private async assertCanChangeAuthor(user: JwtPayload, type: string) {
    const allowed =
      type === 'PAGE'
        ? await this.caps.allowsAny(user.sub, ['edit_others_pages', 'edit_pages'])
        : await this.caps.allows(user.sub, 'edit_others_posts');
    if (!allowed) {
      throw new ForbiddenException('You cannot change the author of this content');
    }
  }

  /**
   * Resolve a requested author change. Unchanged/self assignment needs
   * no extra capability; assigning someone else needs edit_others_*
   * (legacy edit_pages accepted for pages) and the target must be a
   * site member who can edit that content type.
   */
  private async validatedAuthorId(
    requested: string | undefined,
    user: JwtPayload,
    type: string,
    currentAuthorId: string,
  ): Promise<string> {
    if (!requested || requested === currentAuthorId) return currentAuthorId;
    await this.assertCanChangeAuthor(user, type);
    const authors = await this.listAuthors(user, type === 'PAGE' ? 'PAGE' : 'POST');
    if (!authors.some((author) => author.id === requested)) {
      throw new BadRequestException('Author was not found or cannot edit this content type');
    }
    return requested;
  }

  /** Explicit format wins; new posts fall back to the writing default. */
  private async formatForCreate(requested: string | undefined, type: string) {
    if (requested !== undefined) return normalizePostFormat(requested);
    if (type !== 'POST') return 'standard';
    const settings = await this.settings.getAll();
    return normalizePostFormat(settings.defaultPostFormat);
  }

  private async categoriesFor(type: string, explicit: string[] | undefined, applyDefault: boolean) {
    if (!applyDefault) return explicit;
    const settings = await this.settings.getAll();
    const next = categoryIdsForPost(type, explicit, settings.defaultCategoryId);
    if (!next?.length || next === explicit) return next;
    const row = await this.db.one<{ id: string }>(
      `SELECT id FROM categories WHERE id = $1 AND "siteId" = $2`,
      [next[0], currentSiteId()],
    );
    return row ? next : explicit;
  }

  private async linkTerms(
    sql: Db,
    contentId: string,
    categoryIds: string[] | undefined,
    tagIds: string[] | undefined,
    replace: boolean,
  ) {
    if (categoryIds) {
      const ids = [...new Set(categoryIds)].slice(0, 100);
      await this.assertIds(sql, 'categories', ids);
      if (replace) {
        await sql.query('DELETE FROM "_ContentCategories" WHERE "B" = $1', [contentId]);
      }
      if (ids.length) {
        await sql.query(
          `INSERT INTO "_ContentCategories" ("A", "B")
           SELECT category_id, $1 FROM unnest($2::text[]) AS category_id`,
          [contentId, ids],
        );
      }
    }
    if (tagIds) {
      const ids = [...new Set(tagIds)].slice(0, 100);
      await this.assertIds(sql, 'tags', ids);
      if (replace) {
        await sql.query('DELETE FROM "_ContentTags" WHERE "A" = $1', [contentId]);
      }
      if (ids.length) {
        await sql.query(
          `INSERT INTO "_ContentTags" ("A", "B")
           SELECT $1, tag_id FROM unnest($2::text[]) AS tag_id`,
          [contentId, ids],
        );
      }
    }
  }

  private async assertIds(sql: Db, table: 'categories' | 'tags', ids: string[]) {
    if (ids.length === 0) return;
    const rows = await sql.query<{ id: string }>(
      `SELECT id FROM ${table} WHERE id = ANY($1::text[]) AND "siteId" = $2`,
      [ids, currentSiteId()],
    );
    if (rows.length !== ids.length) {
      throw new BadRequestException(
        table === 'categories'
          ? 'One or more categories were not found'
          : 'One or more tags were not found',
      );
    }
  }

  private async uniqueSlug(source: string, excludeId?: string, sql: Db = this.db) {
    return findUniqueSlug(source, 'untitled', async (slug) => {
      const clash = await sql.one<{ id: string }>(
        'SELECT id FROM contents WHERE slug = $1 AND "siteId" = $2',
        [slug, currentSiteId()],
      );
      return Boolean(clash && clash.id !== excludeId);
    });
  }
}


function group<T extends { contentId: string }>(rows: T[]) {
  const map = new Map<string, Omit<T, 'contentId'>[]>();
  for (const row of rows) {
    const { contentId, ...rest } = row;
    const list = map.get(contentId) ?? [];
    list.push(rest);
    map.set(contentId, list);
  }
  return map;
}

type MetaClauseList = ContentQueryInput['meta'];

function parseQueryJson<T>(value: string, label: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new BadRequestException(`Invalid ${label} query`);
  }
}

function parseMetaValue(value: string | undefined) {
  if (value === undefined) return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith('{') && value.endsWith('}')) || (value.startsWith('[') && value.endsWith(']'))) {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}




/** Plain text from block text nodes, for generated excerpts. */
function plainTextFromBlocks(blocks: unknown[]): string {
  const parts: string[] = [];
  const walk = (nodes: unknown[], depth: number) => {
    if (depth > 10 || parts.join(' ').length > 4000) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const record = node as { content?: unknown; children?: unknown; text?: unknown; props?: Record<string, unknown> };
      if (typeof record.text === 'string') parts.push(record.text);
      if (Array.isArray(record.content)) walk(record.content, depth + 1);
      if (Array.isArray(record.children)) walk(record.children, depth + 1);
    }
  };
  walk(blocks, 0);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
