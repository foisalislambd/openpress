import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  filterRegistry,
  parseRegistryFeed,
  registryUpdateAvailable,
  sha256Hex,
} from '../src/extensions/registry-feed';
import { DirectoryService } from '../src/extensions/directory.service';
import { NetworkService } from '../src/sites/network.service';
import { hashResetToken } from '../src/auth/password';

const feedDoc = () => ({
  format: 'openpress-registry',
  version: 1,
  name: 'Test registry',
  packages: [
    {
      kind: 'plugin',
      id: 'seo',
      name: 'SEO Tools',
      version: '1.2.0',
      description: 'Meta tags',
      author: 'Ada',
      tags: ['seo'],
      downloadUrl: 'https://example.com/seo-1.2.0.zip',
      sha256: 'a'.repeat(64),
      signature: 'signed',
      permissions: ['content:read'],
      screenshots: ['https://example.com/shot.png', 'http://insecure.example.com/x.png'],
    },
    {
      kind: 'plugin',
      id: 'seo',
      name: 'SEO Tools old',
      version: '1.0.0',
      downloadUrl: 'https://example.com/seo-1.0.0.zip',
    },
    {
      kind: 'theme',
      id: 'harbor',
      name: 'Harbor',
      version: '2.0.0',
      downloadUrl: 'https://example.com/harbor.zip',
    },
    { kind: 'plugin', id: 'Bad Id!', version: '1.0.0', downloadUrl: 'https://example.com/x.zip' },
    { kind: 'plugin', id: 'http-only', version: '1.0.0', downloadUrl: 'http://example.com/x.zip' },
    { kind: 'widget', id: 'nope', version: '1.0.0', downloadUrl: 'https://example.com/x.zip' },
  ],
});

describe('registry feed (parity P9)', () => {
  it('parses, validates, dedupes to newest, drops insecure entries', () => {
    const feed = parseRegistryFeed(feedDoc());
    assert.equal(feed.name, 'Test registry');
    assert.deepEqual(
      feed.packages.map((pkg) => `${pkg.kind}:${pkg.id}@${pkg.version}`),
      ['plugin:seo@1.2.0', 'theme:harbor@2.0.0'],
    );
    assert.deepEqual(feed.packages[0].screenshots, ['https://example.com/shot.png']);
    assert.equal(feed.packages[0].signature, 'signed');
  });

  it('rejects foreign formats and versions', () => {
    assert.throws(() => parseRegistryFeed({ format: 'wp', version: 1, packages: [] }), /format/);
    assert.throws(
      () => parseRegistryFeed({ format: 'openpress-registry', version: 2, packages: [] }),
      /version/,
    );
  });

  it('filters by kind, search and tag; update detection compares versions', () => {
    const feed = parseRegistryFeed(feedDoc());
    assert.equal(filterRegistry(feed, { kind: 'theme' }).length, 1);
    assert.equal(filterRegistry(feed, { q: 'meta' }).length, 1);
    assert.equal(filterRegistry(feed, { tag: 'seo' }).length, 1);
    assert.equal(registryUpdateAvailable('1.1.0', feed.packages[0]), true);
    assert.equal(registryUpdateAvailable('1.2.0', feed.packages[0]), false);
    assert.equal(registryUpdateAvailable(null, feed.packages[0]), false);
  });
});

