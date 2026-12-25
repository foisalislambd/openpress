import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdirSync } from 'fs';
import { readFile, rename, unlink } from 'fs/promises';
import { join } from 'path';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { currentSiteId } from '../sites/site-context';
import { publishObject, removeObject } from '../media/storage';

export const FONT_MAX_BYTES = 5 * 1024 * 1024;
export const FONT_MAX_PER_SITE = 60;

export type FontFormat = 'woff2' | 'woff' | 'ttf' | 'otf';

export interface FontRow {
  id: string;
  family: string;
  slug: string;
  filename: string;
  format: FontFormat;
  weight: number;
  style: string;
  size: number;
  createdAt: string;
}

const FORMAT_MIME: Record<FontFormat, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

/**
 * Identify a font from its bytes; client MIME/filename are not trusted.
 * woff2 = "wOF2", woff = "wOFF", ttf = 0x00010000 or "true"/"ttcf",
 * otf = "OTTO".
 */
export function detectFont(bytes: Buffer): FontFormat | null {
  if (bytes.length < 4) return null;
  const head = bytes.subarray(0, 4).toString('ascii');
  if (head === 'wOF2') return 'woff2';
  if (head === 'wOFF') return 'woff';
  if (head === 'OTTO') return 'otf';
  if (
    (bytes[0] === 0x00 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) ||
    head === 'true' ||
    head === 'ttcf'
  ) {
    return 'ttf';
  }
  return null;
}

export function fontMime(format: string): string {
  return FORMAT_MIME[format as FontFormat] ?? 'application/octet-stream';
}

export function fontSlug(family: string): string {
  return family
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 41);
}

const FAMILY_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,60}$/u;

@Injectable()
export class FontsService {
  constructor(private db: DbService) {}

  private uploadDir() {
    return process.env.UPLOAD_DIR ?? 'uploads';
  }

  private fontsDir() {
    const dir = join(this.uploadDir(), 'fonts');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
  }

  async list(): Promise<(FontRow & { url: string })[]> {
    try {
      const rows = await this.db.query<FontRow>(
        `SELECT id, family, slug, filename, format, weight, style, size, "createdAt"
         FROM fonts WHERE "siteId" = $1 ORDER BY family, weight, style`,
        [currentSiteId()],
      );
      return rows.map((row) => ({ ...row, url: `/api/fonts/${row.id}/file` }));
    } catch (error) {
      if (isUndefinedTable(error)) return [];
      throw error;
    }
  }

  /**
   * Store an uploaded font. `tempPath` is the multer temp file; it is
   * sniffed, size-capped and renamed to a random name under fonts/.
   */
  async add(
    tempPath: string,
    input: { family?: string; weight?: unknown; style?: string },
  ): Promise<FontRow & { url: string }> {
    const family = String(input.family ?? '').trim();
    if (!FAMILY_RE.test(family)) {
      await unlink(tempPath).catch(() => undefined);
      throw new BadRequestException('Font family must be a plain family name');
    }
    const weight = Number(input.weight ?? 400);
    if (!Number.isInteger(weight) || weight < 100 || weight > 900 || weight % 100 !== 0) {
      await unlink(tempPath).catch(() => undefined);
      throw new BadRequestException('Font weight must be 100-900 in steps of 100');
    }
    const style = input.style === 'italic' || input.style === 'oblique' ? input.style : 'normal';
    const bytes = await readFile(tempPath);
    if (bytes.length === 0 || bytes.length > FONT_MAX_BYTES) {
      await unlink(tempPath).catch(() => undefined);
      throw new BadRequestException('Font file must be between 1 byte and 5 MB');
    }
    const format = detectFont(bytes);
    if (!format) {
      await unlink(tempPath).catch(() => undefined);
      throw new BadRequestException('Only woff2, woff, ttf and otf font files are accepted');
    }
    const existing = await this.list();
    if (existing.length >= FONT_MAX_PER_SITE) {
      await unlink(tempPath).catch(() => undefined);
      throw new BadRequestException(`Font library is full (${FONT_MAX_PER_SITE} files)`);
    }
    const filename = `${randomBytes(16).toString('hex')}.${format}`;
    const target = join(this.fontsDir(), filename);
    await rename(tempPath, target);
    await publishObject(`fonts/${filename}`, target, FORMAT_MIME[format]).catch(() => undefined);
    const row: FontRow = {
      id: randomUUID(),
      family,
      slug: fontSlug(family),
      filename,
      format,
      weight,
      style,
      size: bytes.length,
      createdAt: new Date().toISOString(),
    };
    try {
      await this.db.query(
        `INSERT INTO fonts (id, "siteId", family, slug, filename, format, weight, style, size, "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
        [row.id, currentSiteId(), row.family, row.slug, row.filename, row.format, row.weight, row.style, row.size],
      );
    } catch (error) {
      await unlink(target).catch(() => undefined);
      throw error;
    }
    return { ...row, url: `/api/fonts/${row.id}/file` };
  }

  async remove(id: string): Promise<{ deleted: true }> {
    const row = await this.db
      .one<FontRow>('SELECT id, family, slug, filename, format, weight, style, size, "createdAt" FROM fonts WHERE id = $1 AND "siteId" = $2', [
        id,
        currentSiteId(),
      ])
      .catch((error) => {
        if (isUndefinedTable(error)) return null;
        throw error;
      });
    if (!row) throw new NotFoundException('Font not found');
    await this.db.query('DELETE FROM fonts WHERE id = $1 AND "siteId" = $2', [id, currentSiteId()]);
    await unlink(join(this.uploadDir(), 'fonts', row.filename)).catch(() => undefined);
    await removeObject(`fonts/${row.filename}`).catch(() => undefined);
    return { deleted: true };
  }

  /** File bytes + mime for the public file endpoint. */
  async file(id: string): Promise<{ bytes: Buffer; mime: string }> {
    const row = await this.db
      .one<FontRow>('SELECT id, family, slug, filename, format, weight, style, size, "createdAt" FROM fonts WHERE id = $1', [id])
      .catch((error) => {
        if (isUndefinedTable(error)) return null;
        throw error;
      });
    if (!row) throw new NotFoundException('Font not found');
    const path = join(this.uploadDir(), 'fonts', row.filename);
    try {
      return { bytes: await readFile(path), mime: fontMime(row.format) };
    } catch {
      throw new NotFoundException('Font file is missing');
    }
  }
}

/**
 * @font-face rules for the uploaded library. Family names were validated
 * on upload; they are still quoted/escaped here. `urlFor` lets the web
 * layout point at the API origin.
 */
export function fontFaceCss(
  fonts: Pick<FontRow, 'id' | 'family' | 'format' | 'weight' | 'style'>[],
  urlFor: (font: Pick<FontRow, 'id'>) => string,
): string {
  return fonts
    .map((font) => {
      const family = font.family.replace(/["\\]/g, '');
      const format = font.format === 'ttf' ? 'truetype' : font.format === 'otf' ? 'opentype' : font.format;
      return `@font-face { font-family: "${family}"; src: url("${urlFor(font)}") format("${format}"); font-weight: ${font.weight}; font-style: ${font.style}; font-display: swap; }`;
    })
    .join('\n');
}
