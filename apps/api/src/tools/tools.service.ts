import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import slugify from 'slugify';
import { JwtPayload } from '../auth/jwt.strategy';
import { DbService } from '../db/db.service';
import { isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { FieldMapping, parseEmDash } from '../feeds/emdash';
import {
  buildWxr,
  isReservedMetaKey,
  isSafeInternalPath,
  parseWxrBundle,
  RESERVED_PATH_SEGMENTS,
  WxrBundle,
  WxrItem,
} from '../feeds/wxr';
import { enqueue } from '../jobs/queue';
import { publishObject, publicUrlFor } from '../media/storage';
import { detectUpload } from '../media/upload-sniff';
import { requestPublic } from '../security/outbound-url';
import { SettingsService } from '../settings/settings.service';
import { currentSiteId, runWithSite } from '../sites/site-context';
import { findUniqueSlug, slugBase } from '../db/slug';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { sanitizeCounts } from '../hooks/h4c-hooks';

/**
 * Opt-in switches for the destructive parts of a WXR import. All default off:
 * an import never replaces menus, plants redirects, or creates author
 * accounts unless the admin explicitly asks for it.
 */
export interface ImportOptions {
  includeMenus?: boolean;
  includeRedirects?: boolean;
  createAuthors?: boolean;
}

export const IMPORT_LIMITS = {
  xmlChars: 20 * 1024 * 1024,
  attachmentBytes: 15_000_000,
  totalAttachmentBytes: 200_000_000,
  staleRunningMinutes: 30,
  payloadRetentionDays: 7,
} as const;

interface QueuedImport {
  bundle: WxrBundle;
  userId: string;
  siteId: string;
  options: ImportOptions;
  queuedAt?: string;
}

/**
 * Parses a WordPress datetime. `*_gmt` values are UTC; naive site-local
 * values are treated as UTC (the previous server-local interpretation made
 * imports depend on the host timezone). Returns null when invalid, including
 * WordPress zero dates.
 */
export function parseImportDate(value: string | undefined, isGmt: boolean): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('0000-00-00')) return null;
  const normalized = trimmed.replace(' ', 'T');
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)
    ? normalized
    : `${normalized}Z`;
  void isGmt;
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Preferred item date: GMT first, then site-local. */
export function importItemDate(item: Pick<WxrItem, 'date' | 'dateGmt'>): Date | null {
  return parseImportDate(item.dateGmt, true) ?? parseImportDate(item.date, false);
}

/**
 * Converts an imported menu URL to a safe internal path, or null to drop it.
 * Absolute URLs are only kept when they point at this site (WEB_ORIGIN);
 * external, protocol-relative, and script URLs are refused.
 */
export function menuUrlToInternal(raw: string, siteOrigin?: string): string | null {
  const value = (raw ?? '').trim();
  if (!value || value.length > 2000) return null;
  if (value.startsWith('/')) return isSafeInternalPath(value) ? value : null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const origin = siteOrigin ?? process.env.WEB_ORIGIN;
    if (!origin || url.origin !== new URL(origin).origin) return null;
    const path = url.pathname.replace(/\/$/, '') || '/';
    return isSafeInternalPath(path) ? path : null;
  } catch {
    return null;
  }
}

@Injectable()
export class ToolsService {
  private readonly logger = new Logger('Tools');

  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private settings: SettingsService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  async exportPersonalData(email: string) {
    const normalized = email.trim().toLowerCase();
    if (!normalized.includes('@')) throw new BadRequestException('Enter an email address');
    const user = await this.db.one<{
      id: string;
      email: string;
      name: string;
      role: string;
      bio: string | null;
      createdAt: Date;
    }>(
      `SELECT id, email, name, role, bio, "createdAt"
       FROM users WHERE lower(email) = $1`,
      [normalized],
    );
    if (!user) throw new NotFoundException('No user with that email');
    const siteId = currentSiteId();
    const [posts, pages, comments, media] = await Promise.all([
      this.db.query(
        `SELECT id, type, title, slug, status, visibility, "createdAt", "publishedAt"
         FROM contents
         WHERE "authorId" = $1 AND "siteId" = $2 AND type = 'POST'
         ORDER BY "createdAt" ASC`,
        [user.id, siteId],
      ),
      this.db.query(
        `SELECT id, type, title, slug, status, "createdAt"
         FROM contents
         WHERE "authorId" = $1 AND "siteId" = $2 AND type = 'PAGE'
         ORDER BY "createdAt" ASC`,
        [user.id, siteId],
      ),
      this.db.query(
        `SELECT id, "contentId", body, status, "createdAt"
         FROM comments
         WHERE "authorId" = $1
         ORDER BY "createdAt" ASC`,
        [user.id],
      ),
      this.db.query(
        `SELECT id, filename, url, "mimeType", "createdAt"
         FROM media
         WHERE "uploaderId" = $1 AND "siteId" = $2
         ORDER BY "createdAt" ASC`,
        [user.id, siteId],
      ),
    ]);
    return {
      user,
      posts,
      pages,
      comments,
      media,
      counts: { posts: posts.length, pages: pages.length, comments: comments.length, media: media.length },
    };
  }

