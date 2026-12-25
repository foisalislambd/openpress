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
  presentDerivatives,
  resizeOptions,
  sizeDimension,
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
import { ExifData, metadataFromSharp, StoredMediaMetadata } from './exif';
import { safeHref } from '../html/kses';
import { resolveUploadLimitMb, uploadLimitBytes, uploadTooLargeMessage } from './upload-limit';
import { findUniqueSlug } from '../db/slug';

const execFileAsync = promisify(execFile);

const MEDIA_COLUMNS = `m.id, m.filename, m.url, m."mimeType", m.size, m.width, m.height,
  m.alt, m.caption, m.sizes, m."focalX", m."focalY", m."storageKey", m."uploaderId", m."createdAt",
  m.slug, m."deletedAt", m."originalKey", m.metadata, m."parentId"`;

const RASTER = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);

/**
 * Hard upload allowlist: exactly what upload-sniff can detect (and the
 * controller's multer filter admits). The `upload_mimes` filter result is
 * intersected with this set, so a plugin can only narrow it, never widen.
 */
const HARD_UPLOAD_MIMES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'application/pdf',
];

const DEFAULT_IMAGE_SIZE_NAMES: Record<string, string> = {
  thumbnail: 'Thumbnail',
  medium: 'Medium',
  large: 'Large',
  full: 'Full Size',
};

/** WP's big-image threshold default; the filter result is clamped to range. */
const DEFAULT_BIG_IMAGE_THRESHOLD = 2560;

