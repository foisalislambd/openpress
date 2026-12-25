import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { normalizeSortDirection, pickOrderby, resolveListSort } from '../src/core/list-sort';
import {
  bumpPublicCacheVersion,
  etagForBody,
  ifNoneMatchMatches,
  PRIVATE_CACHE_CONTROL,
  PUBLIC_CACHE_CONTROL,
  publicCacheControlFor,
  publicCacheVersion,
  requestIsCredentialed,
  resetPublicCacheVersions,
  sendPublicJson,
} from '../src/core/public-cache';
import { buildContentQuery, ContentQueryError, parseDateArchive } from '../src/content/content-query';
import {
  derivativeFilename,
  derivativeFormatsFor,
  presentDerivatives,
  sizeVariantFilename,
} from '../src/media/image-sizes';
import { buildMediaQuery } from '../src/media/media-query';
import { MediaService } from '../src/media/media.service';
import { resolveCommentSort } from '../src/comments/comments.service';
import { resolveUserSort } from '../src/users/users.service';
import {
  mergeUserPrefs,
  sanitizePrefsPatch,
  sanitizeStoredPrefs,
  USER_PREFS_MAX_BYTES,
  UserPrefsError,
} from '../src/users/user-prefs';

describe('list sort whitelist', () => {
  const columns = { title: 'c.title', date: 'c."publishedAt"' };
  const defaults = { key: 'date', direction: 'DESC' as const };

  it('maps known keys and directions, case-insensitively', () => {
    const sort = resolveListSort({ orderby: ' Title ', order: 'asc' }, columns, defaults);
    assert.equal(sort.sql, 'c.title ASC');
    assert.equal(sort.explicit, true);
    assert.equal(normalizeSortDirection('DESC'), 'DESC');
    assert.equal(normalizeSortDirection('sideways'), undefined);
    assert.equal(pickOrderby(undefined, '', 'title'), 'title');
  });

  it('falls back to the default for unknown keys/directions, never interpolating input', () => {
    const evil = 'title; DROP TABLE contents--';
    const sort = resolveListSort({ orderby: evil, order: 'asc;--' }, columns, defaults);
    assert.equal(sort.sql, 'c."publishedAt" DESC');
    assert.equal(sort.explicit, false);
    assert.ok(!sort.sql.includes('DROP'));
    // Prototype keys are not whitelist entries.
    assert.equal(resolveListSort({ orderby: 'constructor' }, columns, defaults).explicit, false);
  });

  it('content list: title/date/updated/author/status, admin + public', () => {
    for (const [orderby, fragment] of [
      ['title', 'ORDER BY c.title ASC'],
      ['date', 'ORDER BY c."publishedAt" ASC'],
      ['updated', 'ORDER BY c."updatedAt" ASC'],
      ['modified', 'ORDER BY c."updatedAt" ASC'],
      ['author', 'ORDER BY lower(u.name) ASC'],
      ['status', 'ORDER BY c.status::text ASC'],
    ] as const) {
      const admin = buildContentQuery({ orderby, order: 'asc' });
      assert.ok(admin.order.startsWith(fragment), `${orderby}: ${admin.order}`);
      const pub = buildContentQuery({ orderby, order: 'ASC', publicOnly: true });
      assert.ok(pub.order.startsWith(fragment), `public ${orderby}: ${pub.order}`);
    }
    // orderBy alias + invalid values keep the current defaults.
    assert.ok(buildContentQuery({ orderBy: 'title' }).order.startsWith('ORDER BY c.title DESC'));
    assert.equal(
      buildContentQuery({ orderby: 'bogus', order: 'bogus' }).order,
      'ORDER BY c."publishedAt" DESC NULLS FIRST, c."createdAt" DESC',
    );
    assert.equal(
      buildContentQuery({ orderby: 'bogus', publicOnly: true }).order,
      'ORDER BY c.sticky DESC, c."publishedAt" DESC NULLS LAST, c."createdAt" DESC',
    );
    // Direction alone applies to the default date sort.
    assert.ok(buildContentQuery({ order: 'asc' }).order.includes('c."publishedAt" ASC'));
    // Explicit sort overrides sticky-first on public lists.
    assert.ok(!buildContentQuery({ orderby: 'title', publicOnly: true }).order.includes('sticky'));
  });

  it('media list: title/date/size with date-desc default', () => {
    const base = { siteId: 'site_main' };
    assert.equal(buildMediaQuery(base).order, 'ORDER BY m."createdAt" DESC, m.id ASC');
    assert.equal(
      buildMediaQuery({ ...base, orderby: 'title', order: 'asc' }).order,
      'ORDER BY lower(m.filename) ASC, m.id ASC',
    );
    assert.equal(
      buildMediaQuery({ ...base, orderby: 'size', order: 'desc' }).order,
      'ORDER BY m.size DESC, m.id ASC',
    );
    assert.equal(buildMediaQuery({ ...base, orderby: 'm.size;drop' }).order, buildMediaQuery(base).order);
  });

  it('users list: name/email/created/role with created-asc default', () => {
    assert.equal(resolveUserSort({}, 'u.role').sql, 'u."createdAt" ASC');
    assert.equal(resolveUserSort({ orderby: 'name', order: 'desc' }, 'u.role').sql, 'lower(u.name) DESC');
    assert.equal(resolveUserSort({ orderby: 'email' }, 'u.role').sql, 'lower(u.email) ASC');
    assert.equal(
      resolveUserSort({ orderby: 'role', order: 'asc' }, '(SELECT 1)').sql,
      "lower(coalesce((SELECT 1), '')) ASC",
    );
    assert.equal(resolveUserSort({ orderby: 'passwordHash' }, 'u.role').explicit, false);
  });

  it('comments list: date/status/author with date-desc default', () => {
    assert.equal(resolveCommentSort({}).sql, 'c."createdAt" DESC');
    assert.equal(resolveCommentSort({ orderby: 'status', order: 'asc' }).sql, 'c.status::text ASC');
    assert.ok(resolveCommentSort({ orderby: 'author' }).sql.startsWith('lower(coalesce(u."displayName"'));
    assert.equal(resolveCommentSort({ orderby: 'guestEmail' }).explicit, false);
  });
});