  async exportWxr() {
    const settings = await this.settings.getAll();
    const rows = await this.db.query<{
      id: string;
      type: 'POST' | 'PAGE';
      status: WxrItem['status'];
      visibility: WxrItem['visibility'];
      title: string;
      slug: string;
      excerpt: string | null;
      blocks: unknown;
      sticky: boolean;
      publishedAt: Date | null;
      scheduledAt: Date | null;
    }>(
      `SELECT id, type, status, visibility, title, slug, excerpt, blocks, sticky,
              "publishedAt", "scheduledAt"
       FROM contents
       WHERE "siteId" = $1
       ORDER BY "createdAt" ASC`,
      [currentSiteId()],
    );
    const ids = rows.map((row) => row.id);
    const [categories, tags] = ids.length
      ? await Promise.all([
          this.db.query<{ contentId: string; slug: string; name: string }>(
            `SELECT cc."B" AS "contentId", cat.slug, cat.name
             FROM categories cat
             JOIN "_ContentCategories" cc ON cc."A" = cat.id
             WHERE cc."B" = ANY($1::text[])`,
            [ids],
          ),
          this.db.query<{ contentId: string; slug: string; name: string }>(
            `SELECT ct."A" AS "contentId", tag.slug, tag.name
             FROM tags tag
             JOIN "_ContentTags" ct ON ct."B" = tag.id
             WHERE ct."A" = ANY($1::text[])`,
            [ids],
          ),
        ])
      : [[], []];
    const items: WxrItem[] = rows.map((row) => {
      const when = row.scheduledAt ?? row.publishedAt;
      const iso = when ? new Date(when).toISOString() : undefined;
      return {
        title: row.title,
        slug: row.slug,
        type: row.type,
        status: row.status,
        visibility: row.visibility,
        excerpt: row.excerpt ?? '',
        blocks: Array.isArray(row.blocks) ? row.blocks : [],
        categories: categories
          .filter((term) => term.contentId === row.id)
          .map(({ slug, name }) => ({ slug, name })),
        tags: tags.filter((term) => term.contentId === row.id).map(({ slug, name }) => ({ slug, name })),
        sticky: row.sticky,
        date: iso?.replace('T', ' ').slice(0, 19),
        dateGmt: iso?.replace('T', ' ').slice(0, 19),
      };
    });
    const siteUrl = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
    await this.hooks.doAction('export.generated', {
      kind: 'wxr',
      counts: sanitizeCounts({
        items: items.length,
        posts: items.filter((item) => item.type === 'POST').length,
        pages: items.filter((item) => item.type === 'PAGE').length,
      }),
    });
    return buildWxr({
      siteTitle: String(settings.siteTitle ?? 'OpenPress'),
      siteUrl,
      items,
    });
  }

