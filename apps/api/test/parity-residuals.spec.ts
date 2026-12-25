import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { sendPublicXml } from '../src/feeds/feeds.controller';
import { metadataFromSharp, parseExif } from '../src/media/exif';
import { buildMediaQuery } from '../src/media/media-query';
import { MediaService } from '../src/media/media.service';
import {
  resolveUploadLimitMb,
  uploadLimitBytes,
  uploadTooLargeMessage,
} from '../src/media/upload-limit';
import {
  PRIVATE_CACHE_CONTROL,
  PUBLIC_CACHE_CONTROL,
  resetPublicCacheVersions,
} from '../src/core/public-cache';

describe('R2 upload limit (network ceiling, per-site lowering)', () => {
  it('resolves network default, ceiling, and site override', () => {
    assert.equal(resolveUploadLimitMb({}), 25);
    assert.equal(resolveUploadLimitMb({ network: 100 }), 100);
    assert.equal(resolveUploadLimitMb({ network: 9999 }), 512);
    assert.equal(resolveUploadLimitMb({ network: 0 }), 25);
    // Site may lower, never raise above the network ceiling.
    assert.equal(resolveUploadLimitMb({ network: 100, site: 10 }), 10);
    assert.equal(resolveUploadLimitMb({ network: 10, site: 100 }), 10);
    assert.equal(resolveUploadLimitMb({ network: '50', site: 'junk' }), 50);
    assert.equal(uploadLimitBytes(2), 2 * 1024 * 1024);
    assert.match(uploadTooLargeMessage(30 * 1024 * 1024, 25), /30\.0 MB.*25 MB upload limit/);
  });

  it('service reads network + site settings and rejects over-limit uploads', async () => {
    const db = {
      one: async (sql: string) => {
        if (sql.includes('FROM settings')) return { value: 5 };
        if (sql.includes('FROM site_options')) return { value: 2 };
        return null;
      },
      query: async () => [],
    };
    const service = new MediaService(db as never);
    assert.equal(await service.uploadLimitMb('site_main'), 2);
    await service.assertWithinUploadLimit(2 * 1024 * 1024);
    await assert.rejects(
      () => service.assertWithinUploadLimit(3 * 1024 * 1024),
      /exceeds the 2 MB upload limit/,
    );
    // create() enforces before touching storage/DB rows.
    await assert.rejects(
      () =>
        service.create(
          { size: 3 * 1024 * 1024, filename: 'x.bin', path: '/nope', mimetype: 'image/png' } as never,
          'user_1',
        ),
      /exceeds the 2 MB upload limit/,
    );
  });
});

describe('R2 feeds/sitemap public-cache headers', () => {
  function fakeRes() {
    const headers = new Map<string, string>();
    const res = {
      headers,
      statusCode: 200,
      body: '',
      ended: false,
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
        return res;
      },
      type() {
        return res;
      },
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      send(body: string) {
        res.body = body;
        return res;
      },
      end() {
        res.ended = true;
        return res;
      },
    };
    return res;
  }

  it('anonymous: public cache + ETag, 304 on matching If-None-Match', () => {
    resetPublicCacheVersions();
    const req = { method: 'GET', headers: {}, originalUrl: '/feed', url: '/feed' };
    const res = fakeRes();
    sendPublicXml(req as never, res as never, '<rss/>', 'application/rss+xml');
    assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
    const etag = res.headers.get('etag');
    assert.ok(etag);
    assert.equal(res.body, '<rss/>');

    const res2 = fakeRes();
    sendPublicXml(
      { ...req, headers: { 'if-none-match': etag } } as never,
      res2 as never,
      '<rss/>',
      'application/rss+xml',
    );
    assert.equal(res2.statusCode, 304);
    assert.equal(res2.ended, true);
    assert.equal(res2.body, '');
  });

  it('credentialed: private no-store, no ETag, never 304', () => {
    const res = fakeRes();
    sendPublicXml(
      {
        method: 'GET',
        headers: { cookie: 'op_session=abc', 'if-none-match': '*' },
        originalUrl: '/sitemap.xml',
        url: '/sitemap.xml',
      } as never,
      res as never,
      '<urlset/>',
      'application/xml',
    );
    assert.equal(res.headers.get('cache-control'), PRIVATE_CACHE_CONTROL);
    assert.equal(res.headers.get('etag'), undefined);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, '<urlset/>');
  });
});

