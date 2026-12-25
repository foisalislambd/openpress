/**
 * Minimal EXIF reader for the admin media detail screen.
 *
 * sharp exposes the raw EXIF block (`metadata().exif`) but does not decode
 * it, and no new dependency is allowed for this. This parses the TIFF
 * structure directly: IFD0 (make/model/software/description/datetime),
 * the Exif sub-IFD (capture time, exposure, aperture, ISO, focal length)
 * and the GPS sub-IFD. GPS coordinates are deliberately never returned or
 * stored — only `gpsPresent`, so the admin can see location data exists in
 * the file while nothing location-shaped reaches the database or any
 * public payload. EXIF as a whole is admin-only: the public attachment
 * presenter strips `metadata` entirely.
 */

export interface ExifData {
  make?: string;
  model?: string;
  software?: string;
  description?: string;
  artist?: string;
  dateTime?: string;
  dateTimeOriginal?: string;
  exposureTime?: string;
  fNumber?: number;
  iso?: number;
  focalLengthMm?: number;
  orientation?: number;
  gpsPresent?: boolean;
}

const TYPE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  7: 1, // UNDEFINED
  9: 4, // SLONG
  10: 8, // SRATIONAL
};

interface TiffReader {
  buf: Buffer;
  littleEndian: boolean;
}

function u16(reader: TiffReader, offset: number): number {
  return reader.littleEndian ? reader.buf.readUInt16LE(offset) : reader.buf.readUInt16BE(offset);
}

function u32(reader: TiffReader, offset: number): number {
  return reader.littleEndian ? reader.buf.readUInt32LE(offset) : reader.buf.readUInt32BE(offset);
}

function i32(reader: TiffReader, offset: number): number {
  return reader.littleEndian ? reader.buf.readInt32LE(offset) : reader.buf.readInt32BE(offset);
}

type TagValue = string | number | number[] | undefined;

/** Read one IFD into a tag -> value map. Bounds-checked throughout. */
function readIfd(reader: TiffReader, offset: number): Map<number, TagValue> {
  const tags = new Map<number, TagValue>();
  const { buf } = reader;
  if (offset < 0 || offset + 2 > buf.length) return tags;
  const count = u16(reader, offset);
  for (let i = 0; i < count; i += 1) {
    const entry = offset + 2 + i * 12;
    if (entry + 12 > buf.length) break;
    const tag = u16(reader, entry);
    const type = u16(reader, entry + 2);
    const values = u32(reader, entry + 4);
    const unit = TYPE_SIZES[type];
    if (!unit || values === 0 || values > 100_000) continue;
    const total = unit * values;
    const valueOffset = total <= 4 ? entry + 8 : u32(reader, entry + 8);
    if (valueOffset < 0 || valueOffset + total > buf.length) continue;
    tags.set(tag, decodeValue(reader, type, values, valueOffset));
  }
  return tags;
}

function decodeValue(
  reader: TiffReader,
  type: number,
  count: number,
  offset: number,
): TagValue {
  const { buf } = reader;
  if (type === 2) {
    return buf
      .subarray(offset, offset + count)
      .toString('utf8')
      .replace(/\0.*$/s, '')
      .trim();
  }
  const numbers: number[] = [];
  for (let i = 0; i < count; i += 1) {
    if (type === 1 || type === 7) numbers.push(buf[offset + i]);
    else if (type === 3) numbers.push(u16(reader, offset + i * 2));
    else if (type === 4) numbers.push(u32(reader, offset + i * 4));
    else if (type === 9) numbers.push(i32(reader, offset + i * 4));
    else if (type === 5 || type === 10) {
      const numerator = type === 5 ? u32(reader, offset + i * 8) : i32(reader, offset + i * 8);
      const denominator =
        type === 5 ? u32(reader, offset + i * 8 + 4) : i32(reader, offset + i * 8 + 4);
      numbers.push(denominator === 0 ? 0 : numerator / denominator);
    }
  }
  return numbers.length === 1 ? numbers[0] : numbers;
}

