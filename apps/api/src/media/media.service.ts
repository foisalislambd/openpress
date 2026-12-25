import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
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
import { clampCrop, plannedSizes, SizeSpec } from './image-sizes';
import { downloadObject, publishObject, publicUrlFor, removeObject, storageDriver } from './storage';
import { currentSiteId } from '../sites/site-context';
import { buildMediaQuery, MediaQueryInput } from './media-query';
import { pdfPreviewArgs } from './pdf-preview';
import { detectUpload } from './upload-sniff';

const execFileAsync = promisify(execFile);

const MEDIA_COLUMNS = `m.id, m.filename, m.url, m."mimeType", m.size, m.width, m.height,
  m.alt, m.caption, m.sizes, m."focalX", m."focalY", m."storageKey", m."uploaderId", m."createdAt"`;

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

  constructor(private db: DbService) {}

  private assertCanModify(actor: MediaActor | undefined, uploaderId: string) {
    if (!actor) return; // internal/system call (worker, import)
    if (actor.userId !== uploaderId && !actor.editOthers) {
      throw new ForbiddenException('You can only edit your own media');
    }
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
         ORDER BY m."createdAt" DESC
         LIMIT $${built.params.length + 1} OFFSET $${built.params.length + 2}`,
        [...built.params, built.perPage, built.offset],
      ),
      this.db.one<{ count: number }>(
        `SELECT count(*)::int AS count FROM media m WHERE ${built.where}`,
        built.params,
      ),
      this.db.one<{ all: number; mine: number; image: number; audio: number; video: number; document: number; other: number }>(
        `SELECT
           count(*)::int AS all,
           count(*) FILTER (WHERE m."uploaderId" = $2)::int AS mine,
           count(*) FILTER (WHERE m."mimeType" LIKE 'image/%')::int AS image,
           count(*) FILTER (WHERE m."mimeType" LIKE 'audio/%')::int AS audio,
           count(*) FILTER (WHERE m."mimeType" LIKE 'video/%')::int AS video,
           count(*) FILTER (WHERE m."mimeType" LIKE 'application/%' OR m."mimeType" LIKE 'text/%')::int AS document,
           count(*) FILTER (WHERE m."mimeType" NOT LIKE 'image/%' AND m."mimeType" NOT LIKE 'audio/%' AND m."mimeType" NOT LIKE 'video/%' AND m."mimeType" NOT LIKE 'application/%' AND m."mimeType" NOT LIKE 'text/%')::int AS other
         FROM media m
         WHERE m."siteId" = $1`,
        [siteId, input.viewerId ?? ''],
      ),
      this.db.query<{ value: string; label: string; count: number }>(
        `SELECT to_char(date_trunc('month', m."createdAt"), 'YYYYMM') AS value,
                to_char(date_trunc('month', m."createdAt"), 'FMMonth YYYY') AS label,
                count(*)::int AS count
         FROM media m
         WHERE m."siteId" = $1
         GROUP BY 1, 2
         ORDER BY 1 DESC`,
        [siteId],
      ),
      this.db.query<{ mimeType: string; count: number }>(
        `SELECT m."mimeType" AS "mimeType", count(*)::int AS count
         FROM media m
         WHERE m."siteId" = $1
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
      views: views ?? { all: 0, mine: 0, image: 0, audio: 0, video: 0, document: 0, other: 0 },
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

  async create(file: Express.Multer.File, uploaderId: string, alt?: string) {
    await this.acceptUpload(file);
    const id = newId();
    // Publish before the row exists: a storage failure leaves no orphan row.
    let url = publicUrlFor(file.filename);
    if (storageDriver() === 's3') {
      url = await publishObject(file.filename, file.path, file.mimetype);
    }
    try {
      await this.db.query(
        `INSERT INTO media (
           id, filename, url, "mimeType", size, alt, sizes, "storageKey", "uploaderId", "siteId"
         ) VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $2, $7, $8)`,
        [id, file.filename, url, file.mimetype, file.size, alt?.slice(0, 500) ?? null, uploaderId, currentSiteId()],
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
    return this.findOne(id);
  }

  async update(id: string, input: { alt?: string; caption?: string; focalX?: number; focalY?: number }, actor?: MediaActor) {
    const owner = await this.db.one<{ uploaderId: string }>(
      'SELECT "uploaderId" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!owner) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, owner.uploaderId);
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
    return this.findOne(id);
  }

  async transform(id: string, input: { rotate?: number; flip?: 'horizontal' | 'vertical'; width?: number; height?: number }, actor?: MediaActor) {
    const media = await this.db.one<{ filename: string; mimeType: string; sizes: Record<string, SizeFile>; uploaderId: string }>(
      'SELECT filename, "mimeType", sizes, "uploaderId" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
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
    const media = await this.db.one<{ filename: string; mimeType: string; sizes: Record<string, SizeFile>; uploaderId: string; siteId: string }>(
      'SELECT filename, "mimeType", sizes, "uploaderId", "siteId" FROM media WHERE id = $1',
      [id],
    );
    if (!media) throw new NotFoundException('Media not found');
    if (actor && media.siteId !== currentSiteId()) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    const path = await this.ensureLocalFile(media.filename);
    const derived = await this.derivatives(path, media.filename, media.mimeType);
    await this.removeStaleSizeFiles(media.sizes, derived.sizes);
    const { stat } = await import('fs/promises');
    const fileStat = await stat(path).catch(() => null);
    await this.db.query(
      `UPDATE media SET url = $2, width = $3, height = $4, sizes = $5::jsonb, size = COALESCE($6, size), "storageKey" = $7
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
    }>(
      'SELECT id, filename, "mimeType", width, height, sizes, "uploaderId" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, media.uploaderId);
    if (!RASTER.has(media.mimeType) || !media.width || !media.height) {
      throw new BadRequestException('Only raster images can be cropped');
    }
    const region = clampCrop({ width: media.width, height: media.height }, box);
    if (!region) throw new BadRequestException('Crop is outside the image');
    const path = await this.ensureLocalFile(media.filename);
    const temp = `${path}.crop-${randomBytes(6).toString('hex')}`;
    await sharp(path).extract(region).toFile(temp);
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
    return updated;
  }

  async remove(id: string, actor?: MediaActor) {
    const existing = await this.db.one<{ uploaderId: string }>(
      'SELECT "uploaderId" FROM media WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!existing) throw new NotFoundException('Media not found');
    this.assertCanModify(actor, existing.uploaderId);
    const media = await this.db.one<{ id: string; filename: string; sizes: Record<string, SizeFile>; storageKey: string | null }>(
      'DELETE FROM media WHERE id = $1 AND "siteId" = $2 RETURNING id, filename, sizes, "storageKey"',
      [id, currentSiteId()],
    );
    if (!media) throw new NotFoundException('Media not found');
    await unlink(this.filePath(media.filename)).catch(() => {});
    await removeObject(media.storageKey || media.filename);
    if (media.storageKey && media.storageKey !== media.filename) await removeObject(media.filename);
    await this.removeSizeFiles(media.sizes);
    return { id: media.id };
  }

  async removeMany(ids: string[], actor?: MediaActor) {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 100);
    const removed: string[] = [];
    for (const id of unique) {
      try {
        await this.remove(id, actor);
        removed.push(id);
      } catch (error) {
        if (!(error instanceof NotFoundException) && !(error instanceof ForbiddenException)) throw error;
      }
    }
    return { removed };
  }

  private async derivatives(
    path: string,
    filename: string,
    mimeType: string,
  ): Promise<{ width: number | null; height: number | null; sizes: Record<string, SizeFile>; url: string }> {
    const originalUrl = await publishObject(filename, path, mimeType).catch(() => publicUrlFor(filename));
    if (mimeType === 'application/pdf') return this.pdfThumbnail(path, filename, originalUrl);
    if (!RASTER.has(mimeType)) return { width: null as number | null, height: null as number | null, sizes: {}, url: originalUrl };
    try {
      const image = sharp(path, { animated: false });
      const meta = await image.metadata();
      const width = meta.width ?? null;
      const height = meta.height ?? null;
      if (!width || !height) return { width, height, sizes: {}, url: originalUrl };
      const widths = await this.sizeSpec();
      const sizes: Record<string, SizeFile> = {};
      const ext = extname(filename);
      const stem = basename(filename, ext);
      for (const planned of plannedSizes(width, widths)) {
        const variantExt = ext === '.gif' ? '.png' : ext;
        const variant = `${stem}-${planned.name}${variantExt}`;
        const out = this.filePath(variant);
        const tempOut = `${out}.tmp-${randomBytes(6).toString('hex')}`;
        const info = await sharp(path)
          .resize({ width: planned.width, withoutEnlargement: true })
          .toFile(tempOut);
        await rename(tempOut, out);
        const formats = await this.writeFormats(path, stem, planned.name, planned.width);
        sizes[planned.name] = {
          url: await publishObject(variant, out, mimeType),
          width: info.width,
          height: info.height,
          filename: variant,
          formats,
        };
      }
      return { width, height, sizes, url: originalUrl };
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
      return {
        width: info.width,
        height: info.height,
        sizes: {
          thumbnail: {
            url: await publishObject(thumbName, thumbPath, 'image/png'),
            width: info.width,
            height: info.height,
            filename: thumbName,
          },
        },
        url: originalUrl,
      };
    } catch (error) {
      this.logger.warn(`Could not render a PDF thumbnail for ${filename}: ${error}`);
      return { width: null, height: null, sizes: {}, url: originalUrl };
    }
  }

  private async writeFormats(path: string, stem: string, name: string, width: number) {
    const formats: SizeFile['formats'] = {};
    for (const format of ['webp', 'avif'] as const) {
      const filename = `${stem}-${name}.${format}`;
      const out = this.filePath(filename);
      const tempOut = `${out}.tmp-${randomBytes(6).toString('hex')}`;
      await sharp(path).resize({ width, withoutEnlargement: true }).toFormat(format).toFile(tempOut);
      await rename(tempOut, out);
      formats[format] = { filename, url: await publishObject(filename, out, `image/${format}`) };
    }
    return formats;
  }

  private present(media: Record<string, unknown>) {
    const sizes = (media.sizes ?? {}) as Record<string, SizeFile>;
    const full = { url: String(media.url ?? ''), width: Number(media.width) || null };
    const { storageKey: _storageKey, ...rest } = media;
    return {
      ...rest,
      srcset: buildSrcSet(full, sizes, 'original'),
      webpSrcset: buildSrcSet(full, sizes, 'webp'),
      avifSrcset: buildSrcSet(full, sizes, 'avif'),
    };
  }

  private async sizeSpec(): Promise<SizeSpec> {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM site_options WHERE "siteId" = $2 AND key = ANY($1::text[])
       UNION ALL
       SELECT key, value FROM settings WHERE key = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM site_options so WHERE so."siteId" = $2 AND so.key = settings.key)`,
      [['thumbnailSize', 'mediumSize', 'largeSize'], currentSiteId()],
    ).catch(() =>
      this.db.query<{ key: string; value: unknown }>(
        `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
        [['thumbnailSize', 'mediumSize', 'largeSize']],
      ),
    );
    const stored = Object.fromEntries(rows.map((row) => [row.key, Number(row.value)]));
    return {
      thumbnail: positive(stored.thumbnailSize, 150),
      medium: positive(stored.mediumSize, 300),
      large: positive(stored.largeSize, 1024),
    };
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

  /** Delete only derivatives that the new size set no longer references. */
  private async removeStaleSizeFiles(
    oldSizes: Record<string, SizeFile> | null,
    newSizes: Record<string, SizeFile>,
  ) {
    if (!oldSizes) return;
    const keep = new Set<string>();
    for (const size of Object.values(newSizes)) {
      if (size?.filename) keep.add(size.filename);
      if (size?.formats?.webp?.filename) keep.add(size.formats.webp.filename);
      if (size?.formats?.avif?.filename) keep.add(size.formats.avif.filename);
    }
    const stale: Record<string, SizeFile> = {};
    for (const [name, size] of Object.entries(oldSizes)) {
      if (size?.filename && !keep.has(size.filename)) stale[name] = size;
    }
    await this.removeSizeFiles(stale);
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