/** Little-endian TIFF with Make/Model, Exif sub-IFD, and a GPS sub-IFD. */
function syntheticExif(): Buffer {
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(8);
  header.write('II', 0, 'ascii');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  chunks.push(header);
  // Layout: IFD0 @8 (4 entries = 2+48+4=54) -> strings @62, ExifIFD after, GPS last.
  const make = Buffer.from('Canon\0', 'ascii');
  const model = Buffer.from('EOS R5\0', 'ascii');
  const taken = Buffer.from('2024:05:01 12:30:00\0', 'ascii');
  const ifd0Size = 2 + 4 * 12 + 4;
  const stringsAt = 8 + ifd0Size;
  const exifAt = stringsAt + make.length + model.length + taken.length;
  const exifSize = 2 + 4 * 12 + 4;
  const gpsAt = exifAt + exifSize;

  const entry = (tag: number, type: number, count: number, value: number) => {
    const buf = Buffer.alloc(12);
    buf.writeUInt16LE(tag, 0);
    buf.writeUInt16LE(type, 2);
    buf.writeUInt32LE(count, 4);
    buf.writeUInt32LE(value, 8);
    return buf;
  };
  const ifd = (entries: Buffer[]) => {
    const count = Buffer.alloc(2);
    count.writeUInt16LE(entries.length, 0);
    return Buffer.concat([count, ...entries, Buffer.alloc(4)]);
  };
  // Rationals live after the GPS IFD: exposure 1/125, f/2.8, focal 50mm.
  const rationalsAt = gpsAt + (2 + 2 * 12 + 4);
  const rational = (num: number, den: number) => {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE(num, 0);
    buf.writeUInt32LE(den, 4);
    return buf;
  };
  chunks.push(
    ifd([
      entry(0x010f, 2, make.length, stringsAt),
      entry(0x0110, 2, model.length, stringsAt + make.length),
      entry(0x8769, 4, 1, exifAt),
      entry(0x8825, 4, 1, gpsAt),
    ]),
    make,
    model,
    taken,
    ifd([
      entry(0x9003, 2, taken.length, stringsAt + make.length + model.length),
      entry(0x829a, 5, 1, rationalsAt),
      entry(0x829d, 5, 1, rationalsAt + 8),
      entry(0x8827, 3, 1, 200),
    ]),
    // GPS latitude ref + latitude rationals: must never be decoded/stored.
    ifd([entry(0x0001, 2, 2, 0x4e), entry(0x0002, 5, 3, rationalsAt + 24)]),
    rational(1, 125),
    rational(28, 10),
    rational(50, 1),
    rational(51, 1),
    rational(30, 1),
    rational(0, 1),
  );
  return Buffer.concat(chunks);
}

describe('R2 EXIF extraction (admin-only, GPS stripped)', () => {
  it('parses camera/exposure fields and never returns GPS coordinates', () => {
    const exif = parseExif(syntheticExif());
    assert.ok(exif);
    assert.equal(exif.make, 'Canon');
    assert.equal(exif.model, 'EOS R5');
    assert.equal(exif.dateTimeOriginal, '2024-05-01T12:30:00');
    assert.equal(exif.exposureTime, '1/125s');
    assert.equal(exif.fNumber, 2.8);
    assert.equal(exif.iso, 200);
    assert.equal(exif.gpsPresent, true);
    assert.ok(!JSON.stringify(exif).includes('51'));
    assert.equal(parseExif(Buffer.from('not exif at all')), null);
    assert.equal(parseExif(undefined), null);
  });

  it('round-trips through sharp metadata on a real JPEG', async () => {
    const jpeg = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#336699' },
    })
      .withExif({ IFD0: { Make: 'Nikon', Model: 'Z6' } })
      .jpeg()
      .toBuffer();
    const meta = await sharp(jpeg).metadata();
    const stored = metadataFromSharp(meta);
    assert.equal(stored.format, 'jpeg');
    assert.equal(stored.exif?.make, 'Nikon');
    assert.equal(stored.exif?.model, 'Z6');
  });
});

describe('R2 media trash query filter', () => {
  it('defaults to active, trash lists only trashed, all lists both', () => {
    const base = { siteId: 'site_main' };
    assert.ok(buildMediaQuery(base).where.includes('"deletedAt" IS NULL'));
    assert.ok(buildMediaQuery({ ...base, status: 'trash' }).where.includes('"deletedAt" IS NOT NULL'));
    assert.ok(!buildMediaQuery({ ...base, status: 'all' }).where.includes('deletedAt'));
    assert.ok(buildMediaQuery({ ...base, status: 'bogus' }).where.includes('"deletedAt" IS NULL'));
  });
});

describe('R2 media trash / restore / permanent + attachment', () => {
  function fakeDb(row: Record<string, unknown>) {
    const state = { row: { ...row }, deleted: false };
    const db = {
      one: async (sql: string) => {
        if (sql.startsWith('DELETE FROM media')) {
          state.deleted = true;
          return {
            id: state.row.id,
            filename: state.row.filename,
            sizes: {},
            storageKey: state.row.filename,
            originalKey: null,
          };
        }
        if (sql.includes('FROM contents')) return { title: 'Hello', slug: 'hello' };
        if (sql.includes('FROM media')) return state.deleted ? null : { ...state.row };
        return null;
      },
      query: async (sql: string) => {
        if (sql.includes('SET "deletedAt" = now()')) state.row.deletedAt = new Date().toISOString();
        if (sql.includes('SET "deletedAt" = NULL')) state.row.deletedAt = null;
        return [];
      },
    };
    return { db, state };
  }
  const row = {
    id: 'med1',
    filename: 'hero.png',
    url: '/uploads/hero.png',
    mimeType: 'image/png',
    size: 10,
    width: 8,
    height: 8,
    alt: 'Hero',
    caption: null,
    sizes: {},
    focalX: 0.5,
    focalY: 0.5,
    storageKey: 'hero.png',
    uploaderId: 'user_1',
    createdAt: new Date().toISOString(),
    slug: 'hero',
    deletedAt: null,
    originalKey: null,
    metadata: { exif: { make: 'Canon', gpsPresent: true } },
    parentId: null,
  };

  it('soft-deletes, blocks permanent delete until trashed, restores', async () => {
    const { db, state } = fakeDb(row);
    const service = new MediaService(db as never);
    await assert.rejects(
      () => service.removePermanent('med1', { userId: 'user_1', editOthers: false }),
      /Move this media item to the trash/,
    );
    assert.deepEqual(await service.remove('med1', { userId: 'user_1', editOthers: false }), {
      id: 'med1',
      trashed: true,
    });
    assert.ok(state.row.deletedAt);
    const restored = await service.restore('med1', { userId: 'user_1', editOthers: false });
    assert.equal(state.row.deletedAt, null);
    assert.equal((restored as { exif?: { make?: string } }).exif?.make, 'Canon');
    await service.remove('med1', { userId: 'user_1', editOthers: false });
    const gone = await service.removePermanent('med1', { userId: 'user_1', editOthers: false });
    assert.deepEqual(gone, { id: 'med1', deleted: true });
    assert.equal(state.deleted, true);
  });

  it('public attachment strips EXIF/metadata and links the parent', async () => {
    const { db } = fakeDb(row);
    const service = new MediaService(db as never);
    const attachment = (await service.findPublicAttachment('hero')) as Record<string, unknown>;
    assert.equal(attachment.slug, 'hero');
    assert.equal(attachment.exif, undefined);
    assert.equal(attachment.metadata, undefined);
    assert.equal(attachment.hasOriginal, undefined);
    assert.equal(attachment.uploaderId, undefined);
    assert.deepEqual(attachment.parent, { title: 'Hello', slug: 'hello', url: '/hello' });
  });
});

