import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { execFile } from 'child_process';
import { access, copyFile, open, rename, unlink } from 'fs/promises';
import { randomBytes } from 'crypto';
import { promisify } from 'util';
import { basename, extname, join, resolve, sep } from 'path';
import sharp from 'sharp';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { buildSrcSet } from '../cms/publishing';
import { enqueue } from '../jobs/queue';
import {
  clampCrop,
  derivativeFilename,
  derivativeFormatsFor,
  plannedSizes,
  presentDerivatives,
  resizeOptions,
  sizeSpecFromSettings,
  sizeVariantFilename,
  PlannedSize,
  SizeSpec,
} from './image-sizes';
import { downloadObject, publishObject, publicUrlFor, removeObject, storageDriver } from './storage';
import { currentSiteId } from '../sites/site-context';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { buildMediaQuery, MediaQueryInput } from './media-query';
import { pdfPreviewArgs } from './pdf-preview';
import { detectUpload } from './upload-sniff';
import { metadataFromSharp, StoredMediaMetadata } from './exif';
import { resolveUploadLimitMb, uploadLimitBytes, uploadTooLargeMessage } from './upload-limit';
import { findUniqueSlug } from '../db/slug';

const execFileAsync = promisify(execFile);

const MEDIA_COLUMNS = `m.id, m.filename, m.url, m."mimeType", m.size, m.width, m.height,
  m.alt, m.caption, m.sizes, m."focalX", m."focalY", m."storageKey", m."uploaderId", m."createdAt",
  m.slug, m."deletedAt", m."originalKey", m.metadata, m."parentId"`;

const RASTER = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);

export interface MediaActor {
  userId: string;
  editOthers: boolean;
}

type SizeFile = {
  url: string;
  width: number;
  height: number;
  filename: string;
  formats?: { webp?: { url: string; filename: string }; avif?: { url: string; filename: string } };
};

@Injectable()
export class MediaService {
  private readonly logger = new Logger('Media');

  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  private assertCanModify(actor: MediaActor | undefined, uploaderId: string) {
    if (!actor) return; // internal/system call (worker, import)
    if (actor.userId !== uploaderId && !actor.editOthers) {
      throw new ForbiddenException('You can only edit your own media');
    }
  }

  private assertNotTrashed(deletedAt: unknown) {
    if (deletedAt) {
      throw new BadRequestException('This media item is in the trash; restore it before editing');
    }
  }

  /**
   * Keep the pre-edit original under `<stem>-original<ext>` the first time
   * an image is edited (crop/rotate/flip/resize), so restore-original can
   * swap it back. Later edits keep the earliest original.
   */
  private async backupOriginal(
    id: string,
    filename: string,
    mimeType: string,
    existingKey: string | null,
  ): Promise<string | null> {
    if (existingKey) return existingKey;
    const ext = extname(filename);
    const key = `${basename(filename, ext)}-original${ext}`;
    if (key === filename) return null;
    const source = await this.ensureLocalFile(filename);
    await copyFile(source, this.filePath(key));
    await publishObject(key, this.filePath(key), mimeType).catch(() => undefined);
    await this.db.query(
      'UPDATE media SET "originalKey" = $2 WHERE id = $1 AND "originalKey" IS NULL',
      [id, key],
    );
    return key;
  }