interface ImageSizeEntry {
  name: string;
  width: number;
  height?: number;
  crop?: boolean;
}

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
      items: await Promise.all(items.map((item) => this.presentFiltered(item))),
      total: count,
      page: built.page,
      perPage: built.perPage,
      totalPages: Math.max(1, Math.ceil(count / built.perPage)),
      views: views ?? { all: 0, mine: 0, image: 0, audio: 0, video: 0, document: 0, other: 0, trash: 0 },
      imageSizeNames: await this.imageSizeNames(),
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
    return this.presentFiltered(media);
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
    const ceilingMb = resolveUploadLimitMb({ network: network?.value, site: site?.value });
    const ceilingBytes = uploadLimitBytes(ceilingMb);
    // `upload_size_limit` may only lower the network/site ceiling, never
    // raise it: the plugin result is capped at the resolved ceiling.
    const filtered = await this.hooks.applyFilters('upload_size_limit', ceilingBytes, {
      bytes: ceilingBytes,
      siteId,
    });
    const bytes = unwrapNumber(filtered, 'bytes');
    if (bytes === null || bytes < 0) return ceilingMb;
    return Math.min(bytes, ceilingBytes) / (1024 * 1024);
  }

  /** Editor size-picker labels, through the `media.image_size_names` filter. */
  private async imageSizeNames(): Promise<Record<string, string>> {
    const filtered = await this.hooks.applyFilters(
      'media.image_size_names',
      { ...DEFAULT_IMAGE_SIZE_NAMES },
      { names: { ...DEFAULT_IMAGE_SIZE_NAMES } },
    );
    const names = isRecord(filtered) && isRecord(filtered.names) ? filtered.names : filtered;
    if (!isRecord(names)) return { ...DEFAULT_IMAGE_SIZE_NAMES };
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(names).slice(0, 20)) {
      if (!/^[a-z][a-z0-9_-]{0,40}$/.test(key)) continue;
      if (typeof value !== 'string' || !value.trim()) continue;
      clean[key] = value.trim().slice(0, 80);
    }
    return Object.keys(clean).length > 0 ? clean : { ...DEFAULT_IMAGE_SIZE_NAMES };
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
    // Plugin veto + MIME narrowing run on the sniffed type (client MIME is
    // never trusted) and before anything is published or stored.
    const uploadInfo = {
      filename: file.originalname || file.filename,
      storedFilename: file.filename,
      mimeType: file.mimetype,
      size: file.size,
    };
    const gate = await this.hooks.applyFilters('media.before_upload', { ...uploadInfo }, uploadInfo);
    const veto = vetoReason(gate, 'Upload blocked by a plugin');
    if (veto) {
      await unlink(file.path).catch(() => undefined);
      throw new BadRequestException(veto);
    }
    const filteredMimes: unknown = await this.hooks.applyFilters('upload_mimes', [...HARD_UPLOAD_MIMES], uploadInfo);
    const mimeList = Array.isArray(filteredMimes)
      ? filteredMimes
      : isRecord(filteredMimes) && Array.isArray(filteredMimes.mimes)
        ? filteredMimes.mimes
        : null;
    if (mimeList) {
      // Intersect with the hard allowlist: narrowing only, never widening.
      const allowed = new Set(
        mimeList.filter(
          (mime): mime is string => typeof mime === 'string' && HARD_UPLOAD_MIMES.includes(mime),
        ),
      );
      if (!allowed.has(file.mimetype)) {
        await unlink(file.path).catch(() => undefined);
        throw new BadRequestException(`File type ${file.mimetype} is not allowed`);
      }
    }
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
    const rawMetadata = RASTER.has(file.mimetype)
      ? await sharp(file.path)
          .metadata()
          .then((meta) => metadataFromSharp(meta))
          .catch(() => ({}) as StoredMediaMetadata)
      : {};
    const metadata = await this.filteredMetadata(rawMetadata, {
      filename: file.filename,
      mimeType: file.mimetype,
      size: file.size,
    });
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
    const owner = await this.db.one<{
      uploaderId: string;
      deletedAt: string | null;
      filename: string;
      mimeType: string;
    }>(
      'SELECT "uploaderId", "deletedAt", filename, "mimeType" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!owner) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, owner.uploaderId);
    this.assertNotTrashed(owner.deletedAt);
    // `media.fields_save`: plugins may adjust the fields being saved, but
    // only the allowlisted alt/caption/focal fields survive validation.
    const mediaCtx = { id, filename: owner.filename, mimeType: owner.mimeType };
    const filteredFields = await this.hooks.applyFilters(
      'media.fields_save',
      { ...input },
      { fields: { ...input }, media: mediaCtx },
    );
    input = cleanMediaFields(filteredFields, input);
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
    const op = { type: 'transform', ...input };
    await this.assertTransformAllowed({ id, filename: media.filename, mimeType: media.mimeType }, op);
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
      await this.hooks.doAction('media.transformed', { media: result, op });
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
         metadata = COALESCE($9::jsonb, metadata)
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
        derived.metadata === undefined ? null : JSON.stringify(derived.metadata),
      ],
    );
    const presented = await this.findOne(id, media.siteId);
    await this.hooks.doAction('media.metadata_generated', {
      media: presented,
      derivatives: presented.derivatives,
    });
    return presented;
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
    const op = { type: 'crop', ...box };
    await this.assertTransformAllowed({ id, filename: media.filename, mimeType: media.mimeType }, op);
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
    const presented = await this.findOne(id);
    await this.hooks.doAction('media.metadata_generated', {
      media: presented,
      derivatives: presented.derivatives,
    });
    await this.hooks.doAction('media.transformed', { media: presented, op });
    return presented;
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
      ...(await this.presentPublic(media)),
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
      const metadata = await this.filteredMetadata(metadataFromSharp(meta), { filename, mimeType });
      const width = meta.width ?? null;
      const height = meta.height ?? null;
      if (!width || !height) return { width, height, sizes: {}, url: originalUrl, metadata };
      const spec = await this.sizeSpec();
      const configured: ImageSizeEntry[] = (['thumbnail', 'medium', 'large'] as const).map((name) => ({
        name,
        ...sizeDimension(spec[name], 0),
      }));
      // `media.image_sizes`: plugins may add/remove/resize derivative
      // sizes; entries are validated and capped before anything renders.
      const filteredSizes = await this.hooks.applyFilters('media.image_sizes', configured, {
        sizes: configured,
        filename,
        mimeType,
        width,
        height,
      });
      const planned = cleanImageSizes(filteredSizes, cleanImageSizes(configured, [])).filter(
        (entry) =>
          width > entry.width ||
          Boolean(entry.crop && entry.height && height > entry.height && width >= entry.width),
      );
      const sizes: Record<string, SizeFile> = {};
      const ext = extname(filename);
      const stem = basename(filename, ext);
      for (const plannedSize of planned) {
        const planned = plannedSize;
        const variant = sizeVariantFilename(stem, planned.name, ext);
        const out = this.filePath(variant);
        const tempOut = `${out}.tmp-${randomBytes(6).toString('hex')}`;
        const info = await sharp(path).resize(resizeOptions(planned as PlannedSize)).toFile(tempOut);
        await rename(tempOut, out);
        const formats = await this.writeFormats(path, stem, planned.name, planned as PlannedSize, mimeType);
        sizes[planned.name] = {
          url: await publishObject(variant, out, mimeType),
          width: info.width,
          height: info.height,
          filename: variant,
          formats,
        };
      }
      // `media.big_image_threshold`: images larger than the threshold
      // (clamped to a sane range; 0/false disables) also get a `scaled`
      // derivative capped at the threshold, WP-style. The original file
      // and URL are untouched.
      const threshold = await this.bigImageThreshold({ filename, mimeType, width, height });
      if (threshold !== null && Math.max(width, height) > threshold) {
        const variant = sizeVariantFilename(stem, 'scaled', ext);
        const out = this.filePath(variant);
        const tempOut = `${out}.tmp-${randomBytes(6).toString('hex')}`;
        const info = await sharp(path)
          .resize({ width: threshold, height: threshold, fit: 'inside', withoutEnlargement: true })
          .toFile(tempOut);
        await rename(tempOut, out);
        const formats = await this.writeFormats(
          path,
          stem,
          'scaled',
          { name: 'large', width: threshold, height: threshold },
          mimeType,
        );
        sizes.scaled = {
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

  /** `media.before_transform` veto gate shared by transform() and crop(). */
  private async assertTransformAllowed(
    media: { id: string; filename: string; mimeType: string },
    op: Record<string, unknown>,
  ) {
    const gate = await this.hooks.applyFilters('media.before_transform', { media, op }, { media, op });
    const veto = vetoReason(gate, 'Image edit blocked by a plugin');
    if (veto) throw new BadRequestException(veto);
  }

  private async bigImageThreshold(ctx: {
    filename: string;
    mimeType: string;
    width: number;
    height: number;
  }): Promise<number | null> {
    const filtered: unknown = await this.hooks.applyFilters(
      'media.big_image_threshold',
      DEFAULT_BIG_IMAGE_THRESHOLD,
      { px: DEFAULT_BIG_IMAGE_THRESHOLD, ...ctx },
    );
    if (filtered === false || filtered === null) return null;
    const px = unwrapNumber(filtered, 'px');
    if (px === null) return DEFAULT_BIG_IMAGE_THRESHOLD;
    if (px <= 0) return null;
    return Math.min(10000, Math.max(320, Math.round(px)));
  }

  /**
   * `media.exif_read`: plugins may adjust the EXIF being stored, but the
   * result is rebuilt from the allowlisted ExifData keys, so GPS
   * coordinates (or any location-shaped field) can never be reintroduced
   * after the filter — only the `gpsPresent` flag survives.
   */
  private async filteredMetadata(
    metadata: StoredMediaMetadata,
    media: Record<string, unknown>,
  ): Promise<StoredMediaMetadata> {
    const filtered = await this.hooks.applyFilters('media.exif_read', metadata.exif ?? null, {
      exif: metadata.exif ?? null,
      media,
    });
    const exif = cleanExif(filtered, metadata.exif);
    const next = { ...metadata };
    if (exif) next.exif = exif;
    else delete next.exif;
    return next;
  }

  /**
   * Presented media with the render-side media filters applied
   * (`media.url`, `media.image_src`, `media.srcset`, `content.img_tag`,
   * `media.insert_html`). These live here rather than in
   * blocks/render-media.ts: block rendering is synchronous, has no media
   * record or hooks access, and its callers outside blocks/ (feeds,
   * widgets, REST, dynamic blocks) cannot become async. Every presented
   * media item (list, detail, public attachment) flows through here.
   * All filter output is validated; invalid output keeps the original.
   */
  private async presentFiltered(media: Record<string, unknown>) {
    const base = this.present(media) as Record<string, unknown>;
    const ctx = {
      id: base.id,
      filename: base.filename,
      mimeType: base.mimeType,
      width: base.width ?? null,
      height: base.height ?? null,
      alt: base.alt ?? null,
      caption: base.caption ?? null,
      slug: base.slug ?? null,
    };
    const originalUrl = String(base.url ?? '');
    const filteredUrl = await this.hooks.applyFilters('media.url', originalUrl, {
      url: originalUrl,
      media: ctx,
    });
    const url = validMediaUrl(filteredUrl) ?? originalUrl;
    base.url = url;

    const isImage = typeof base.mimeType === 'string' && base.mimeType.startsWith('image/');
    let src = url;
    if (isImage) {
      const filteredSrc = await this.hooks.applyFilters('media.image_src', url, {
        src: url,
        media: ctx,
        size: 'full',
      });
      src = validMediaUrl(filteredSrc) ?? url;
      base.imageSrc = src;
      // Per-size srcs: derivative URLs in the response (never stored).
      const sizes = { ...((base.sizes ?? {}) as Record<string, SizeFile>) };
      for (const [name, size] of Object.entries(sizes)) {
        if (!size || typeof size.url !== 'string') continue;
        const next = await this.hooks.applyFilters('media.image_src', size.url, {
          src: size.url,
          media: ctx,
          size: name,
        });
        const clean = validMediaUrl(next);
        if (clean && clean !== size.url) sizes[name] = { ...size, url: clean };
      }
      base.sizes = sizes;
      if (Array.isArray(base.derivatives)) {
        base.derivatives = (base.derivatives as Record<string, unknown>[]).map((entry) => {
          const size = sizes[String(entry.size)];
          return size ? { ...entry, url: size.url } : entry;
        });
      }
      const rebuilt = buildSrcSet(
        { url: src, width: Number(base.width) || null },
        sizes,
        'original',
      );
      const filteredSrcset = await this.hooks.applyFilters('media.srcset', rebuilt, {
        srcset: rebuilt,
        media: ctx,
      });
      base.srcset = sanitizeSrcset(filteredSrcset, rebuilt);
    }

    const alt = String(base.alt ?? base.caption ?? '');
    let imgTag = '';
    if (isImage && src) {
      const width = Number(base.width) || null;
      const height = Number(base.height) || null;
      const defaultTag =
        `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"` +
        (base.srcset ? ` srcset="${escapeAttr(String(base.srcset))}" sizes="(max-width: 1024px) 100vw, 1024px"` : '') +
        (width ? ` width="${width}"` : '') +
        (height ? ` height="${height}"` : '') +
        ' loading="lazy" decoding="async" />';
      const filteredTag = await this.hooks.applyFilters('content.img_tag', defaultTag, {
        html: defaultTag,
        media: ctx,
        context: 'media',
      });
      imgTag = sanitizeMediaHtml(filteredTag, defaultTag);
    }
    base.imgTag = imgTag;

    const caption = String(base.caption ?? '');
    const defaultInsert = isImage
      ? caption
        ? `<figure>${imgTag}<figcaption>${escapeAttr(caption)}</figcaption></figure>`
        : imgTag
      : url
        ? `<a href="${escapeAttr(url)}">${escapeAttr(caption || String(base.filename ?? 'Download'))}</a>`
        : '';
    const filteredInsert = await this.hooks.applyFilters('media.insert_html', defaultInsert, {
      html: defaultInsert,
      media: ctx,
    });
    base.insertHtml = sanitizeMediaHtml(filteredInsert, defaultInsert);
    return base;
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
  private async presentPublic(media: Record<string, unknown>) {
    const presented = (await this.presentFiltered(media)) as Record<string, unknown>;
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

// ---------------------------------------------------------------------------
// Media hook filter-output validation. Plugin results are never trusted:
// every filter return is rebuilt from allowlisted shapes, and invalid
// output falls back to the pre-filter value.
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Numeric filter result, accepting a bare number or a `{key: number}` wrap. */
function unwrapNumber(value: unknown, key: string): number | null {
  const raw = isRecord(value) ? value[key] : value;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(num) ? num : null;
}

/**
 * Veto protocol for `media.before_upload` / `media.before_transform`:
 * returning `false` or `{ok: false, reason}` blocks; anything else
 * (including the untouched input object) allows. Returns the block
 * reason, or null when allowed.
 */
function vetoReason(result: unknown, fallback: string): string | null {
  if (result === false) return fallback;
  if (isRecord(result) && (result.ok === false || result.veto === true)) {
    const reason = typeof result.reason === 'string' ? result.reason : '';
    const clean = reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
    return clean || fallback;
  }
  return null;
}

/** Media URL from a filter: http(s) or site-relative only, else null. */
function validMediaUrl(value: unknown): string | null {
  const raw = isRecord(value) ? value.url ?? value.src : value;
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  if (!url || url.length > 2000) return null;
  if (/^(mailto:|#|\?)/i.test(url)) return null;
  const safe = safeHref(url);
  if (safe) return safe;
  // Bare relative path (uploads/hero.jpg): no scheme, no traversal, no
  // protocol-relative or backslash tricks.
  if (/^[a-zA-Z0-9][a-zA-Z0-9._~/-]*$/.test(url) && !url.includes('..')) return url;
  return null;
}

/** srcset from a filter: keep only `valid-url Nw` entries, capped. */
function sanitizeSrcset(value: unknown, fallback: string): string {
  const raw = isRecord(value) ? value.srcset : value;
  if (typeof raw !== 'string') return fallback;
  if (!raw.trim()) return '';
  const parts: string[] = [];
  for (const entry of raw.slice(0, 4000).split(',')) {
    const match = entry.trim().match(/^(\S+)\s+(\d{1,5})w$/);
    if (!match) continue;
    const url = validMediaUrl(match[1]);
    const width = Number(match[2]);
    if (!url || width < 1 || width > 20000) continue;
    parts.push(`${url} ${width}w`);
    if (parts.length >= 24) break;
  }
  return parts.length > 0 ? parts.join(', ') : fallback;
}

function escapeAttr(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const MEDIA_HTML_TAGS = new Set(['img', 'figure', 'figcaption', 'a', 'p', 'br', 'span']);

function htmlAttr(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function safeClassAttr(attrs: string): string {
  const tokens = htmlAttr(attrs, 'class')
    .split(/\s+/)
    .filter((token) => /^[A-Za-z_-][A-Za-z0-9_-]{0,60}$/.test(token))
    .slice(0, 8);
  return tokens.length > 0 ? ` class="${escapeAttr(tokens.join(' '))}"` : '';
}

/**
 * Sanitizer for `content.img_tag` / `media.insert_html` results. The
 * shared kses() allowlist has no img/figure at all, so media HTML gets
 * its own: only img/figure/figcaption/a/p/br/span survive, with
 * allowlisted attributes and validated URLs; scripts, event handlers,
 * and style attributes are dropped, text is escaped. An explicit empty
 * string is respected (plugin removed the tag); non-empty input that
 * sanitizes to nothing falls back to the default HTML.
 */
function sanitizeMediaHtml(value: unknown, fallback: string): string {
  const raw = isRecord(value) ? value.html : value;
  if (typeof raw !== 'string') return fallback;
  if (!raw.trim()) return '';
  const stripped = raw
    .slice(0, 8000)
    .replace(/\u0000/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(script|style|iframe|object|embed|svg|math|form)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  let out = '';
  let last = 0;
  const tagPattern = /<\/?\s*([a-zA-Z0-9]+)([^>]*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(stripped)) !== null) {
    out += escapeAttr(stripped.slice(last, match.index));
    last = match.index + match[0].length;
    const tag = match[1].toLowerCase();
    if (!MEDIA_HTML_TAGS.has(tag)) continue;
    const attrs = match[2] ?? '';
    if (match[0].trimStart().startsWith('</')) {
      if (tag !== 'img' && tag !== 'br') out += `</${tag}>`;
      continue;
    }
    if (tag === 'br') {
      out += '<br>';
    } else if (tag === 'img') {
      const src = validMediaUrl(htmlAttr(attrs, 'src'));
      if (!src) continue;
      const srcset = sanitizeSrcset(htmlAttr(attrs, 'srcset'), '');
      const sizes = htmlAttr(attrs, 'sizes').trim().slice(0, 200);
      const width = htmlAttr(attrs, 'width');
      const height = htmlAttr(attrs, 'height');
      const loading = htmlAttr(attrs, 'loading');
      const decoding = htmlAttr(attrs, 'decoding');
      out +=
        `<img src="${escapeAttr(src)}" alt="${escapeAttr(htmlAttr(attrs, 'alt').slice(0, 500))}"` +
        (srcset ? ` srcset="${escapeAttr(srcset)}"` : '') +
        (srcset && /^[a-zA-Z0-9\s,():.%vw-]+$/.test(sizes) ? ` sizes="${escapeAttr(sizes)}"` : '') +
        (/^\d{1,5}$/.test(width) ? ` width="${width}"` : '') +
        (/^\d{1,5}$/.test(height) ? ` height="${height}"` : '') +
        safeClassAttr(attrs) +
        (loading === 'lazy' || loading === 'eager' ? ` loading="${loading}"` : '') +
        (decoding === 'async' || decoding === 'sync' || decoding === 'auto'
          ? ` decoding="${decoding}"`
          : '') +
        ' />';
    } else if (tag === 'a') {
      const href = validMediaUrl(htmlAttr(attrs, 'href'));
      out += href ? `<a href="${escapeAttr(href)}"${safeClassAttr(attrs)}>` : '<a>';
    } else {
      out += `<${tag}${safeClassAttr(attrs)}>`;
    }
    if (out.length > 8000) break;
  }
  out += escapeAttr(stripped.slice(last));
  const clean = out.trim().slice(0, 8000);
  return clean || fallback;
}

/** `media.fields_save` result: allowlisted fields only, typed and capped. */
function cleanMediaFields(
  value: unknown,
  fallback: { alt?: string; caption?: string; focalX?: number; focalY?: number },
) {
  const raw = isRecord(value) && isRecord(value.fields) ? value.fields : value;
  if (!isRecord(raw)) return fallback;
  const fields: typeof fallback = {};
  if (typeof raw.alt === 'string') fields.alt = raw.alt.slice(0, 500);
  if (typeof raw.caption === 'string') fields.caption = raw.caption.slice(0, 1000);
  if (typeof raw.focalX === 'number' && Number.isFinite(raw.focalX)) {
    fields.focalX = clampUnit(raw.focalX);
  }
  if (typeof raw.focalY === 'number' && Number.isFinite(raw.focalY)) {
    fields.focalY = clampUnit(raw.focalY);
  }
  return fields;
}

const EXIF_STRING_KEYS = [
  'make',
  'model',
  'software',
  'description',
  'artist',
  'dateTime',
  'dateTimeOriginal',
  'exposureTime',
] as const;
const EXIF_NUMBER_KEYS = ['fNumber', 'iso', 'focalLengthMm', 'orientation'] as const;

/**
 * `media.exif_read` result rebuilt from allowlisted keys. GPS coordinates
 * and any other location-shaped field a plugin adds are stripped here,
 * after the filter; only the `gpsPresent` boolean may survive.
 */
function cleanExif(value: unknown, fallback: ExifData | undefined): ExifData | undefined {
  if (value === null) return undefined;
  const raw = isRecord(value) && isRecord(value.exif) ? value.exif : value;
  if (!isRecord(raw)) return fallback;
  const exif: ExifData = {};
  for (const key of EXIF_STRING_KEYS) {
    if (typeof raw[key] === 'string' && raw[key]) exif[key] = String(raw[key]).slice(0, 500);
  }
  for (const key of EXIF_NUMBER_KEYS) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) exif[key] = raw[key] as number;
  }
  if (typeof raw.gpsPresent === 'boolean') exif.gpsPresent = raw.gpsPresent;
  return Object.keys(exif).length > 0 ? exif : undefined;
}

/**
 * `media.image_sizes` result: validated size entries, count and
 * dimensions capped, reserved names (`full`, `scaled`) dropped so a
 * plugin size cannot collide with the pipeline's own entries.
 */
function cleanImageSizes(value: unknown, fallback: ImageSizeEntry[]): ImageSizeEntry[] {
  const raw = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.sizes)
      ? value.sizes
      : null;
  if (!raw) return fallback;
  const seen = new Set<string>();
  const sizes: ImageSizeEntry[] = [];
  for (const entry of raw.slice(0, 32)) {
    if (!isRecord(entry)) continue;
    const name = typeof entry.name === 'string' ? entry.name : '';
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(name) || name === 'full' || name === 'scaled') continue;
    if (seen.has(name)) continue;
    const width = unwrapNumber(entry.width, 'width');
    if (width === null || width < 1) continue;
    const height = unwrapNumber(entry.height, 'height');
    seen.add(name);
    sizes.push({
      name,
      width: Math.min(8000, Math.round(width)),
      ...(height !== null && height >= 1
        ? { height: Math.min(8000, Math.round(height)) }
        : {}),
      ...(entry.crop === true && height !== null && height >= 1 ? { crop: true } : {}),
    });
    if (sizes.length >= 12) break;
  }
  return sizes;
}