describe('R2 restore-original swaps files and regenerates', () => {
  it('edit backup is created once; restore swaps current <-> original', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'op-media-'));
    const previous = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = dir;
    try {
      const original = await sharp({
        create: { width: 40, height: 20, channels: 3, background: '#ff0000' },
      })
        .png()
        .toBuffer();
      await writeFile(join(dir, 'hero.png'), original);
      const row: Record<string, unknown> = {
        id: 'med1',
        filename: 'hero.png',
        url: '/uploads/hero.png',
        mimeType: 'image/png',
        size: original.length,
        width: 40,
        height: 20,
        alt: null,
        caption: null,
        sizes: {},
        focalX: 0.5,
        focalY: 0.5,
        storageKey: 'hero.png',
        uploaderId: 'user_1',
        createdAt: new Date().toISOString(),
        slug: 'hero',
        deletedAt: null,
        originalKey: null,
        metadata: {},
        parentId: null,
        siteId: 'site_main',
      };
      const db = {
        one: async (sql: string, params?: unknown[]) => {
          if (sql.includes('SET width')) {
            row.width = params?.[1];
            row.height = params?.[2];
            row.sizes = JSON.parse(String(params?.[3]));
          }
          return sql.includes('FROM media') || sql.includes('UPDATE media') ? { ...row } : null;
        },
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('SET "originalKey"')) row.originalKey = params?.[1];
          if (sql.includes('SET width')) {
            row.width = params?.[1];
            row.height = params?.[2];
            row.sizes = JSON.parse(String(params?.[3]));
          }
          if (sql.startsWith('UPDATE media SET url')) {
            row.width = params?.[2];
            row.height = params?.[3];
            row.sizes = JSON.parse(String(params?.[4]));
          }
          return [];
        },
      };
      const service = new MediaService(db as never);
      const actor = { userId: 'user_1', editOthers: false };
      const cropped = (await service.crop(
        'med1',
        { x: 0, y: 0, width: 10, height: 10 },
        actor,
      )) as { width?: number; hasOriginal?: boolean };
      assert.equal(cropped.width, 10);
      assert.equal(cropped.hasOriginal, true);
      assert.equal(row.originalKey, 'hero-original.png');
      assert.ok((await stat(join(dir, 'hero-original.png'))).size > 0);

      const restored = (await service.restoreOriginal('med1', actor)) as {
        width?: number;
        height?: number;
        hasOriginal?: boolean;
      };
      assert.equal(restored.width, 40);
      assert.equal(restored.height, 20);
      assert.equal(restored.hasOriginal, true);
      // Swap is reversible: the cropped version is now the backup.
      const backupMeta = await sharp(join(dir, 'hero-original.png')).metadata();
      assert.equal(backupMeta.width, 10);
    } finally {
      if (previous === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('R2 BACKUP_DIR persistent volume in compose', () => {
  it('prod compose and GHCR scaffold both mount a backups volume', async () => {
    const root = join(__dirname, '..', '..', '..');
    const prod = await readFile(join(root, 'docker-compose.prod.yml'), 'utf8');
    // Generated projects exclude the create-openpress package itself, so the
    // scaffold source only exists in the monorepo; the prod compose file is
    // always present and always checked.
    const scaffold = await readFile(
      join(root, 'packages/create-openpress/lib/scaffold.mjs'),
      'utf8',
    ).catch(() => null);
    for (const text of scaffold === null ? [prod] : [prod, scaffold]) {
      assert.ok(text.includes('BACKUP_DIR: /app/apps/api/backups'));
      assert.ok(text.includes('backups:/app/apps/api/backups'));
      assert.ok(/^ {2}backups:$/m.test(text));
    }
  });
});

// ---------------------------------------------------------------------------
// R1 residuals: metabox wiring, block variations, calendar/archives links,
// postContent body context, plugin comment policy, per-site hook dispatch.
// ---------------------------------------------------------------------------
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ContentService } from '../src/content/content.service';
import { DynamicBlocksService } from '../src/dynamic-blocks/dynamic-blocks.service';
import { archivesHtml, calendarHtml } from '../src/dynamic-blocks/dynamic-render';
import {
  ExtensionRegistry,
  normalizeBlockVariations,
} from '../src/extensions/extension-registry';
import { handlePluginCall } from '../src/extensions/plugin-calls';
import { PluginsService } from '../src/extensions/plugins.service';
import { HooksService } from '../src/hooks/hooks.service';
import { runWithSite } from '../src/sites/site-context';

describe('R1 metabox definitions + save validation', () => {
  it('registry exposes metabox fields per post type, first key wins', () => {
    const registry = new ExtensionRegistry();
    registry.addMetaBox({
      pluginId: 'plug-a',
      id: 'box',
      title: 'Box',
      postTypes: ['post'],
      fields: [
        { key: 'rating', label: 'Rating', type: 'number', min: 0, max: 5 },
        { key: 'flag', label: 'Flag', type: 'checkbox' },
      ],
    });
    registry.addMetaBox({
      pluginId: 'plug-b',
      id: 'box2',
      title: 'Box 2',
      postTypes: ['page'],
      fields: [{ key: 'rating', label: 'Other', type: 'text' }],
    });
    assert.equal(registry.metaboxFieldsFor(['post']).get('rating')?.type, 'number');
    assert.equal(registry.metaboxFieldsFor(['page']).get('rating')?.type, 'text');
    assert.equal(registry.metaboxFieldsFor(['book']).size, 0);
    assert.equal(registry.listMetaBoxes()[0].fields[0].min, 0);
  });

  it('content save coerces metabox values and rejects invalid ones', async () => {
    const registry = new ExtensionRegistry();
    registry.addMetaBox({
      pluginId: 'plug-a',
      id: 'box',
      title: 'Box',
      postTypes: ['post'],
      fields: [
        { key: 'rating', label: 'Rating', type: 'number', min: 0, max: 5 },
        { key: 'flag', label: 'Flag', type: 'checkbox' },
        { key: 'accent', label: 'Accent', type: 'color' },
      ],
    });
    const service = new ContentService(
      { query: async () => [] } as never,
      new HooksService(new EventEmitter2()),
      registry,
      {} as never,
      {} as never,
      { allows: async () => true } as never,
      { get: () => undefined } as never,
    );
    const validatedFields = (
      service as unknown as {
        validatedFields: (
          fields: Record<string, unknown>,
          postType: string,
          user: { sub: string },
        ) => Promise<[string, unknown][]>;
      }
    ).validatedFields.bind(service);
    const entries = await validatedFields(
      { rating: '4', flag: 'true', accent: '#AABBCC', other: 'kept' },
      'post',
      { sub: 'u1' },
    );
    assert.deepEqual(Object.fromEntries(entries), {
      rating: 4,
      flag: true,
      accent: '#aabbcc',
      other: 'kept',
    });
    await assert.rejects(
      () => validatedFields({ rating: 9 }, 'post', { sub: 'u1' }),
      /at most 5/,
    );
    await assert.rejects(
      () => validatedFields({ accent: 'red' }, 'post', { sub: 'u1' }),
      /hex color/,
    );
  });
});

describe('R1 block variation registry pass-through', () => {
  it('sanitizes variations and exposes them via blocksForEditor', () => {
    const registry = new ExtensionRegistry();
    registry.addBlock({
      pluginId: 'plug-a',
      name: 'plug-a/card',
      title: 'Card',
      variations: [
        {
          name: 'wide',
          title: 'Wide card',
          description: 'x'.repeat(400),
          icon: 'columns',
          keywords: ['hero', 42 as never],
          attributes: { level: 2, evil: { nested: true } as never, label: 'ok' },
          innerBlocks: [
            { name: 'paragraph', attributes: { align: 'center' } },
            { name: 'Bad Name!' },
            {
              name: 'group',
              innerBlocks: [{ name: 'heading', innerBlocks: [{ name: 'paragraph' }] }],
            },
          ],
          isDefault: true,
        },
        { name: 'wide', title: 'Duplicate', description: '', icon: '', keywords: [], attributes: {} },
        { name: 'BAD NAME', title: 'Nope', description: '', icon: '', keywords: [], attributes: {} },
        { name: 'plain', title: 'Plain', description: '', icon: 'x', keywords: [], attributes: {}, isDefault: true },
      ],
    });
    const [block] = registry.blocksForEditor();
    assert.equal(block.variations.length, 2);
    const [wide, plain] = block.variations;
    assert.equal(wide.description.length, 300);
    assert.deepEqual(wide.keywords, ['hero']);
    assert.deepEqual(wide.attributes, { level: 2, label: 'ok' });
    assert.deepEqual(
      wide.innerBlocks?.map((node) => node.name),
      ['paragraph', 'group'],
    );
    assert.equal(wide.isDefault, true);
    assert.equal(plain.isDefault, undefined);
  });

  it('normalizeBlockVariations drops non-arrays and caps the list', () => {
    assert.deepEqual(normalizeBlockVariations('nope'), []);
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: `v${i}`,
      title: `V${i}`,
    }));
    assert.equal(normalizeBlockVariations(many).length, 20);
  });
});