  async importWxr(xml: string, user: JwtPayload, options: ImportOptions = {}) {
    if (xml.length > IMPORT_LIMITS.xmlChars) {
      throw new BadRequestException('That WXR file is too large');
    }
    let bundle: WxrBundle;
    try {
      bundle = parseWxrBundle(xml);
    } catch {
      throw new BadRequestException('Could not read that WXR file');
    }
    if (bundle.items.length === 0 && bundle.attachments.length === 0) {
      throw new BadRequestException('No posts, pages, or attachments were found in that file');
    }
    // Hash post passwords before queueing so the stored job payload never
    // holds them in plaintext. Only the importing user's id is stored, never
    // their JWT payload.
    for (const item of bundle.items) {
      if (item.password) {
        item.passwordHash = await bcrypt.hash(item.password, 10);
        item.password = undefined;
      }
    }
    await this.cleanupExpiredJobs();
    const jobId = newId();
    const total = bundle.items.length + bundle.attachments.length + bundle.menuItems.length;
    const payload: QueuedImport = {
      bundle,
      userId: user.sub,
      siteId: currentSiteId(),
      options: {
        includeMenus: options.includeMenus === true,
        includeRedirects: options.includeRedirects === true,
        createAuthors: options.createAuthors === true,
      },
      queuedAt: new Date().toISOString(),
    };
    await this.db.query(
      `INSERT INTO jobs (id, type, status, progress, total, message, payload)
       VALUES ($1, 'wxr', 'QUEUED', 0, $2, 'Waiting', $3::jsonb)`,
      [jobId, total, JSON.stringify(payload)],
    );
    const queued = await enqueue(
      'imports',
      { jobId },
      { jobId: `wxr-${jobId}`, attempts: 3, backoffMs: 10_000 },
    ).catch(() => false);
    if (!queued) {
      void this.runQueuedImport(jobId).catch((error: unknown) => {
        this.logger.warn(`Inline import ${jobId} failed: ${String(error)}`);
      });
    }
    return { jobId, total, queued };
  }