describe('directory service (parity P9)', () => {
  function fakeDirectory(zipBytes: Buffer, feedSha: string | null) {
    const settings = new Map<string, unknown>();
    const feed = parseRegistryFeed(feedDoc());
    feed.packages[0].sha256 = feedSha;
    settings.set('registryUrl', 'https://example.com/registry.json');
    settings.set('registryCache', {
      url: 'https://example.com/registry.json',
      fetchedAt: new Date().toISOString(),
      feed,
    });
    const staged: unknown[] = [];
    const db = {
      one: async (_sql: string, params: unknown[]) => {
        const value = settings.get(String(params[0]));
        return value === undefined ? null : { value };
      },
      query: async (_sql: string, params: unknown[]) => {
        settings.set(String(params[0]), JSON.parse(String(params[1])));
        return [];
      },
    };
    const plugins = {
      list: async () => [{ id: 'seo', version: '1.1.0' }],
      stage: async (file: { buffer: Buffer }) => {
        staged.push(file.buffer);
        return {
          token: 'tok',
          manifest: { id: 'seo', name: 'SEO Tools', version: '1.2.0' },
          hash: 'h'.repeat(64),
          signatureStatus: 'unsigned',
          permissions: ['content:read'],
        };
      },
    };
    const themes = { list: () => [], stage: async () => ({}) };
    const audit = { record: async () => undefined };
    const service = new DirectoryService(
      db as never,
      plugins as never,
      themes as never,
      audit as never,
    );
    // Stub the network download; SSRF behaviour lives in requestPublic.
    (service as unknown as { download: () => Promise<Buffer> }).download = async () => zipBytes;
    return { service, staged };
  }

  it('browse marks installed + update available', async () => {
    const { service } = fakeDirectory(Buffer.from('zip'), null);
    const result = await service.browse({ kind: 'plugin' });
    assert.equal(result.packages[0].installed, true);
    assert.equal(result.packages[0].updateAvailable, true);
    assert.equal(result.configured, true);
  });

  it('stage verifies the feed hash before staging', async () => {
    const bytes = Buffer.from('real zip bytes');
    const good = fakeDirectory(bytes, sha256Hex(bytes));
    const staged = await good.service.stageFromRegistry(
      { kind: 'plugin', id: 'seo' },
      { userId: 'u1', siteId: 'site_main' },
    );
    assert.equal(staged.staged.token, 'tok');
    assert.ok(staged.warnings.some((warning) => warning.includes('unsigned')));

    const bad = fakeDirectory(bytes, 'b'.repeat(64));
    await assert.rejects(
      bad.service.stageFromRegistry({ kind: 'plugin', id: 'seo' }, { userId: 'u1', siteId: 'site_main' }),
      /hash does not match/,
    );
    assert.equal(bad.staged.length, 0);
  });

  it('stage without a feed hash warns instead of silently trusting', async () => {
    const { service } = fakeDirectory(Buffer.from('zip'), null);
    const staged = await service.stageFromRegistry(
      { kind: 'plugin', id: 'seo' },
      { userId: 'u1', siteId: 'site_main' },
    );
    assert.ok(staged.warnings.some((warning) => warning.includes('no sha256')));
  });
});