describe('R1 calendar/archives month links', () => {
  it('calendar caption links to /date/YYYY/MM', () => {
    const html = calendarHtml(2026, 2, new Set([3]), undefined, new Date('2026-02-14T00:00:00Z'));
    assert.ok(html.includes('<a href="/date/2026/02">February 2026</a>'));
  });

  it('archives rows link each month with zero-padded month', () => {
    const html = archivesHtml(
      [
        { month: '2026-02-01T00:00:00.000Z', count: 3 },
        { month: new Date('2025-12-01T00:00:00Z'), count: 1 },
      ],
      undefined,
    );
    assert.ok(html.includes('<a href="/date/2026/02">February 2026</a>'));
    assert.ok(html.includes('<a href="/date/2025/12">December 2025</a>'));
    assert.ok(html.includes('(3)'));
  });
});

describe('R1 postContent body context', () => {
  const paragraph = (text: string) => ({
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text, styles: {} }],
    children: [],
  });

  it('renders the context body, expanding nested dynamics, with recursion guard', async () => {
    const service = new DynamicBlocksService({ query: async () => [] } as never);
    const body = [
      paragraph('Hello body'),
      { type: 'postContent', props: {}, content: [], children: [] },
      { type: 'search', props: {}, content: [], children: [] },
    ];
    const blocks = (await service.expand(
      [{ type: 'postContent', props: {}, content: [], children: [] }],
      { id: 'p1', title: 'T', blocks: body },
    )) as { props?: { html?: string } }[];
    const html = String(blocks[0].props?.html ?? '');
    assert.ok(html.includes('Hello body'));
    assert.ok(html.includes('action="/search"'));
    // The nested postContent rendered empty: body text appears once.
    assert.equal(html.split('Hello body').length - 1, 1);
  });

  it('decoratePublic passes the post body so postContent renders it', async () => {
    const registry = new ExtensionRegistry();
    const service = new ContentService(
      { query: async () => [] } as never,
      new HooksService(new EventEmitter2()),
      registry,
      {} as never,
      { expandSyncedPatterns: async (blocks: unknown[]) => blocks } as never,
      { allows: async () => true } as never,
      { get: () => undefined } as never,
      new DynamicBlocksService({ query: async () => [] } as never),
    );
    const decorate = (
      service as unknown as {
        decoratePublic: (
          view: Record<string, unknown>,
          settings: Record<string, unknown>,
        ) => Promise<{ blocks: { type: string; props?: { html?: string } }[] }>;
      }
    ).decoratePublic.bind(service);
    const view = await decorate(
      {
        id: 'p1',
        title: 'Title',
        slug: 'title',
        excerpt: null,
        blocks: [
          paragraph('Decorated body'),
          { type: 'postContent', props: {}, content: [], children: [] },
        ],
      },
      {},
    );
    const postContent = view.blocks.find((block) => block.props?.html?.includes('op-postContent'));
    assert.ok(postContent?.props?.html?.includes('Decorated body'));
  });

  it('preservePostContext leaves template post blocks for web binding', async () => {
    const service = new DynamicBlocksService({ query: async () => [] } as never);
    const blocks = (await service.expand(
      [
        { type: 'postTitle', props: {}, content: [], children: [] },
        { type: 'postContent', props: {}, content: [], children: [] },
        { type: 'search', props: {}, content: [], children: [] },
      ],
      {},
      { preservePostContext: true },
    )) as { type: string }[];
    assert.deepEqual(
      blocks.map((block) => block.type),
      ['postTitle', 'postContent', 'html'],
    );
  });
});