describe('date archive filter', () => {
  it('parses year, year+month, and year+month+day into half-open UTC ranges', () => {
    assert.deepEqual(parseDateArchive({ year: '2026' }), {
      after: '2026-01-01T00:00:00.000Z',
      before: '2027-01-01T00:00:00.000Z',
    });
    assert.deepEqual(parseDateArchive({ year: 2026, month: 12 }), {
      after: '2026-12-01T00:00:00.000Z',
      before: '2027-01-01T00:00:00.000Z',
    });
    assert.deepEqual(parseDateArchive({ year: '2026', month: '2', day: '28' }), {
      after: '2026-02-28T00:00:00.000Z',
      before: '2026-03-01T00:00:00.000Z',
    });
    assert.deepEqual(parseDateArchive({ m: '20261225' }), {
      after: '2026-12-25T00:00:00.000Z',
      before: '2026-12-26T00:00:00.000Z',
    });
    assert.equal(parseDateArchive({}), null);
  });

  it('rejects out-of-range and impossible dates', () => {
    for (const input of [
      { year: '1800' },
      { year: '2200' },
      { year: '2026', month: '13' },
      { year: '2026', month: '0' },
      { year: '2026', month: '2', day: '30' },
      { year: '2025', month: '2', day: '29' },
      { month: '5' },
      { year: '2026', day: '5' },
      { m: '202613' },
      { year: 'abcd' },
    ]) {
      assert.throws(() => parseDateArchive(input), ContentQueryError, JSON.stringify(input));
    }
    // Leap day is real in a leap year.
    assert.ok(parseDateArchive({ year: '2024', month: '2', day: '29' }));
  });

  it('filters public lists on publishedAt and combines with after/before', () => {
    const built = buildContentQuery({
      publicOnly: true,
      year: '2026',
      archiveMonth: '12',
      after: '2026-12-10T00:00:00Z',
    });
    assert.ok(built.where.includes('c."publishedAt" >= $'));
    assert.ok(built.params.includes('2026-12-01T00:00:00.000Z'));
    assert.ok(built.params.includes('2027-01-01T00:00:00.000Z'));
    assert.ok(built.params.includes('2026-12-10T00:00:00.000Z'));
  });
});