describe('network signup + settings (parity P9)', () => {
  function fakeNetwork(overrides: Record<string, unknown> = {}) {
    const settings = new Map<string, unknown>(Object.entries(overrides));
    const inserted: { sql: string; params: unknown[] }[] = [];
    const mail: { to: string; subject: string; body: string }[] = [];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        inserted.push({ sql, params });
        if (sql.includes('FROM settings')) {
          return [...settings.entries()].map(([key, value]) => ({ key, value }));
        }
        return [];
      },
      one: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM users')) return overrides.existingUser ? { id: 'u0' } : null;
        if (sql.includes('FROM sites')) return overrides.existingSite ? { id: 's0' } : null;
        if (sql.includes('count(*)')) return { count: 0 };
        if (sql.includes('site_signups')) return overrides.signupRow ?? null;
        void params;
        return null;
      },
      tx: async (fn: (sql: unknown) => Promise<unknown>) => fn(db),
    };
    const service = new NetworkService(
      db as never,
      { assertAssignable: async () => undefined } as never,
      { record: async () => undefined } as never,
      {
        send: async (to: string, subject: string, body: string) => {
          mail.push({ to, subject, body });
          return { id: 'm', status: 'SENT' };
        },
      } as never,
    );
    return { service, inserted, mail, settings };
  }

  it('settings defaults derive signup mode from allowNewSites', async () => {
    const { service } = fakeNetwork({});
    const settings = await service.settings();
    assert.equal(settings.signupMode, 'site');
    assert.equal(settings.defaultTheme, 'default');
    assert.ok(settings.reservedSlugs.includes('admin'));
  });

  it('signup is enumeration-safe for taken email/slug and reserved slugs', async () => {
    const taken = fakeNetwork({ existingUser: true });
    const result = await taken.service.signup({
      email: 'ada@example.com',
      password: 'long-enough-password',
      siteName: 'Ada',
      siteSlug: 'ada-site',
    });
    assert.match(result.message, /confirmation link/);
    assert.equal(taken.mail.length, 0);

    const open = fakeNetwork({});
    const reserved = await open.service.signup({
      email: 'ada@example.com',
      password: 'long-enough-password',
      siteName: 'Ada',
      siteSlug: 'admin',
    });
    assert.match(reserved.message, /confirmation link/);
    assert.equal(open.mail.length, 0);
  });

  it('signup stores a hashed token and mails the confirm link', async () => {
    const { service, inserted, mail } = fakeNetwork({});
    await service.signup({
      email: 'ada@example.com',
      name: 'Ada',
      password: 'long-enough-password',
      siteName: 'Ada Site',
      siteSlug: 'ada-site',
    });
    const insert = inserted.find((row) => row.sql.includes('INSERT INTO site_signups'));
    assert.ok(insert);
    assert.match(String(insert.params[6]), /^[0-9a-f]{64}$/);
    assert.equal(mail.length, 1);
    assert.match(mail[0].body, /\/signup\/confirm\?token=[0-9a-f]{64}/);
    // The stored hash is of the mailed token, never the token itself.
    const token = mail[0].body.match(/token=([0-9a-f]{64})/)?.[1] ?? '';
    assert.equal(insert.params[6], hashResetToken(token));
  });

  it('closed signup is explicit', async () => {
    const { service } = fakeNetwork({ signupMode: 'none', allowNewSites: false });
    await assert.rejects(
      service.signup({
        email: 'ada@example.com',
        password: 'long-enough-password',
        siteName: 'Ada',
        siteSlug: 'ada-site',
      }),
      /not open/,
    );
  });

  it('confirm creates user + site + admin membership and sends welcome mail', async () => {
    const token = 'c'.repeat(64);
    const { service, inserted, mail } = fakeNetwork({
      signupRow: {
        id: 'su1',
        email: 'ada@example.com',
        name: 'Ada',
        siteName: 'Ada Site',
        siteSlug: 'ada-site',
        passwordHash: '$2b$hash',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        completedAt: null,
      },
    });
    const result = await service.confirmSignup(token);
    assert.equal(result.slug, 'ada-site');
    const sql = inserted.map((row) => row.sql).join('\n');
    assert.match(sql, /INSERT INTO users/);
    assert.match(sql, /INSERT INTO sites/);
    assert.match(sql, /INSERT INTO site_users/);
    assert.equal(mail.length, 1);
    assert.match(mail[0].subject, /Welcome/);
  });

  it('clone copies options/menus/widgets and remaps content links', async () => {
    const settings = new Map<string, unknown>();
    const executed: string[] = [];
    const db = {
      query: async (sql: string) => {
        executed.push(sql);
        if (sql.includes('FROM settings')) {
          return [...settings.entries()].map(([key, value]) => ({ key, value }));
        }
        if (sql.includes('FROM site_options')) return [{ key: 'siteTitle', value: 'Source' }];
        if (sql.includes('FROM categories')) return [{ id: 'c1', name: 'News', slug: 'news', parentId: null }];
        if (sql.includes('FROM tags')) return [{ id: 't1', name: 'Hot', slug: 'hot' }];
        if (sql.includes('FROM nav_menus')) return [{ id: 'm1', name: 'Main', slug: 'main' }];
        if (sql.includes('nav_menu_items')) return [{ id: 'i1', menuId: 'm1', title: 'Home', parentId: null }];
        if (sql.includes('FROM widget_instances')) return [{ id: 'w1', area: 'sidebar', type: 'search', title: 'Search' }];
        if (sql.includes('FROM contents')) {
          return [{ id: 'p1', title: 'Hello', slug: 'hello', status: 'PUBLISHED', authorId: 'u1', parentId: null }];
        }
        if (sql.includes('_ContentCategories')) return [{ A: 'p1', B: 'c1' }];
        if (sql.includes('_ContentTags')) return [{ A: 'p1', B: 't1' }];
        return [];
      },
      one: async () => ({ id: 'site_src' }),
      tx: async (fn: (sql: unknown) => Promise<unknown>) => fn(db),
    };
    const service = new NetworkService(
      db as never,
      { assertAssignable: async () => undefined } as never,
      { record: async () => undefined } as never,
    );
    const result = await service.cloneSite(
      'site_src',
      { name: 'Copy', slug: 'copy-site', includeContent: true },
      'admin1',
    );
    assert.equal(result.counts.contents, 1);
    assert.equal(result.counts.categories, 1);
    assert.equal(result.counts.menus, 1);
    assert.ok(executed.some((sql) => sql.includes('INSERT INTO site_plugins')));
    assert.ok(executed.some((sql) => sql.includes('INSERT INTO "_ContentCategories"')));
  });
});