describe('R1 plugin comments.create policy', () => {
  function commentDeps(settings: Record<string, unknown>, hooks = new HooksService(new EventEmitter2())) {
    const inserts: unknown[][] = [];
    const db = {
      async query(sql: string) {
        if (sql.includes('site_options')) {
          return Object.entries(settings).map(([key, value]) => ({ key, value }));
        }
        return [];
      },
      async one(sql: string, params: unknown[] = []) {
        if (sql.includes('INSERT INTO comments')) {
          inserts.push(params);
          return { id: 'c1', contentId: params[1], status: params[5] };
        }
        if (sql.includes('FROM contents')) return { id: 'post1' };
        return null;
      },
    };
    return {
      inserts,
      deps: {
        db: db as never,
        hooks,
        registry: new ExtensionRegistry(),
        core: { capabilitiesFor: () => [] } as never,
        cron: { schedule: async () => ({ id: '1' }) },
        manifest: {
          id: 'plug-a',
          name: 'Plug',
          version: '1.0.0',
          main: 'index.js',
          permissions: ['comments'] as never,
        },
      },
    };
  }

  it('disallowed words land in SPAM, moderation words in PENDING', async () => {
    const { deps, inserts } = commentDeps({
      commentModeration: false,
      commentDisallowedWords: 'casino',
      commentModerationWords: 'review-me',
    });
    const spam = (await handlePluginCall(deps, 'comments.create', [
      { contentId: 'post1', body: 'best casino deals', name: 'Bot', email: 'b@x.test' },
    ])) as { status: string };
    assert.equal(spam.status, 'SPAM');
    const held = (await handlePluginCall(deps, 'comments.create', [
      { contentId: 'post1', body: 'please review-me', name: 'Ann', email: 'a@x.test' },
    ])) as { status: string };
    assert.equal(held.status, 'PENDING');
    const clean = (await handlePluginCall(deps, 'comments.create', [
      { contentId: 'post1', body: 'nice post', name: 'Ann', email: 'a@x.test' },
    ])) as { status: string };
    assert.equal(clean.status, 'APPROVED');
    assert.equal(inserts.length, 3);
  });

  it('comment.spam_check verdict applies and never sees guest email', async () => {
    const hooks = new HooksService(new EventEmitter2());
    let seen: Record<string, unknown> | null = null;
    hooks.addFilter('comment.spam_check', (_value, context) => {
      seen = context as Record<string, unknown>;
      return 'spam';
    });
    const { deps } = commentDeps({ commentModeration: false }, hooks);
    const row = (await handlePluginCall(deps, 'comments.create', [
      { contentId: 'post1', body: 'hello', name: 'Ann', email: 'secret@x.test' },
    ])) as { status: string };
    assert.equal(row.status, 'SPAM');
    assert.ok(seen);
    assert.equal(JSON.stringify(seen).includes('secret@x.test'), false);
  });
});