describe('user prefs', () => {
  it('keeps whitelisted keys, drops unknown ones', () => {
    assert.deepEqual(
      sanitizePrefsPatch({ colorScheme: 'dark', isAdmin: true, screenOptions: { perPage: 50 } }),
      { colorScheme: 'dark', screenOptions: { perPage: 50 } },
    );
    assert.throws(() => sanitizePrefsPatch('dark'), UserPrefsError);
    assert.throws(() => sanitizePrefsPatch([1, 2]), UserPrefsError);
    assert.deepEqual(sanitizeStoredPrefs('garbage'), {});
    assert.deepEqual(sanitizeStoredPrefs(null), {});
  });

  it('merges objects recursively, replaces arrays/scalars, null deletes', () => {
    const merged = mergeUserPrefs(
      { screenOptions: { columns: ['title'], perPage: 20 }, colorScheme: 'light', sidebar: { collapsed: false } },
      { screenOptions: { perPage: 50 }, colorScheme: null, adminTheme: 'midnight' },
    );
    assert.deepEqual(merged, {
      screenOptions: { columns: ['title'], perPage: 50 },
      sidebar: { collapsed: false },
      adminTheme: 'midnight',
    });
    assert.deepEqual(
      mergeUserPrefs({ dashboard: { widgets: ['a'] } }, { dashboard: { widgets: ['b', 'c'] } }),
      { dashboard: { widgets: ['b', 'c'] } },
    );
  });

  it('caps size at 16 KB for patch and merged result', () => {
    const big = { screenOptions: { blob: 'x'.repeat(USER_PREFS_MAX_BYTES) } };
    assert.throws(() => sanitizePrefsPatch(big), UserPrefsError);
    const half = 'x'.repeat(USER_PREFS_MAX_BYTES / 2);
    assert.throws(
      () => mergeUserPrefs({ screenOptions: { a: half } }, { dashboard: { b: half } }),
      UserPrefsError,
    );
  });

  it('rejects prototype-polluting and non-JSON values', () => {
    const polluted = JSON.parse('{"screenOptions":{"__proto__":{"polluted":true}}}');
    assert.throws(() => sanitizePrefsPatch(polluted), UserPrefsError);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.throws(() => sanitizePrefsPatch({ editor: { fn: () => 1 } }), UserPrefsError);
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    assert.throws(() => sanitizePrefsPatch({ editor: deep }), UserPrefsError);
  });
});

describe('public cache headers and ETag', () => {
  before(() => resetPublicCacheVersions());
  after(() => resetPublicCacheVersions());

  it('anonymous is shared-cacheable, credentialed is private/no-store', () => {
    assert.equal(publicCacheControlFor({}), PUBLIC_CACHE_CONTROL);
    assert.ok(PUBLIC_CACHE_CONTROL.includes('s-maxage='));
    assert.ok(PUBLIC_CACHE_CONTROL.includes('stale-while-revalidate='));
    for (const headers of [
      { authorization: 'Bearer x' },
      { 'x-openpress-unlock': 'token' },
      { cookie: 'op_unlock_hello=abc' },
      { cookie: 'other=1; op_session=1' },
    ]) {
      assert.equal(requestIsCredentialed(headers), true, JSON.stringify(headers));
      assert.equal(publicCacheControlFor(headers), PRIVATE_CACHE_CONTROL);
    }
    assert.equal(requestIsCredentialed({ cookie: 'analytics=1' }), false);
  });

  it('ETag changes with body and with the publish version bump', () => {
    const body = { items: [{ id: '1' }] };
    const before = etagForBody(body, publicCacheVersion('site_main'), '/api/content/public');
    bumpPublicCacheVersion('site_main');
    const afterBump = etagForBody(body, publicCacheVersion('site_main'), '/api/content/public');
    assert.notEqual(before, afterBump);
    assert.notEqual(etagForBody({ items: [] }, 1, '/x'), etagForBody(body, 1, '/x'));
    // Other sites have their own counter.
    assert.equal(publicCacheVersion('site_other'), 0);
  });

  it('If-None-Match: exact, weak, list, and star match', () => {
    const etag = etagForBody({ a: 1 }, 3, '/x');
    assert.equal(ifNoneMatchMatches(etag, etag), true);
    assert.equal(ifNoneMatchMatches(`W/${etag}`, etag), true);
    assert.equal(ifNoneMatchMatches(`"other", ${etag}`, etag), true);
    assert.equal(ifNoneMatchMatches('*', etag), true);
    assert.equal(ifNoneMatchMatches('"nope"', etag), false);
    assert.equal(ifNoneMatchMatches(undefined, etag), false);
  });

  it('sendPublicJson answers 304 for a current validator, 200 + headers otherwise', () => {
    const run = (headers: Record<string, string>) => {
      const sent: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
      const req = { method: 'GET', headers, originalUrl: '/api/content/public', url: '/api/content/public' };
      const res = {
        setHeader(name: string, value: string) { sent.headers[name] = value; },
        status(code: number) { sent.status = code; return this; },
        json(body: unknown) { sent.body = body; return this; },
        end() { return this; },
      };
      sendPublicJson(req as never, res as never, { items: [] });
      return sent;
    };
    const first = run({});
    assert.equal(first.status, 200);
    assert.equal(first.headers['Cache-Control'], PUBLIC_CACHE_CONTROL);
    assert.ok(first.headers.ETag);
    const revalidated = run({ 'if-none-match': first.headers.ETag });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.body, undefined);
    const credentialed = run({ authorization: 'Bearer x', 'if-none-match': first.headers.ETag });
    assert.equal(credentialed.status, 200);
    assert.equal(credentialed.headers['Cache-Control'], PRIVATE_CACHE_CONTROL);
    assert.equal(credentialed.headers.ETag, undefined);
  });
});