  /**
   * Swap the current file with the backed-up original and regenerate
   * derivatives. Swapping (not copying) keeps the edit recoverable:
   * restoring again swaps the edited version back.
   */
  async restoreOriginal(id: string, actor?: MediaActor) {
    const media = await this.db.one<{
      filename: string;
      mimeType: string;
      originalKey: string | null;
      uploaderId: string;
      deletedAt: string | null;
    }>(
      'SELECT filename, "mimeType", "originalKey", "uploaderId", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    this.assertNotTrashed(media.deletedAt);
    if (!media.originalKey) {
      throw new BadRequestException('No original backup exists for this media item');
    }
    const currentPath = await this.ensureLocalFile(media.filename);
    const originalPath = await this.ensureLocalFile(media.originalKey);
    const swap = `${currentPath}.swap-${randomBytes(6).toString('hex')}`;
    await copyFile(currentPath, swap);
    try {
      await copyFile(originalPath, currentPath);
      await copyFile(swap, originalPath);
    } finally {
      await unlink(swap).catch(() => undefined);
    }
    await publishObject(media.filename, currentPath, media.mimeType).catch(() => undefined);
    await publishObject(media.originalKey, originalPath, media.mimeType).catch(() => undefined);
    const restored = await this.regenerate(id, actor);
    await this.hooks.doAction('media.original_restored', restored);
    return restored;
  }

  private async ensureLocalFile(filename: string) {
    const path = this.filePath(filename);
    const exists = await access(path).then(() => true).catch(() => false);
    if (!exists && !(await downloadObject(filename, path))) {
      throw new BadRequestException('Media file is not available on this server');
    }
    return path;
  }

  async findAll(input: Omit<MediaQueryInput, 'siteId'> & { viewerId?: string } = {}) {
    const siteId = currentSiteId();
    const built = buildMediaQuery({ ...input, siteId });
    const [items, total, views, months, mimeTypes] = await Promise.all([
      this.db.query<Record<string, unknown>>(
        `SELECT ${MEDIA_COLUMNS},
                json_build_object('id', u.id, 'name', u.name) AS uploader
         FROM media m
         JOIN users u ON u.id = m."uploaderId"
         WHERE ${built.where}
         ${built.order}
         LIMIT $${built.params.length + 1} OFFSET $${built.params.length + 2}`,
        [...built.params, built.perPage, built.offset],
      ),
      this.db.one<{ count: number }>(
        `SELECT count(*)::int AS count FROM media m WHERE ${built.where}`,
        built.params,
      ),
      this.db.one<{ all: number; mine: number; image: number; audio: number; video: number; document: number; other: number; trash: number }>(
        `SELECT
           count(*) FILTER (WHERE m."deletedAt" IS NULL)::int AS all,
           count(*) FILTER (WHERE m."deletedAt" IS NULL AND m."uploaderId" = $2)::int AS mine,
           count(*) FILTER (WHERE m."deletedAt" IS NULL AND m."mimeType" LIKE 'image/%')::int AS image,
           count(*) FILTER (WHERE m."deletedAt" IS NULL AND m."mimeType" LIKE 'audio/%')::int AS audio,
           count(*) FILTER (WHERE m."deletedAt" IS NULL AND m."mimeType" LIKE 'video/%')::int AS video,
           count(*) FILTER (WHERE m."deletedAt" IS NULL AND (m."mimeType" LIKE 'application/%' OR m."mimeType" LIKE 'text/%'))::int AS document,
           count(*) FILTER (WHERE m."deletedAt" IS NULL AND m."mimeType" NOT LIKE 'image/%' AND m."mimeType" NOT LIKE 'audio/%' AND m."mimeType" NOT LIKE 'video/%' AND m."mimeType" NOT LIKE 'application/%' AND m."mimeType" NOT LIKE 'text/%')::int AS other,
           count(*) FILTER (WHERE m."deletedAt" IS NOT NULL)::int AS trash
         FROM media m
         WHERE m."siteId" = $1`,
        [siteId, input.viewerId ?? ''],
      ),
      this.db.query<{ value: string; label: string; count: number }>(
        `SELECT to_char(date_trunc('month', m."createdAt"), 'YYYYMM') AS value,
                to_char(date_trunc('month', m."createdAt"), 'FMMonth YYYY') AS label,
                count(*)::int AS count
         FROM media m
         WHERE m."siteId" = $1 AND m."deletedAt" IS NULL
         GROUP BY 1, 2
         ORDER BY 1 DESC`,
        [siteId],
      ),
      this.db.query<{ mimeType: string; count: number }>(
        `SELECT m."mimeType" AS "mimeType", count(*)::int AS count
         FROM media m
         WHERE m."siteId" = $1 AND m."deletedAt" IS NULL
         GROUP BY 1
         ORDER BY 2 DESC, 1 ASC`,
        [siteId],
      ),
    ]);
    const count = total?.count ?? 0;
    return {
      items: items.map((item) => this.present(item)),
      total: count,
      page: built.page,
      perPage: built.perPage,
      totalPages: Math.max(1, Math.ceil(count / built.perPage)),
      views: views ?? { all: 0, mine: 0, image: 0, audio: 0, video: 0, document: 0, other: 0, trash: 0 },
      months,
      mimeTypes,
    };
  }

  async findOne(id: string, siteId = currentSiteId()) {
    const media = await this.db.one<Record<string, unknown>>(
      `SELECT ${MEDIA_COLUMNS} FROM media m WHERE m.id = $1 AND m."siteId" = $2`,
      [id, siteId],
    );
    if (!media) throw new NotFoundException('Media not found');
    return this.present(media);
  }

  /**
   * Effective upload limit (MB) for the current site: the network admin's
   * `uploadLimitMb` ceiling, optionally lowered by a per-site
   * `uploadLimitMb` in site_options. See upload-limit.ts.
   */
  async uploadLimitMb(siteId = currentSiteId()): Promise<number> {
    const [network, site] = await Promise.all([
      this.db
        .one<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'uploadLimitMb'`)
        .catch(() => null),
      this.db
        .one<{ value: unknown }>(
          `SELECT value FROM site_options WHERE "siteId" = $1 AND key = 'uploadLimitMb'`,
          [siteId],
        )
        .catch(() => null),
    ]);
    return resolveUploadLimitMb({ network: network?.value, site: site?.value });
  }

  async assertWithinUploadLimit(sizeBytes: number, siteId = currentSiteId()) {
    const limitMb = await this.uploadLimitMb(siteId);
    if (sizeBytes > uploadLimitBytes(limitMb)) {
      throw new PayloadTooLargeException(uploadTooLargeMessage(sizeBytes, limitMb));
    }
    return limitMb;
  }

  async create(file: Express.Multer.File, uploaderId: string, alt?: string) {
    // Per-site upload limit (network ceiling, site may lower): reject
    // before sniffing/renaming so nothing is published or stored.
    await this.assertWithinUploadLimit(file.size);
    await this.acceptUpload(file);
    const filteredName = await this.hooks.applyFilters('media.filename', file.filename, { mimeType: file.mimetype, size: file.size });
    if (typeof filteredName === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(filteredName) && extname(filteredName).toLowerCase() === extname(file.filename).toLowerCase()) file.filename = filteredName;
    const id = newId();
    // Publish before the row exists: a storage failure leaves no orphan row.
    let url = publicUrlFor(file.filename);
    if (storageDriver() === 's3') {
      url = await publishObject(file.filename, file.path, file.mimetype);
    }
    const siteId = currentSiteId();
    const slug = await findUniqueSlug(
      basename(file.originalname || file.filename, extname(file.originalname || file.filename)),
      'attachment',
      async (candidate) =>
        Boolean(
          await this.db.one('SELECT id FROM media WHERE slug = $1 AND "siteId" = $2', [
            candidate,
            siteId,
          ]),
        ),
    ).catch(() => id);
    const metadata = RASTER.has(file.mimetype)
      ? await sharp(file.path)
          .metadata()
          .then((meta) => metadataFromSharp(meta))
          .catch(() => ({}) as StoredMediaMetadata)
      : {};
    try {
      await this.db.query(
        `INSERT INTO media (
           id, filename, url, "mimeType", size, alt, sizes, "storageKey", "uploaderId", "siteId", slug, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $2, $7, $8, $9, $10::jsonb)`,
        [
          id,
          file.filename,
          url,
          file.mimetype,
          file.size,
          alt?.slice(0, 500) ?? null,
          uploaderId,
          siteId,
          slug,
          JSON.stringify(metadata),
        ],
      );
    } catch (error) {
      await removeObject(file.filename);
      throw error;
    }
    try {
      const queued = await enqueue('media', { mediaId: id, siteId: currentSiteId() }, { jobId: `media-${id}`, attempts: 3, backoffMs: 5000 });
      if (!queued) await this.regenerate(id);
    } catch (error) {
      // Row + original are valid; sizes can be regenerated later.
      this.logger.warn(`Could not queue media sizes for ${id}: ${String(error)}`);
    }
    const created = await this.findOne(id);
    await this.hooks.doAction('media.uploaded', created);
    return created;
  }

  async update(id: string, input: { alt?: string; caption?: string; focalX?: number; focalY?: number }, actor?: MediaActor) {
    const owner = await this.db.one<{ uploaderId: string; deletedAt: string | null }>(
      'SELECT "uploaderId", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!owner) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, owner.uploaderId);
    this.assertNotTrashed(owner.deletedAt);
    const sets: string[] = [];
    const params: unknown[] = [];
    if (input.alt !== undefined) {
      params.push(input.alt);
      sets.push(`alt = $${params.length}`);
    }
    if (input.caption !== undefined) {
      params.push(input.caption);
      sets.push(`caption = $${params.length}`);
    }
    if (input.focalX !== undefined) {
      params.push(clampUnit(input.focalX));
      sets.push(`"focalX" = $${params.length}`);
    }
    if (input.focalY !== undefined) {
      params.push(clampUnit(input.focalY));
      sets.push(`"focalY" = $${params.length}`);
    }
    if (sets.length === 0) throw new BadRequestException('Nothing to update');
    params.push(id, currentSiteId());
    const media = await this.db.one(
      `UPDATE media SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND "siteId" = $${params.length}
       RETURNING id, filename, url, "mimeType", size, width, height, alt, caption, sizes, "uploaderId", "createdAt"`,
      params,
    );
    if (!media) throw new NotFoundException('Media not found');
    const updated = await this.findOne(id);
    await this.hooks.doAction('media.updated', updated);
    return updated;
  }

  async transform(id: string, input: { rotate?: number; flip?: 'horizontal' | 'vertical'; width?: number; height?: number }, actor?: MediaActor) {
    const media = await this.db.one<{ filename: string; mimeType: string; sizes: Record<string, SizeFile>; uploaderId: string; originalKey: string | null; deletedAt: string | null }>(
      'SELECT filename, "mimeType", sizes, "uploaderId", "originalKey", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    this.assertNotTrashed(media.deletedAt);
    if (!RASTER.has(media.mimeType)) throw new BadRequestException('Only raster images can be edited');
    const path = await this.ensureLocalFile(media.filename);
    let pipeline = sharp(path, { animated: false });
    if (input.rotate) pipeline = pipeline.rotate(input.rotate);
    if (input.flip === 'horizontal') pipeline = pipeline.flop();
    if (input.flip === 'vertical') pipeline = pipeline.flip();
    if (input.width || input.height) {
      pipeline = pipeline.resize({
        width: input.width,
        height: input.height,
        fit: 'inside',
        withoutEnlargement: false,
      });
    }
    const temp = `${path}.edit-${randomBytes(6).toString('hex')}`;
    await pipeline.toFile(temp);
    await this.backupOriginal(id, media.filename, media.mimeType, media.originalKey);
    await copyFile(path, `${path}.orig`);
    try {
      await rename(temp, path);
      const result = await this.regenerate(id, actor);
      await unlink(`${path}.orig`).catch(() => undefined);
      return result;
    } catch (error) {
      await rename(`${path}.orig`, path).catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  async regenerate(id: string, actor?: MediaActor) {
    // Worker calls have no site context: resolve the site from the row.
    const media = await this.db.one<{ filename: string; mimeType: string; sizes: Record<string, SizeFile>; uploaderId: string; siteId: string; deletedAt: string | null }>(
      'SELECT filename, "mimeType", sizes, "uploaderId", "siteId", "deletedAt" FROM media WHERE id = $1',
      [id],
    );
    if (!media) throw new NotFoundException('Media not found');
    if (actor && media.siteId !== currentSiteId()) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    if (actor) this.assertNotTrashed(media.deletedAt);
    const path = await this.ensureLocalFile(media.filename);
    const derived = await this.derivatives(path, media.filename, media.mimeType);
    await this.removeStaleSizeFiles(media.sizes, derived.sizes);
    const { stat } = await import('fs/promises');
    const fileStat = await stat(path).catch(() => null);
    await this.db.query(
      `UPDATE media SET url = $2, width = $3, height = $4, sizes = $5::jsonb, size = COALESCE($6, size), "storageKey" = $7,
         metadata = CASE WHEN $9::jsonb = '{}'::jsonb THEN metadata ELSE $9::jsonb END
       WHERE id = $1 AND "siteId" = $8`,
      [
        id,
        derived.url,
        derived.width,
        derived.height,
        JSON.stringify(derived.sizes),
        fileStat?.size ?? null,
        media.filename,
        media.siteId,
        JSON.stringify(derived.metadata ?? {}),
      ],
    );
    return this.findOne(id, media.siteId);
  }

  async crop(id: string, box: { x: number; y: number; width: number; height: number }, actor?: MediaActor) {
    const media = await this.db.one<{
      id: string;
      filename: string;
      mimeType: string;
      width: number | null;
      height: number | null;
      sizes: Record<string, SizeFile>;
      uploaderId: string;
      originalKey: string | null;
      deletedAt: string | null;
    }>(
      'SELECT id, filename, "mimeType", width, height, sizes, "uploaderId", "originalKey", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    this.assertNotTrashed(media.deletedAt);
    if (!RASTER.has(media.mimeType) || !media.width || !media.height) {
      throw new BadRequestException('Only raster images can be cropped');
    }
    const region = clampCrop({ width: media.width, height: media.height }, box);
    if (!region) throw new BadRequestException('Crop is outside the image');
    const path = await this.ensureLocalFile(media.filename);
    const temp = `${path}.crop-${randomBytes(6).toString('hex')}`;
    await sharp(path).extract(region).toFile(temp);
    await this.backupOriginal(id, media.filename, media.mimeType, media.originalKey);
    await copyFile(path, `${path}.orig`);
    let derived;
    try {
      await rename(temp, path);
      derived = await this.derivatives(path, media.filename, media.mimeType);
    } catch (error) {
      await rename(`${path}.orig`, path).catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await unlink(`${path}.orig`).catch(() => undefined);
    await this.removeStaleSizeFiles(media.sizes, derived.sizes);
    const { stat } = await import('fs/promises');
    const fileStat = await stat(path);
    const updated = await this.db.one(
      `UPDATE media
       SET width = $2, height = $3, sizes = $4::jsonb, size = $5
       WHERE id = $1 AND "siteId" = $6
       RETURNING id, filename, url, "mimeType", size, width, height, alt, caption, sizes, "uploaderId", "createdAt"`,
      [id, derived.width, derived.height, JSON.stringify(derived.sizes), fileStat.size, currentSiteId()],
    );
    void updated;
    return this.findOne(id);
  }

  /** Soft delete: move to trash. Files and derivatives stay until permanent delete. */
  async remove(id: string, actor?: MediaActor) {
    const existing = await this.db.one<{ uploaderId: string; deletedAt: string | null }>(
      'SELECT "uploaderId", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!existing) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, existing.uploaderId);
    if (existing.deletedAt) return { id, trashed: true };
    await this.db.query(
      'UPDATE media SET "deletedAt" = now() WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    await this.hooks.doAction('media.trashed', { id });
    return { id, trashed: true };
  }

  /** Restore a trashed item back into the library. */
  async restore(id: string, actor?: MediaActor) {
    const existing = await this.db.one<{ uploaderId: string; deletedAt: string | null }>(
      'SELECT "uploaderId", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!existing) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, existing.uploaderId);
    if (!existing.deletedAt) throw new BadRequestException('This media item is not in the trash');
    await this.db.query(
      'UPDATE media SET "deletedAt" = NULL WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    const restored = await this.findOne(id);
    await this.hooks.doAction('media.restored', restored);
    return restored;
  }

  /** Permanent delete: row, original, backup original, and derivatives. Trash only. */
  async removePermanent(id: string, actor?: MediaActor) {
    const existing = await this.db.one<{ uploaderId: string; deletedAt: string | null }>(
      'SELECT "uploaderId", "deletedAt" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!existing) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, existing.uploaderId);
    if (!existing.deletedAt) {
      throw new BadRequestException('Move this media item to the trash before deleting it permanently');
    }
    const media = await this.db.one<{
      id: string;
      filename: string;
      sizes: Record<string, SizeFile>;
      storageKey: string | null;
      originalKey: string | null;
    }>(
      'DELETE FROM media WHERE id = $1 AND "siteId" = $2 RETURNING id, filename, sizes, "storageKey", "originalKey"',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    await unlink(this.filePath(media.filename)).catch(() => {});
    await removeObject(media.storageKey || media.filename);
    if (media.storageKey && media.storageKey !== media.filename) await removeObject(media.filename);
    if (media.originalKey) {
      await unlink(this.filePath(media.originalKey)).catch(() => {});
      await removeObject(media.originalKey);
    }
    await this.removeSizeFiles(media.sizes);
    await this.hooks.doAction('media.deleted', { id: media.id, filename: media.filename });
    return { id: media.id, deleted: true };
  }

  async removeMany(
    ids: string[],
    actor?: MediaActor,
    mode: 'trash' | 'restore' | 'permanent' = 'trash',
  ) {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 100);
    const removed: string[] = [];
    for (const id of unique) {
      try {
        if (mode === 'restore') await this.restore(id, actor);
        else if (mode === 'permanent') await this.removePermanent(id, actor);
        else await this.remove(id, actor);
        removed.push(id);
      } catch (error) {
        if (
          !(error instanceof NotFoundException) &&
          !(error instanceof ForbiddenException) &&
          !(error instanceof BadRequestException)
        ) {
          throw error;
        }
      }
    }
    return { removed };
  }

  /**
   * Public attachment lookup by slug or id (current site, not trashed).
   * EXIF/metadata, storage keys, and uploader identity never leave here.
   * Parent is the explicit parentId when set, else the newest published
   * public post/page whose cover or blocks reference this file.
   */
  async findPublicAttachment(slugOrId: string) {
    const key = slugOrId.trim();
    if (!key || key.length > 200) throw new NotFoundException('Attachment not found');
    const media = await this.db.one<Record<string, unknown>>(
      `SELECT ${MEDIA_COLUMNS} FROM media m
       WHERE m."siteId" = $2 AND m."deletedAt" IS NULL AND (m.slug = $1 OR m.id = $1)`,
      [key, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Attachment not found');
    const parent = await this.db
      .one<{ title: string; slug: string }>(
        `SELECT c.title, c.slug FROM contents c
         WHERE c."siteId" = $3 AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
           AND (c.id = $1 OR ($2 <> '' AND (c."coverImage" = $2 OR position($2 in c.blocks::text) > 0)))
         ORDER BY (c.id = $1) DESC, c."updatedAt" DESC
         LIMIT 1`,
        [media.parentId ?? null, String(media.url ?? ''), currentSiteId()],
      )
      .catch(() => null);
    return {
      ...this.presentPublic(media),
      parent: parent ? { title: parent.title, slug: parent.slug, url: `/${parent.slug}` } : null,
    };
  }

  private async derivatives(
    path: string,
    filename: string,
    mimeType: string,
  ): Promise<{ width: number | null; height: number | null; sizes: Record<string, SizeFile>; url: string; metadata?: StoredMediaMetadata }> {
    const originalUrl = await publishObject(filename, path, mimeType).catch(() => publicUrlFor(filename));
    if (mimeType === 'application/pdf') return this.pdfThumbnail(path, filename, originalUrl);
    if (!RASTER.has(mimeType)) return { width: null as number | null, height: null as number | null, sizes: {}, url: originalUrl };
    try {
      const image = sharp(path, { animated: false });
      const meta = await image.metadata();
      const metadata = metadataFromSharp(meta);
      const width = meta.width ?? null;
      const height = meta.height ?? null;
      if (!width || !height) return { width, height, sizes: {}, url: originalUrl };
      const widths = await this.sizeSpec();
      const sizes: Record<string, SizeFile> = {};
      const ext = extname(filename);
      const stem = basename(filename, ext);
      for (const planned of plannedSizes(width, widths, height)) {
        const variant = sizeVariantFilename(stem, planned.name, ext);
        const out = this.filePath(variant);
        const tempOut = `${out}.tmp-${randomBytes(6).toString('hex')}`;
        const info = await sharp(path).resize(resizeOptions(planned)).toFile(tempOut);
        await rename(tempOut, out);
        const formats = await this.writeFormats(path, stem, planned.name, planned, mimeType);
        sizes[planned.name] = {
          url: await publishObject(variant, out, mimeType),
          width: info.width,
          height: info.height,
          filename: variant,
          formats,
        };
      }
      // Full-size WebP/AVIF too, so even images smaller than every
      // registered size (no resized variants) get modern formats.
      // `filename` stays empty: the full entry points at the original
      // file, which stale-derivative cleanup must never delete.
      const fullFormats = await this.writeFormats(path, stem, 'full', { name: 'large', width }, mimeType);
      if (Object.keys(fullFormats).length > 0) {
        sizes.full = { url: originalUrl, width, height, filename: '', formats: fullFormats };
      }
      return { width, height, sizes, url: originalUrl, metadata };
    } catch (error) {
      this.logger.warn(`Could not build image sizes for ${filename}: ${error}`);
      return { width: null, height: null, sizes: {}, url: originalUrl };
    }
  }

  private async pdfThumbnail(
    path: string,
    filename: string,
    originalUrl: string,
  ): Promise<{ width: number | null; height: number | null; sizes: Record<string, SizeFile>; url: string }> {
    const stem = basename(filename, extname(filename));
    const prefix = this.filePath(`${stem}-pdf`);
    try {
      await execFileAsync('pdftoppm', pdfPreviewArgs(path, prefix));
      const rendered = `${prefix}.png`;
      const thumbName = `${stem}-thumbnail.png`;
      const thumbPath = this.filePath(thumbName);
      const info = await sharp(rendered).resize({ width: 150, withoutEnlargement: true }).png().toFile(thumbPath);
      await unlink(rendered).catch(() => {});
      const formats = await this.writeFormats(thumbPath, stem, 'thumbnail', { name: 'thumbnail', width: info.width }, 'image/png');
      return {
        width: info.width,
        height: info.height,
        sizes: {
          thumbnail: {
            url: await publishObject(thumbName, thumbPath, 'image/png'),
            width: info.width,
            height: info.height,
            filename: thumbName,
            formats,
          },
        },
        url: originalUrl,
      };
    } catch (error) {
      this.logger.warn(`Could not render a PDF thumbnail for ${filename}: ${error}`);
      return { width: null, height: null, sizes: {}, url: originalUrl };
    }
  }

  /**
   * WebP + AVIF derivatives for one size. Each format is isolated: an
   * AVIF encoder failure (or any single-format error) skips that format
   * and keeps the resized variant and the other format, instead of
   * losing the whole size set.
   */
  private async writeFormats(path: string, stem: string, name: string, planned: PlannedSize, mimeType: string) {
    const formats: NonNullable<SizeFile['formats']> = {};
    for (const format of derivativeFormatsFor(mimeType)) {
      const filename = derivativeFilename(stem, name, format);
      const out = this.filePath(filename);
      const tempOut = `${out}.tmp-${randomBytes(6).toString('hex')}`;
      try {
        const pipeline = sharp(path).resize(resizeOptions(planned));
        if (format === 'webp') pipeline.webp({ quality: 82 });
        else pipeline.avif({ quality: 55, effort: 3 });
        await pipeline.toFile(tempOut);
        await rename(tempOut, out);
        formats[format] = { filename, url: await publishObject(filename, out, `image/${format}`) };
      } catch (error) {
        await unlink(tempOut).catch(() => undefined);
        this.logger.warn(`Could not build ${format} derivative ${filename}: ${error}`);
      }
    }
    return formats;
  }

  private present(media: Record<string, unknown>) {
    const sizes = (media.sizes ?? {}) as Record<string, SizeFile>;
    const full = { url: String(media.url ?? ''), width: Number(media.width) || null };
    const { storageKey: _storageKey, originalKey, metadata, ...rest } = media;
    const stored = (metadata ?? {}) as StoredMediaMetadata;
    const srcset = buildSrcSet(full, sizes, 'original');
    return {
      ...rest,
      // Admin-only: EXIF (GPS coordinates are never stored) + whether a
      // restore-original backup exists. The backup key itself stays private.
      metadata: stored,
      exif: stored.exif ?? null,
      hasOriginal: Boolean(originalKey),
      srcset,
      // When the original already is WebP/AVIF the variants carry that
      // format natively, so the original srcset is the format srcset.
      webpSrcset: media.mimeType === 'image/webp' ? srcset : buildSrcSet(full, sizes, 'webp'),
      avifSrcset: media.mimeType === 'image/avif' ? srcset : buildSrcSet(full, sizes, 'avif'),
      derivatives: presentDerivatives(sizes),
    };
  }

  /** Public attachment shape: no EXIF/metadata, keys, trash or uploader state. */
  private presentPublic(media: Record<string, unknown>) {
    const presented = this.present(media) as Record<string, unknown>;
    const {
      metadata: _metadata,
      exif: _exif,
      hasOriginal: _hasOriginal,
      deletedAt: _deletedAt,
      parentId: _parentId,
      uploaderId: _uploaderId,
      focalX: _focalX,
      focalY: _focalY,
      ...publicMedia
    } = presented;
    return publicMedia;
  }

  private async sizeSpec(): Promise<SizeSpec> {
    // Media settings depth: widths + heights (0 = proportional) + crop
    // flags, per-site overlay first, then global settings.
    const keys = [
      'thumbnailSize',
      'mediumSize',
      'largeSize',
      'thumbnailHeight',
      'mediumHeight',
      'largeHeight',
      'thumbnailCrop',
      'mediumCrop',
      'largeCrop',
    ];
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM site_options WHERE "siteId" = $2 AND key = ANY($1::text[])
       UNION ALL
       SELECT key, value FROM settings WHERE key = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM site_options so WHERE so."siteId" = $2 AND so.key = settings.key)`,
      [keys, currentSiteId()],
    ).catch(() =>
      this.db.query<{ key: string; value: unknown }>(
        `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
        [keys],
      ),
    );
    const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    return sizeSpecFromSettings(stored);
  }

  async terms(mediaId: string) {
    const media = await this.db.one('SELECT id FROM media WHERE id = $1 AND "siteId" = $2', [mediaId, currentSiteId()]);
    if (!media) throw new NotFoundException('Media not found');
    return this.db.query(
      `SELECT t.id, t.name, t.slug, t.taxonomy
       FROM media_terms mt JOIN terms t ON t.id = mt."termId"
       WHERE mt."mediaId" = $1
       ORDER BY t.name`,
      [mediaId],
    );
  }

  async setTerms(mediaId: string, termIds: string[], actor?: MediaActor) {
    const media = await this.db.one<{ uploaderId: string }>(
      'SELECT "uploaderId" FROM media WHERE id = $1 AND "siteId" = $2',
      [mediaId, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    const unique = [...new Set(termIds.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 40);
    await this.db.tx(async (sql) => {
      await sql.query('DELETE FROM media_terms WHERE "mediaId" = $1', [mediaId]);
      for (const termId of unique) {
        const term = await sql.one('SELECT id FROM terms WHERE id = $1 AND "siteId" = $2', [termId, currentSiteId()]);
        if (!term) throw new BadRequestException('Unknown term');
        await sql.query('INSERT INTO media_terms ("mediaId", "termId") VALUES ($1, $2) ON CONFLICT DO NOTHING', [mediaId, termId]);
      }
    });
    return this.terms(mediaId);
  }

  /**
   * Delete only derivative files the new size set no longer references,
   * per file: a size whose variant is kept but whose AVIF derivative
   * dropped (encoder failure) loses just the AVIF file. The `full`
   * entry has no filename of its own (it points at the original), so
   * the original is never a cleanup candidate.
   */
  private async removeStaleSizeFiles(
    oldSizes: Record<string, SizeFile> | null,
    newSizes: Record<string, SizeFile>,
  ) {
    if (!oldSizes) return;
    const namesOf = (sizes: Record<string, SizeFile>) =>
      Object.values(sizes).flatMap((size) =>
        [size?.filename, size?.formats?.webp?.filename, size?.formats?.avif?.filename].filter(
          (name): name is string => Boolean(name),
        ),
      );
    const keep = new Set(namesOf(newSizes));
    for (const name of namesOf(oldSizes)) {
      if (keep.has(name)) continue;
      await unlink(this.filePath(name)).catch(() => {});
      await removeObject(name);
    }
  }

  private async removeSizeFiles(sizes: Record<string, SizeFile> | null) {
    if (!sizes) return;
    for (const size of Object.values(sizes)) {
      const names = [size?.filename, size?.formats?.webp?.filename, size?.formats?.avif?.filename];
      for (const name of names) {
        if (!name) continue;
        await unlink(this.filePath(name)).catch(() => {});
        await removeObject(name);
      }
    }
  }

  private async acceptUpload(file: Express.Multer.File) {
    const handle = await open(file.path, 'r');
    const head = Buffer.alloc(32);
    try {
      await handle.read(head, 0, 32, 0);
    } finally {
      await handle.close();
    }
    const detected = detectUpload(head);
    if (!detected) {
      await unlink(file.path).catch(() => undefined);
      throw new BadRequestException('File contents are not an allowed image, audio, video, or PDF');
    }
    const nextName = `${basename(file.filename, '.bin')}${detected.ext}`;
    const nextPath = this.filePath(nextName);
    if (nextPath !== file.path) await rename(file.path, nextPath);
    file.filename = nextName;
    file.path = nextPath;
    file.mimetype = detected.mime;
  }

  private filePath(filename: string) {
    const safe = basename(filename);
    if (!safe || safe !== filename || safe === '.' || safe === '..') {
      throw new BadRequestException('Invalid media filename');
    }
    const root = resolve(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads');
    const target = resolve(root, safe);
    if (target !== root && !target.startsWith(root + sep)) throw new BadRequestException('Invalid media filename');
    return target;
  }
}

function positive(value: number, fallback: number) {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

function clampUnit(value: number) {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}