describe('R1 per-site hook dispatch filtering', () => {
  it('site-only plugin misses other sites, network + core always run', async () => {
    const previous = process.env.OPENPRESS_MUST_USE_DIR;
    process.env.OPENPRESS_MUST_USE_DIR = '';
    try {
      let rows = [
        { siteId: 'site_a', pluginId: 'plug-a', enabled: true },
        { siteId: '*', pluginId: 'plug-net', enabled: true },
        { siteId: 'site_b', pluginId: 'plug-a', enabled: false },
      ];
      const db = {
        async query(sql: string) {
          if (sql.includes('FROM site_plugins')) return rows;
          return [];
        },
        async one() {
          return null;
        },
      };
      const hooks = new HooksService(new EventEmitter2());
      const service = new PluginsService(
        db as never,
        hooks,
        new ExtensionRegistry(),
        { clear() {}, capabilitiesFor: () => [] } as never,
        {} as never,
        {} as never,
      );
      const seen: string[] = [];
      hooks.addAction('content.published', () => seen.push('core'));
      hooks.addAction('content.published', () => seen.push('plug-a'), 10, { pluginId: 'plug-a' });
      hooks.addAction('content.published', () => seen.push('plug-net'), 10, { pluginId: 'plug-net' });
      hooks.addFilter('the_title', (value) => `${value}-a`, 10, { pluginId: 'plug-a' });
      hooks.addFilter('the_title', (value) => `${value}-core`, 20);

      await runWithSite('site_b', () => hooks.doAction('content.published'));
      assert.deepEqual(seen, ['core', 'plug-net']);
      assert.equal(await runWithSite('site_b', () => hooks.applyFilters('the_title', 'T')), 'T-core');

      seen.length = 0;
      await runWithSite('site_a', () => hooks.doAction('content.published'));
      assert.deepEqual(seen, ['core', 'plug-a', 'plug-net']);
      assert.equal(await runWithSite('site_a', () => hooks.applyFilters('the_title', 'T')), 'T-a-core');

      // No explicit site context (startup/cron): global dispatch.
      seen.length = 0;
      await hooks.doAction('content.published');
      assert.deepEqual(seen, ['core', 'plug-a', 'plug-net']);

      // Matrix write invalidates the cache immediately.
      rows = rows.filter((row) => !(row.siteId === 'site_a' && row.pluginId === 'plug-a'));
      await (
        service as unknown as {
          writeSitePlugin: (siteId: string, id: string, enabled: boolean) => Promise<void>;
        }
      ).writeSitePlugin('site_a', 'plug-a', false);
      assert.equal(await service.pluginEnabledForSite('plug-a', 'site_a'), false);
      assert.equal(await service.pluginEnabledForSite('plug-net', 'site_b'), true);
    } finally {
      if (previous === undefined) delete process.env.OPENPRESS_MUST_USE_DIR;
      else process.env.OPENPRESS_MUST_USE_DIR = previous;
    }
  });
});

// ---------------------------------------------------------------------------
// R3 residuals (author change, post formats, capabilities, settings depth,
// changesets, block widgets, enforced 2FA). Distinct describes appended by
// the R3 worker; do not merge with the R2 describes above.
// ---------------------------------------------------------------------------
import { ALL_CAPABILITIES, ROLE_CAPABILITIES, can } from '../src/auth/capabilities';
import {
  normalizeGraceDays,
  normalizeRequiredRoles,
  twoFactorDecision,
} from '../src/auth/two-factor-policy';
import { buildContentQuery } from '../src/content/content-query';
import {
  POST_FORMATS,
  isPostFormat,
  normalizePostFormat,
  postFormatClass,
} from '../src/content/post-formats';
import { plannedSizes, resizeOptions, sizeSpecFromSettings } from '../src/media/image-sizes';
import { sanitizeChangesetChanges, validateScheduleTime } from '../src/settings/changeset-policy';
import {
  effectiveBase,
  normalizePermalinkBase,
  permalinkBaseDecision,
  termArchivePath,
} from '../src/settings/permalink-bases';
import { coreWidgetView, isCoreWidget, sanitizeWidgetSettings } from '../src/widgets/widget-render';

describe('R3 post formats', () => {
  it('knows the nine WP formats plus standard', () => {
    assert.deepEqual([...POST_FORMATS], [
      'standard',
      'aside',
      'gallery',
      'link',
      'image',
      'quote',
      'status',
      'video',
      'audio',
      'chat',
    ]);
    assert.equal(isPostFormat('gallery'), true);
    assert.equal(isPostFormat('bogus'), false);
  });

  it('normalizes with the writing default as fallback', () => {
    assert.equal(normalizePostFormat('quote', 'aside'), 'quote');
    assert.equal(normalizePostFormat(undefined, 'aside'), 'aside');
    assert.equal(normalizePostFormat('nope', 'also-nope'), 'standard');
    assert.equal(postFormatClass('video'), 'format-video');
    assert.equal(postFormatClass(undefined), 'format-standard');
  });

  it('filters the content list by format with a bound parameter', () => {
    const built = buildContentQuery({ type: 'POST', format: 'aside' });
    assert.ok(built.where.includes('c.format = $'));
    assert.ok(built.params.includes('aside'));
    assert.throws(() => buildContentQuery({ format: 'aside; DROP' }), /Invalid post format/);
  });
});