describe('media derivatives', () => {
  it('selects formats by sniffed mime, never for SVG/non-raster', () => {
    assert.deepEqual(derivativeFormatsFor('image/jpeg'), ['webp', 'avif']);
    assert.deepEqual(derivativeFormatsFor('image/png'), ['webp', 'avif']);
    assert.deepEqual(derivativeFormatsFor('image/gif'), ['webp', 'avif']);
    assert.deepEqual(derivativeFormatsFor('image/webp'), ['avif']);
    assert.deepEqual(derivativeFormatsFor('image/avif'), ['webp']);
    assert.deepEqual(derivativeFormatsFor('image/svg+xml'), []);
    assert.deepEqual(derivativeFormatsFor('application/pdf'), []);
    assert.equal(derivativeFilename('hero', 'large', 'webp'), 'hero-large.webp');
    assert.equal(derivativeFilename('hero', 'full', 'avif'), 'hero-full.avif');
    assert.equal(sizeVariantFilename('anim', 'medium', '.gif'), 'anim-medium.png');
    assert.equal(sizeVariantFilename('hero', 'medium', '.jpg'), 'hero-medium.jpg');
  });

  it('presentDerivatives flattens sizes with format urls, width-sorted', () => {
    const list = presentDerivatives({
      full: { url: '/uploads/hero.jpg', width: 1600, height: 900, filename: '', formats: { webp: { url: '/uploads/hero-full.webp', filename: 'hero-full.webp' } } },
      thumbnail: { url: '/uploads/hero-thumbnail.jpg', width: 150, height: 84, filename: 'hero-thumbnail.jpg', formats: { webp: { url: '/uploads/hero-thumbnail.webp', filename: 'hero-thumbnail.webp' }, avif: { url: '/uploads/hero-thumbnail.avif', filename: 'hero-thumbnail.avif' } } },
    });
    assert.deepEqual(list.map((entry) => entry.size), ['thumbnail', 'full']);
    assert.equal(list[0].avif, '/uploads/hero-thumbnail.avif');
    assert.equal(list[1].avif, null);
    assert.deepEqual(presentDerivatives(null), []);
  });

  it('writeFormats really encodes WebP + AVIF and isolates failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openpress-media-'));
    const previous = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = dir;
    try {
      const source = join(dir, 'hero.png');
      const png = await sharp({
        create: { width: 64, height: 32, channels: 3, background: { r: 200, g: 40, b: 40 } },
      }).png().toBuffer();
      await writeFile(source, png);
      const service = new MediaService({} as never);
      const writeFormats = (service as unknown as {
        writeFormats: (path: string, stem: string, name: string, width: number, mime: string) => Promise<Record<string, { url: string; filename: string }>>;
      }).writeFormats.bind(service);

      const formats = await writeFormats(source, 'hero', 'full', 64, 'image/png');
      assert.equal(formats.webp.filename, 'hero-full.webp');
      assert.equal(formats.avif.filename, 'hero-full.avif');
      const webp = await readFile(join(dir, 'hero-full.webp'));
      assert.equal(webp.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(webp.subarray(8, 12).toString('ascii'), 'WEBP');
      const avif = await readFile(join(dir, 'hero-full.avif'));
      assert.equal(avif.subarray(4, 8).toString('ascii'), 'ftyp');
      assert.ok(avif.subarray(8, 12).toString('ascii').startsWith('avif'));

      // A broken source skips every format instead of throwing, so the
      // resized variants survive an encoder failure.
      const failed = await writeFormats(join(dir, 'missing.png'), 'gone', 'full', 64, 'image/png');
      assert.deepEqual(failed, {});
      // SVG gets no derivatives at all.
      assert.deepEqual(await writeFormats(source, 'icon', 'full', 64, 'image/svg+xml'), {});
    } finally {
      if (previous === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