function asString(value: TagValue): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, 500) : undefined;
}

function asNumber(value: TagValue): number | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'number' && Number.isFinite(first) ? first : undefined;
}

/** "2024:05:01 12:30:00" (EXIF) -> ISO-ish "2024-05-01T12:30:00". */
function exifDate(value: TagValue): string | undefined {
  const raw = asString(value);
  if (!raw) return undefined;
  const match = raw.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}` : raw;
}

function exposureLabel(value: TagValue): string | undefined {
  const seconds = asNumber(value);
  if (!seconds || seconds <= 0) return undefined;
  if (seconds >= 1) return `${Number(seconds.toFixed(2))}s`;
  return `1/${Math.round(1 / seconds)}s`;
}

/**
 * Parse a raw EXIF block (with or without the "Exif\0\0" APP1 prefix, as
 * sharp returns it). Returns null when there is nothing usable.
 */
export function parseExif(input: Buffer | undefined | null): ExifData | null {
  if (!input || input.length < 8) return null;
  let buf = input;
  if (buf.subarray(0, 4).toString('ascii') === 'Exif') buf = buf.subarray(6);
  if (buf.length < 8) return null;
  const order = buf.subarray(0, 2).toString('ascii');
  if (order !== 'II' && order !== 'MM') return null;
  const reader: TiffReader = { buf, littleEndian: order === 'II' };
  if (u16(reader, 2) !== 42) return null;

  const ifd0 = readIfd(reader, u32(reader, 4));
  const exifOffset = asNumber(ifd0.get(0x8769));
  const gpsOffset = asNumber(ifd0.get(0x8825));
  const exifIfd = exifOffset ? readIfd(reader, exifOffset) : new Map<number, TagValue>();

  const data: ExifData = {
    make: asString(ifd0.get(0x010f)),
    model: asString(ifd0.get(0x0110)),
    software: asString(ifd0.get(0x0131)),
    description: asString(ifd0.get(0x010e)),
    artist: asString(ifd0.get(0x013b)),
    dateTime: exifDate(ifd0.get(0x0132)),
    orientation: asNumber(ifd0.get(0x0112)),
    dateTimeOriginal: exifDate(exifIfd.get(0x9003)),
    exposureTime: exposureLabel(exifIfd.get(0x829a)),
    fNumber: asNumber(exifIfd.get(0x829d)),
    iso: asNumber(exifIfd.get(0x8827)),
    focalLengthMm: asNumber(exifIfd.get(0x920a)),
    // Presence only — coordinates are never decoded, stored, or served.
    gpsPresent: gpsOffset ? readIfd(reader, gpsOffset).size > 0 : undefined,
  };
  for (const key of Object.keys(data) as (keyof ExifData)[]) {
    if (data[key] === undefined) delete data[key];
  }
  return Object.keys(data).length > 0 ? data : null;
}

/** Image metadata stored on the media row (admin-only presentation). */
export interface StoredMediaMetadata {
  format?: string;
  space?: string;
  channels?: number;
  density?: number;
  hasAlpha?: boolean;
  isProgressive?: boolean;
  exif?: ExifData;
}

export function metadataFromSharp(meta: {
  format?: string;
  space?: string;
  channels?: number;
  density?: number;
  hasAlpha?: boolean;
  isProgressive?: boolean;
  exif?: Buffer;
}): StoredMediaMetadata {
  const stored: StoredMediaMetadata = {
    format: meta.format,
    space: meta.space,
    channels: meta.channels,
    density: meta.density,
    hasAlpha: meta.hasAlpha,
    isProgressive: meta.isProgressive,
  };
  const exif = parseExif(meta.exif);
  if (exif) stored.exif = exif;
  for (const key of Object.keys(stored) as (keyof StoredMediaMetadata)[]) {
    if (stored[key] === undefined) delete stored[key];
  }
  return stored;
}