describe('R3 capability catalog', () => {
  it('expands to ~60 caps with admin holding all of them', () => {
    assert.equal(ALL_CAPABILITIES.length, 60);
    assert.equal(new Set(ALL_CAPABILITIES).size, 60);
    assert.deepEqual([...ROLE_CAPABILITIES.ADMIN].sort(), [...ALL_CAPABILITIES].sort());
  });

  it('keeps every legacy grant (no lockout) and adds WP-shaped grants', () => {
    for (const legacy of [
      'edit_posts',
      'edit_others_posts',
      'publish_posts',
      'delete_others_posts',
      'edit_pages',
      'moderate_comments',
      'upload_files',
      'manage_categories',
      'edit_theme_options',
      'activate_plugins',
      'manage_options',
      'list_users',
      'create_users',
      'edit_users',
      'delete_users',
    ] as const) {
      assert.equal(can('ADMIN', legacy), true, legacy);
    }
    assert.equal(can('EDITOR', 'edit_others_pages'), true);
    assert.equal(can('EDITOR', 'delete_comments'), true);
    assert.equal(can('EDITOR', 'customize'), true);
    assert.equal(can('EDITOR', 'manage_options'), false);
    assert.equal(can('AUTHOR', 'edit_published_posts'), true);
    assert.equal(can('AUTHOR', 'assign_terms'), true);
    assert.equal(can('AUTHOR', 'edit_others_posts'), false);
    assert.deepEqual(ROLE_CAPABILITIES.CONTRIBUTOR, ['read', 'edit_posts', 'delete_posts']);
    assert.deepEqual(ROLE_CAPABILITIES.SUBSCRIBER, ['read']);
  });

  it('migration 025 unions builtin roles and never rewrites custom roles', async () => {
    const sql = await readFile(
      join(__dirname, '..', 'db', 'migrations', '025_post_formats.sql'),
      'utf8',
    );
    assert.ok(sql.includes('ADD COLUMN IF NOT EXISTS format'));
    assert.ok(sql.includes('customizer_changesets'));
    assert.ok(sql.includes("WHERE slug = 'ADMIN' AND builtin = true"));
    assert.ok(sql.includes('ON CONFLICT (slug) DO NOTHING'));
    for (const match of sql.matchAll(/UPDATE roles[\s\S]*?;/g)) {
      assert.ok(match[0].includes('builtin = true'), match[0].slice(0, 80));
    }
    for (const cap of ALL_CAPABILITIES) {
      assert.ok(sql.includes(`'${cap}'`), `migration missing ${cap}`);
    }
  });
});

describe('R3 permalink category/tag bases', () => {
  it('normalizes and rejects reserved or malformed bases', () => {
    assert.equal(normalizePermalinkBase(''), '');
    assert.equal(normalizePermalinkBase('/Topics/'), 'topics');
    assert.equal(normalizePermalinkBase('admin'), null);
    assert.equal(normalizePermalinkBase('two/segments'), null);
    assert.equal(normalizePermalinkBase('bad slug!'), null);
    assert.equal(effectiveBase('', 'category'), 'category');
    assert.equal(effectiveBase('topics', 'category'), 'topics');
  });

  it('generates term links under the configured base', () => {
    assert.equal(termArchivePath('category', 'news', {}), '/category/news');
    assert.equal(termArchivePath('category', 'news', { categoryBase: 'topics' }), '/topics/news');
    assert.equal(termArchivePath('tag', 'a b', { tagBase: 'labels' }), '/labels/a%20b');
  });

  it('routes custom bases and redirects the built-in path', () => {
    const bases = { categoryBase: 'topics', tagBase: 'labels' };
    assert.deepEqual(permalinkBaseDecision('/topics/news', bases), {
      action: 'rewrite',
      slug: 'category/news',
    });
    assert.deepEqual(permalinkBaseDecision('/category/news', bases), {
      action: 'redirect',
      to: '/topics/news',
      statusCode: 301,
    });
    assert.deepEqual(permalinkBaseDecision('/labels/x', bases), {
      action: 'rewrite',
      slug: 'tag/x',
    });
    assert.deepEqual(permalinkBaseDecision('/category/news', {}), { action: 'none' });
    assert.deepEqual(permalinkBaseDecision('/topics', bases), { action: 'none' });
    assert.deepEqual(permalinkBaseDecision('/hello-world', bases), { action: 'none' });
  });
});