  /**
   * Atomically claims the job: exactly one runner wins, a crashed RUNNING
   * job becomes claimable again after the stale window, and a FAILED job can
   * be retried by the queue's next attempt.
   */
  async runQueuedImport(jobId: string) {
    const claimed = await this.db.one<{
      payload: Partial<QueuedImport> & { user?: JwtPayload };
    }>(
      `UPDATE jobs
       SET status = 'RUNNING', "updatedAt" = now()
       WHERE id = $1
         AND (
           status IN ('QUEUED', 'FAILED')
           OR (status = 'RUNNING'
               AND "updatedAt" < now() - ($2 || ' minutes')::interval)
         )
       RETURNING payload`,
      [jobId, String(IMPORT_LIMITS.staleRunningMinutes)],
    );
    if (!claimed?.payload?.bundle) return;
    const payload = claimed.payload;
    const userId = payload.userId ?? payload.user?.sub;
    if (!userId) {
      await this.db.query(
        `UPDATE jobs SET status = 'FAILED', message = 'Import payload has no user',
                payload = '{}'::jsonb, "updatedAt" = now()
         WHERE id = $1`,
        [jobId],
      );
      return;
    }
    const siteId = payload.siteId ?? currentSiteId();
    try {
      await runWithSite(siteId, () =>
        this.runWxrImport(jobId, payload.bundle as WxrBundle, userId, payload.options ?? {}),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Import failed';
      // Payload is kept for queue retry; cleanupExpiredJobs bounds retention.
      await this.db.query(
        `UPDATE jobs SET status = 'FAILED', message = $2, "updatedAt" = now() WHERE id = $1`,
        [jobId, message.slice(0, 500)],
      );
      throw error;
    }
  }

  /** Scrubs stored bundles from finished/expired jobs. */
  private async cleanupExpiredJobs() {
    await this.db
      .query(
        `UPDATE jobs SET payload = '{}'::jsonb
         WHERE type = 'wxr'
           AND status IN ('DONE', 'FAILED')
           AND "updatedAt" < now() - ($1 || ' days')::interval
           AND payload <> '{}'::jsonb`,
        [String(IMPORT_LIMITS.payloadRetentionDays)],
      )
      .catch(() => undefined);
    await this.db
      .query(
        `UPDATE jobs
         SET status = 'FAILED', message = 'Import expired before it ran',
             payload = '{}'::jsonb, "updatedAt" = now()
         WHERE type = 'wxr' AND status = 'QUEUED'
           AND "createdAt" < now() - ($1 || ' days')::interval`,
        [String(IMPORT_LIMITS.payloadRetentionDays)],
      )
      .catch(() => undefined);
  }

  async importEmDash(document: unknown, mapping: FieldMapping | undefined, user: JwtPayload) {
    const entries = parseEmDash(document, mapping);
    if (entries.length === 0) {
      throw new BadRequestException('No entries found. Map the title field if the file uses different names.');
    }
    const siteId = currentSiteId();
    await this.hooks.doAction('import.started', { source: 'emdash', siteId });
    const warnings: string[] = [];
    let imported = 0;
    for (const entry of entries) {
      const slug = await this.uniqueSlug(entry.slug || entry.title);
      const id = newId();
      const when = entry.publishedAt ? parseImportDate(entry.publishedAt, true) : null;
      let status = entry.status;
      if (status === 'SCHEDULED' && !when) {
        status = 'DRAFT';
        warnings.push(`"${entry.title}" was scheduled without a valid date and imported as a draft.`);
      }
      const passwordHash = entry.password ? await bcrypt.hash(entry.password, 10) : null;
      try {
        await this.db.query(
          `INSERT INTO contents (
             id, type, "postType", status, visibility, title, slug, excerpt, blocks, seo,
             "passwordHash", "publishedAt", "scheduledAt", "authorId", "siteId", "updatedAt"
           ) VALUES (
             $1, $2::"ContentType", $3, $4::"ContentStatus", $5, $6, $7, $8, $9::jsonb, '{}'::jsonb,
             $10, $11, $12, $13, $14, now()
           )`,
          [
            id,
            entry.type,
            entry.type === 'PAGE' ? 'page' : 'post',
            status,
            entry.visibility,
            entry.title,
            slug,
            entry.excerpt || null,
            JSON.stringify(entry.blocks),
            passwordHash,
            status === 'PUBLISHED' ? (when ?? new Date()) : null,
            status === 'SCHEDULED' ? when : null,
            user.sub,
            siteId,
          ],
        );
        const categoryIds = await this.ensureTerms('categories', entry.categories.map((name) => ({ name, slug: name })));
        const tagIds = entry.type === 'POST' ? await this.ensureTerms('tags', entry.tags.map((name) => ({ name, slug: name }))) : [];
        await this.linkTerms(id, categoryIds, tagIds);
        for (const [key, value] of Object.entries(entry.fields)) {
          if (isReservedMetaKey(key)) continue;
          await this.db.query(
            `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
            [newId(), id, key.slice(0, 80), JSON.stringify(value.slice(0, 5000))],
          );
        }
        imported += 1;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        warnings.push(`Skipped duplicate slug for "${entry.title}".`);
      }
    }
    await this.hooks.doAction('import.finished', {
      source: 'emdash',
      counts: sanitizeCounts({ imported, total: entries.length }),
    });
    return { imported, total: entries.length, warnings };
  }

  previewEmDash(document: unknown, mapping?: FieldMapping) {
    const entries = parseEmDash(document, mapping);
    const sample = asRecords(document)[0];
    return {
      keys: sample ? Object.keys(sample).slice(0, 100) : [],
      total: entries.length,
      preview: entries.slice(0, 5).map((entry) => ({ title: entry.title, status: entry.status, type: entry.type })),
    };
  }

  async job(id: string) {
    const row = await this.db.one(
      'SELECT id, type, status, progress, total, message, result, "updatedAt" FROM jobs WHERE id = $1',
      [id],
    );
    if (!row) throw new BadRequestException('Import job not found');
    return row;
  }

  private async runWxrImport(
    jobId: string,
    bundle: WxrBundle,
    userId: string,
    options: ImportOptions,
  ) {
    const siteId = currentSiteId();
    await this.hooks.doAction('import.started', { source: 'wxr', siteId });
    const mediaByWpId = new Map<string, string>();
    const authorCache = new Map<string, string>();
    let progress = 0;
    let imported = 0;
    let attachmentBytes = 0;
    const notes: string[] = [...(bundle.warnings ?? [])];
    for (const attachment of bundle.attachments) {
      progress += 1;
      const remaining = IMPORT_LIMITS.totalAttachmentBytes - attachmentBytes;
      if (remaining <= 0) {
        notes.push(`Attachment ${attachment.title}: skipped, total attachment budget reached`);
      } else {
        try {
          const result = await this.downloadAttachment(
            attachment.url,
            attachment.filename,
            userId,
            attachment.title,
            Math.min(IMPORT_LIMITS.attachmentBytes, remaining),
          );
          attachmentBytes += result.bytes;
          if (attachment.wpId) mediaByWpId.set(attachment.wpId, result.url);
          imported += 1;
        } catch (error) {
          notes.push(`Attachment ${attachment.title}: ${error instanceof Error ? error.message : 'skipped'}`);
        }
      }
      await this.touchJob(jobId, progress, notes.at(-1) ?? 'Attachments');
    }
    let authorsSkipped = 0;
    let redirectsSkipped = 0;
    for (const item of bundle.items) {
      progress += 1;
      for (const warning of item.warnings ?? []) notes.push(`${item.title}: ${warning}`);
      let authorId = userId;
      let updateAuthor = false;
      if (item.author) {
        if (options.createAuthors) {
          authorId = authorCache.get(item.author) ?? (await this.ensureAuthor(item.author));
          authorCache.set(item.author, authorId);
          updateAuthor = true;
        } else {
          authorsSkipped += 1;
        }
      }
      const cover = item.featuredId ? mediaByWpId.get(item.featuredId) ?? null : null;
      const existing = item.wpId ? await this.findImported(item.wpId, siteId) : null;
      const id = existing?.id ?? newId();
      const when = importItemDate(item);
      let status = item.status;
      let scheduledAt: Date | null = null;
      let publishedAt: Date | null = null;
      if (status === 'SCHEDULED') {
        if (when) {
          scheduledAt = when;
          if (when.getTime() <= Date.now()) {
            notes.push(`${item.title}: scheduled date is in the past; it will publish on the next run.`);
          }
        } else {
          status = 'DRAFT';
          notes.push(`${item.title}: future post had no valid date and imported as a draft.`);
        }
      } else if (status === 'PUBLISHED') {
        publishedAt = when ?? new Date();
        if (!when && (item.date || item.dateGmt)) {
          notes.push(`${item.title}: invalid post date; import time used instead.`);
        }
      }
      const desiredSlug = slugBase(item.slug || item.title);
      const slug =
        existing && desiredSlug === existing.slug
          ? existing.slug
          : await this.uniqueSlug(item.slug || item.title, existing?.id);
      // Password removal in WordPress must remove it here too; a password
      // visibility with no password in the file keeps the existing hash.
      const newHash =
        item.passwordHash ?? (item.password ? await bcrypt.hash(item.password, 10) : null);
      const passwordHash =
        item.visibility === 'PASSWORD' ? (newHash ?? existing?.passwordHash ?? null) : null;
      const finalAuthor = existing && !updateAuthor ? existing.authorId : authorId;
      try {
        if (existing) {
          await this.db.query(
            `UPDATE contents
             SET type = $2::"ContentType", "postType" = $3, status = $4::"ContentStatus",
                 visibility = $5, title = $6, slug = $7, excerpt = $8, blocks = $9::jsonb,
                 sticky = $10, "passwordHash" = $11, "publishedAt" = $12, "scheduledAt" = $13,
                 "coverImage" = COALESCE($14, "coverImage"), "authorId" = $15, "updatedAt" = now()
             WHERE id = $1 AND "siteId" = $16`,
            [
              existing.id, item.type, item.type === 'PAGE' ? 'page' : 'post', status,
              item.visibility, item.title, slug, item.excerpt || null,
              JSON.stringify(item.blocks ?? []), item.sticky ?? false, passwordHash,
              publishedAt ?? existing.publishedAt, scheduledAt, cover, finalAuthor, siteId,
            ],
          );
        } else {
          await this.db.query(
            `INSERT INTO contents (
               id, type, "postType", status, visibility, title, slug, excerpt, blocks, seo,
               sticky, "commentStatus", "passwordHash", "publishedAt", "scheduledAt",
               "coverImage", "authorId", "siteId", "updatedAt"
             ) VALUES (
               $1, $2::"ContentType", $3, $4::"ContentStatus", $5, $6, $7, $8, $9::jsonb, '{}'::jsonb,
               $10, 'open', $11, $12, $13, $14, $15, $16, now()
             )`,
            [
              id, item.type, item.type === 'PAGE' ? 'page' : 'post', status, item.visibility,
              item.title, slug, item.excerpt || null, JSON.stringify(item.blocks ?? []),
              item.sticky ?? false, passwordHash, publishedAt, scheduledAt, cover, authorId, siteId,
            ],
          );
        }
        const categoryIds = await this.ensureTerms('categories', item.categories);
        const tagIds = item.type === 'POST' ? await this.ensureTerms('tags', item.tags) : [];
        await this.linkTerms(id, categoryIds, tagIds);
        if (item.wpId) {
          await this.db.query(
            `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
             VALUES ($1, $2, 'wxrId', $3::jsonb)
             ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
            [newId(), id, JSON.stringify(item.wpId)],
          );
        }
        for (const meta of item.meta ?? []) {
          if (isReservedMetaKey(meta.key)) continue;
          await this.db.query(
            `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
            [newId(), id, meta.key.slice(0, 80), JSON.stringify(meta.value.slice(0, 5000))],
          );
        }
        await this.importComments(id, item);
        if (item.link) {
          if (!options.includeRedirects) {
            redirectsSkipped += 1;
          } else {
            const from = redirectFromPath(item.link);
            if (from && from !== `/${slug}` && isSafeInternalPath(from)) {
              await this.db.query(
                `INSERT INTO redirects (id, "fromPath", "toPath", "statusCode")
                 VALUES ($1, $2, $3, 301)
                 ON CONFLICT ("fromPath") DO NOTHING`,
                [newId(), from, `/${slug}`],
              );
            } else if (from && from !== `/${slug}`) {
              notes.push(`${item.title}: redirect from ${from} refused (reserved or unsafe path).`);
            }
          }
        }
        imported += 1;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        notes.push(`Skipped duplicate slug for ${item.title}`);
      }
      await this.touchJob(jobId, progress, item.title);
    }
    if (authorsSkipped > 0) {
      notes.push(
        `${authorsSkipped} item(s) kept the importing user as author; enable createAuthors to create author accounts.`,
      );
    }
    if (redirectsSkipped > 0) {
      notes.push(`${redirectsSkipped} redirect(s) skipped; enable includeRedirects to import them.`);
    }
    if (bundle.menuItems.length) {
      if (!options.includeMenus) {
        notes.push('Menu skipped; enable includeMenus to import it.');
      } else {
        const items: { label: string; url: string }[] = [];
        for (const menuItem of [...bundle.menuItems].sort((a, b) => a.order - b.order)) {
          const url = menuUrlToInternal(menuItem.url);
          if (url) items.push({ label: menuItem.title.slice(0, 200), url });
          else notes.push(`Menu item "${menuItem.title}" dropped: URL is not a safe internal path.`);
        }
        if (items.length) {
          const settings = await this.settings.getAll();
          const menus = Array.isArray(settings.menus)
            ? (settings.menus as { name?: string }[]).filter((menu) => menu?.name !== 'Imported')
            : [];
          await this.settings.updateMany({
            menus: [...menus, { name: 'Imported', items }],
            menuLocations: {
              ...(settings.menuLocations as object),
              primary: 'Imported',
            },
          });
        }
      }
    }
    await this.db.query(
      `UPDATE jobs
       SET status = 'DONE', progress = total, message = $2, result = $3::jsonb,
           payload = '{}'::jsonb, "updatedAt" = now()
       WHERE id = $1`,
      [jobId, `Imported ${imported}`, JSON.stringify({ imported, notes: notes.slice(0, 200) })],
    );
    await this.hooks.doAction('import.finished', {
      source: 'wxr',
      counts: sanitizeCounts({
        imported,
        items: bundle.items.length,
        attachments: bundle.attachments.length,
        menuItems: bundle.menuItems.length,
      }),
    });
  }

  private async importComments(contentId: string, item: WxrItem) {
    const localComments = new Map<string, string>();
    for (const comment of item.comments ?? []) {
      if (!comment.content) continue;
      const body = comment.content.slice(0, 10_000);
      const email = (comment.email || '').slice(0, 320);
      const status = comment.status ?? (comment.approved ? 'APPROVED' : 'PENDING');
      const createdAt =
        parseImportDate(comment.dateGmt, true) ?? parseImportDate(comment.date, false);
      // Match an already-imported comment by author email + timestamp when
      // available so an edited comment updates instead of duplicating.
      const existing = createdAt
        ? await this.db.one<{ id: string }>(
            `SELECT id FROM comments
             WHERE "contentId" = $1 AND COALESCE("guestEmail", '') = $2 AND "createdAt" = $3
             LIMIT 1`,
            [contentId, email, createdAt],
          )
        : await this.db.one<{ id: string }>(
            `SELECT id FROM comments
             WHERE "contentId" = $1 AND body = $2 AND COALESCE("guestEmail", '') = $3
             LIMIT 1`,
            [contentId, body, email],
          );
      let commentId = existing?.id;
      if (commentId) {
        await this.db.query(
          `UPDATE comments
           SET "guestName" = $2, body = $3, status = $4::"CommentStatus"
           WHERE id = $1`,
          [commentId, (comment.author || 'Imported').slice(0, 200), body, status],
        );
      } else {
        commentId = newId();
        await this.db.query(
          `INSERT INTO comments (id, "contentId", "guestName", "guestEmail", body, status, "createdAt")
           VALUES ($1, $2, $3, $4, $5, $6::"CommentStatus", COALESCE($7, now()))`,
          [
            commentId, contentId, (comment.author || 'Imported').slice(0, 200),
            email, body, status, createdAt,
          ],
        );
      }
      if (comment.wpId) localComments.set(comment.wpId, commentId);
    }
    for (const comment of item.comments ?? []) {
      if (!comment.wpId || !comment.parent || comment.parent === '0') continue;
      const local = localComments.get(comment.wpId);
      const parent = localComments.get(comment.parent);
      if (local && parent && local !== parent) {
        await this.db.query('UPDATE comments SET "parentId" = $2 WHERE id = $1', [local, parent]);
      }
    }
  }

  private async touchJob(id: string, progress: number, message: string) {
    await this.db.query(
      `UPDATE jobs SET progress = $2, message = $3, "updatedAt" = now() WHERE id = $1`,
      [id, progress, message.slice(0, 200)],
    );
  }

  private async downloadAttachment(
    url: string,
    filename: string,
    uploaderId: string,
    title: string,
    maxBytes: number,
  ): Promise<{ url: string; bytes: number }> {
    const response = await requestPublic(url, {
      timeoutMs: 15_000,
      maxBytes,
      allowedPorts: [80, 443],
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
    const bytes = response.body;
    const detected = detectUpload(bytes);
    if (!detected) throw new Error('attachment type is not allowed');
    const safe = `${filename.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 60) || 'file'}${detected.ext}`;
    const stored = `${Date.now()}-${newId().slice(0, 8)}-${safe}`;
    const dir = process.env.UPLOAD_DIR ?? 'uploads';
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, stored);
    writeFileSync(filePath, bytes);
    // Route through the same storage driver as normal uploads: with
    // STORAGE_DRIVER=s3 the object is published to the bucket and the public
    // URL points there; locally it stays under /uploads.
    const publicUrl = await publishObject(stored, filePath, detected.mime).catch(
      () => publicUrlFor(stored),
    );
    const id = newId();
    await this.db.query(
      `INSERT INTO media (id, filename, url, "mimeType", size, alt, sizes, "storageKey", "uploaderId", "siteId")
       VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $7, $8, $9)`,
      [
        id, stored, publicUrl, detected.mime, bytes.length,
        title.slice(0, 500) || null, stored, uploaderId, currentSiteId(),
      ],
    );
    // Derivatives are generated by the media worker when Redis is available.
    await enqueue('media', { mediaId: id }, { jobId: `media-${id}`, attempts: 3, backoffMs: 5000 }).catch(
      () => false,
    );
    return { url: publicUrl, bytes: bytes.length };
  }

  private async ensureAuthor(name: string) {
    const slug = slugify(name, { lower: true, strict: true }) || 'author';
    const suffix = createHash('sha256').update(name.trim().toLowerCase()).digest('hex').slice(0, 8);
    const email = `wxr-${slug}-${suffix}@import.openpress.local`;
    const existing = await this.db.one<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) return existing.id;
    const id = newId();
    await this.db.query(
      `INSERT INTO users (id, email, name, role, "passwordHash", "updatedAt")
       VALUES ($1, $2, $3, 'AUTHOR', $4, now())`,
      [id, email, name.slice(0, 80), await bcrypt.hash(newId(), 10)],
    );
    return id;
  }

  /** Re-import identity, scoped to the current site. */
  private async findImported(wpId: string, siteId: string) {
    return this.db.one<{
      id: string;
      slug: string;
      authorId: string;
      passwordHash: string | null;
      publishedAt: Date | null;
    }>(
      `SELECT c.id, c.slug, c."authorId", c."passwordHash", c."publishedAt"
       FROM content_meta meta
       JOIN contents c ON c.id = meta."contentId"
       WHERE meta."metaKey" = 'wxrId' AND meta."metaValue" = $1::jsonb AND c."siteId" = $2
       LIMIT 1`,
      [JSON.stringify(wpId), siteId],
    );
  }

  private async linkTerms(contentId: string, categoryIds: string[], tagIds: string[]) {
    await this.db.query('DELETE FROM "_ContentCategories" WHERE "B" = $1', [contentId]);
    if (categoryIds.length) {
      await this.db.query(
        `INSERT INTO "_ContentCategories" ("A", "B")
         SELECT category_id, $1 FROM unnest($2::text[]) AS category_id
         ON CONFLICT DO NOTHING`,
        [contentId, categoryIds],
      );
    }
    await this.db.query('DELETE FROM "_ContentTags" WHERE "A" = $1', [contentId]);
    if (tagIds.length) {
      await this.db.query(
        `INSERT INTO "_ContentTags" ("A", "B")
         SELECT $1, tag_id FROM unnest($2::text[]) AS tag_id
         ON CONFLICT DO NOTHING`,
        [contentId, tagIds],
      );
    }
  }

  private async ensureTerms(table: 'categories' | 'tags', terms: { slug: string; name: string }[]) {
    const siteId = currentSiteId();
    const ids: string[] = [];
    for (const term of terms.slice(0, 50)) {
      const slug = slugify(term.slug || term.name, { lower: true, strict: true }).slice(0, 200);
      if (!slug) continue;
      const existing = await this.db.one<{ id: string }>(
        `SELECT id FROM ${table} WHERE slug = $1 AND "siteId" = $2`,
        [slug, siteId],
      );
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      const created = await this.db.one<{ id: string }>(
        table === 'categories'
          ? `INSERT INTO categories (id, name, slug, "siteId") VALUES ($1, $2, $3, $4) RETURNING id`
          : `INSERT INTO tags (id, name, slug, "siteId") VALUES ($1, $2, $3, $4) RETURNING id`,
        [newId(), (term.name || slug).slice(0, 200), slug, siteId],
      );
      if (created) ids.push(created.id);
    }
    return ids;
  }

  /**
   * Site-scoped slug allocation via the shared slug policy (db/slug.ts):
   * non-Latin titles keep their letters and reserved slugs are suffixed,
   * exactly like content created through the editor.
   */
  private async uniqueSlug(source: string, excludeId?: string) {
    const siteId = currentSiteId();
    return findUniqueSlug(source, 'untitled', async (slug) => {
      if (RESERVED_PATH_SEGMENTS.has(slug)) return true;
      const clash = await this.db.one<{ id: string }>(
        'SELECT id FROM contents WHERE slug = $1 AND "siteId" = $2 AND ($3::text IS NULL OR id <> $3)',
        [slug, siteId, excludeId ?? null],
      );
      return Boolean(clash);
    });
  }
}

function asRecords(document: unknown) {
  if (!document || typeof document !== 'object') return [] as Record<string, unknown>[];
  const root = document as Record<string, unknown>;
  for (const key of ['entries', 'posts', 'items', 'records', 'documents']) {
    if (Array.isArray(root[key])) return root[key] as Record<string, unknown>[];
  }
  return [];
}

/** Path part of an imported permalink, for use as a redirect source. */
function redirectFromPath(link: string) {
  try {
    const path = /^https?:\/\//i.test(link) ? new URL(link).pathname : link;
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || path.includes('\\')) {
      return '';
    }
    return decodeURIComponent(path).replace(/\/$/, '') || '/';
  } catch {
    return '';
  }
}