describe('R3 media size settings', () => {
  it('reads widths, heights and crop flags from settings', () => {
    const spec = sizeSpecFromSettings({
      thumbnailSize: 200,
      thumbnailHeight: 200,
      thumbnailCrop: true,
      mediumSize: 600,
      mediumHeight: 400,
      mediumCrop: false,
      largeSize: 1600,
    });
    assert.deepEqual(spec.thumbnail, { width: 200, height: 200, crop: true });
    assert.deepEqual(spec.medium, { width: 600, height: 400, crop: false });
    assert.deepEqual(spec.large, { width: 1600, height: undefined, crop: false });
    assert.deepEqual(sizeSpecFromSettings({}).thumbnail, {
      width: 150,
      height: 150,
      crop: true,
    });
  });

  it('plans cropped sizes and resize options', () => {
    const planned = plannedSizes(
      1200,
      sizeSpecFromSettings({ thumbnailSize: 150, thumbnailHeight: 150, thumbnailCrop: true }),
      900,
    );
    const thumbnail = planned.find((size) => size.name === 'thumbnail');
    assert.deepEqual(thumbnail, { name: 'thumbnail', width: 150, height: 150, crop: true });
    assert.deepEqual(resizeOptions(thumbnail!), {
      width: 150,
      height: 150,
      fit: 'cover',
      withoutEnlargement: true,
    });
    assert.deepEqual(plannedSizes(400, { thumbnail: 150, medium: 300, large: 1024 }), [
      { name: 'thumbnail', width: 150 },
      { name: 'medium', width: 300 },
    ]);
  });
});

describe('R3 customizer changesets', () => {
  it('only allows customizer keys into a changeset', () => {
    const ok = sanitizeChangesetChanges({
      siteTitle: 'New',
      themeMods: { accent: '#123456' },
      require2faRoles: ['ADMIN'],
      enabledPlugins: ['evil'],
    });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual(Object.keys(ok.changes).sort(), ['siteTitle', 'themeMods']);
    assert.equal(sanitizeChangesetChanges({ manage_options: true }).ok, false);
    assert.equal(sanitizeChangesetChanges(null).ok, false);
  });

  it('validates schedule times', () => {
    const now = Date.parse('2026-12-25T00:00:00Z');
    assert.equal(validateScheduleTime('2026-12-26T00:00:00Z', now).ok, true);
    assert.equal(validateScheduleTime('2026-12-24T00:00:00Z', now).ok, false);
    assert.equal(validateScheduleTime('not-a-date', now).ok, false);
    assert.equal(validateScheduleTime('', now).ok, false);
  });
});

describe('R3 block-based widget area', () => {
  it('registers blocks as a core widget type and stores its block list', () => {
    assert.equal(isCoreWidget('blocks'), true);
    const blocks = [
      { type: 'paragraph', content: [{ type: 'text', text: 'Hello', styles: {} }] },
    ];
    assert.deepEqual(sanitizeWidgetSettings('blocks', { title: 'Intro', blocks }).blocks, blocks);
    assert.equal(sanitizeWidgetSettings('text', { text: 'x', blocks }).blocks, undefined);
  });

  it('renders block HTML publicly and honors the category base', () => {
    const view = coreWidgetView(
      { id: 'w1', type: 'blocks', settings: { title: 'Intro', blocks: [] } },
      { blocksHtml: '<p>Hello</p>' },
    );
    assert.equal(view?.text, '<p>Hello</p>');
    const categories = coreWidgetView(
      { id: 'w2', type: 'categories', settings: {} },
      { categories: [{ name: 'News', slug: 'news' }], categoryBase: 'topics' },
    );
    assert.equal(categories?.items?.[0].href, '/topics/news');
  });
});

describe('R3 enforced 2FA policy', () => {
  const now = Date.parse('2026-12-25T00:00:00Z');

  it('normalizes role lists and grace days', () => {
    assert.deepEqual(normalizeRequiredRoles(['admin', 'EDITOR', 'admin', 'bad role!']), [
      'ADMIN',
      'EDITOR',
    ]);
    assert.deepEqual(normalizeRequiredRoles('ADMIN'), []);
    assert.equal(normalizeGraceDays(7), 7);
    assert.equal(normalizeGraceDays(-3), 0);
    assert.equal(normalizeGraceDays(999), 90);
  });

  it('warns during grace, requires setup after it, never for sole admin', () => {
    const first = twoFactorDecision(['EDITOR'], 7, {
      role: 'EDITOR',
      enrolled: false,
      graceUntil: null,
      soleAdmin: false,
      now,
    });
    assert.equal(first.required, true);
    assert.equal(first.warning, true);
    assert.equal(first.setupRequired, false);
    assert.equal(first.graceUntil, '2027-01-01T00:00:00.000Z');

    const expired = twoFactorDecision(['EDITOR'], 7, {
      role: 'EDITOR',
      enrolled: false,
      graceUntil: '2026-12-20T00:00:00.000Z',
      soleAdmin: false,
      now,
    });
    assert.equal(expired.setupRequired, true);
    assert.equal(expired.warning, false);

    const soleAdmin = twoFactorDecision(['ADMIN'], 0, {
      role: 'ADMIN',
      enrolled: false,
      graceUntil: '2026-12-20T00:00:00.000Z',
      soleAdmin: true,
      now,
    });
    assert.equal(soleAdmin.setupRequired, false);
    assert.equal(soleAdmin.warning, true);
  });

  it('does nothing for enrolled users or uncovered roles', () => {
    const enrolled = twoFactorDecision(['ADMIN'], 7, {
      role: 'ADMIN',
      enrolled: true,
      graceUntil: '2026-12-20T00:00:00.000Z',
      soleAdmin: true,
      now,
    });
    assert.equal(enrolled.setupRequired, false);
    assert.equal(enrolled.warning, false);
    const uncovered = twoFactorDecision(['ADMIN'], 7, {
      role: 'AUTHOR',
      enrolled: false,
      graceUntil: null,
      soleAdmin: false,
      now,
    });
    assert.equal(uncovered.required, false);
  });
});
