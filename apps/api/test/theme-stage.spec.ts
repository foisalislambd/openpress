import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { randomBytes } from 'crypto';
import { existsSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import AdmZip from 'adm-zip';
import { InstalledThemesService, THEMES_STORE_DIR } from '../src/extensions/themes.service';
import { UsersService, shapeRoleCounts } from '../src/users/users.service';

// No trusted keys: signed packages verify as invalid, unsigned as unsigned.
const fakeDb = { query: async () => [], one: async () => null } as never;
const actor = { userId: 'admin-1', siteId: 'site_main' };

function themeZip(id: string, extra: Record<string, string> = {}, manifestPatch: object = {}) {
  const zip = new AdmZip();
  zip.addFile(
    'theme.json',
    Buffer.from(
      JSON.stringify({
        id,
        name: 'Stage Test',
        version: '1.0.0',
        engine: 'runtime-v1',
        tokens: { background: '#ffffff', text: '#111111', accent: '#0055cc' },
        ...manifestPatch,
      }),
    ),
  );
  zip.addFile('style.css', Buffer.from('body { color: #111; }'));
  for (const [name, body] of Object.entries(extra)) zip.addFile(name, Buffer.from(body));
  return { buffer: zip.toBuffer() } as Express.Multer.File;
}

const uniqueId = () => `stage-test-${randomBytes(4).toString('hex')}`;

describe('theme stage/review (report03 H4)', () => {
  it('stages without installing and returns the review contract', async () => {
    const service = new InstalledThemesService(fakeDb);
    const id = uniqueId();
    const staged = await service.stage(themeZip(id), actor);
    try {
      assert.equal(staged.manifest.id, id);
      assert.equal(staged.engine, 'runtime-v1');
      assert.equal(staged.codeTheme, false);
      assert.deepEqual(staged.dependencies, {});
      assert.equal(staged.signatureStatus, 'unsigned');
      assert.match(staged.hash, /^[0-9a-f]{64}$/);
      assert.ok(staged.token.length > 0);
      assert.ok(Date.parse(staged.expiresAt) > Date.now());
      // Nothing installed yet.
      assert.equal(existsSync(join(THEMES_STORE_DIR, id)), false);
    } finally {
      service.discard(staged.token, actor);
    }
    // Discard is single-use too.
    assert.throws(() => service.discard(staged.token, actor), /expired/);
  });

  it('rejects a duplicate-entry zip at stage time', async () => {
    const service = new InstalledThemesService(fakeDb);
    const id = uniqueId();
    // AdmZip dedupes identical names on write, so use the case-variant the
    // validator also treats as a duplicate (reviewed != installed bypass).
    const file = themeZip(id, { 'THEME.JSON': '{"id":"evil"}' });
    await assert.rejects(service.stage(file, actor), /duplicate/i);
    assert.equal(existsSync(join(THEMES_STORE_DIR, id)), false);
  });

  it('commit installs the staged bytes once; token is single-use', async () => {
    const service = new InstalledThemesService(fakeDb);
    const id = uniqueId();
    const staged = await service.stage(themeZip(id), actor);
    try {
      const installed = await service.commit(staged.token, actor);
      assert.equal(installed.id, id);
      assert.equal(service.manifest(id).version, '1.0.0');
      await assert.rejects(service.commit(staged.token, actor), /expired/);
    } finally {
      rmSync(join(THEMES_STORE_DIR, id), { recursive: true, force: true });
    }
  });

  it('commit refuses when staged files changed after review (hash mismatch)', async () => {
    const service = new InstalledThemesService(fakeDb);
    const id = uniqueId();
    const staged = await service.stage(themeZip(id), actor);
    const stagedCss = join(tmpdir(), 'openpress-theme-stage', staged.token, 'theme', 'style.css');
    writeFileSync(stagedCss, 'body { background: red; }');
    await assert.rejects(service.commit(staged.token, actor), /changed after review/);
    assert.equal(existsSync(join(THEMES_STORE_DIR, id)), false);
  });

  it('expired tokens and other actors cannot commit', async () => {
    const service = new InstalledThemesService(fakeDb);
    const id = uniqueId();
    const staged = await service.stage(themeZip(id), actor);
    await assert.rejects(
      service.commit(staged.token, { userId: 'someone-else', siteId: 'site_main' }),
      /expired/,
    );
    // Age the staged entry past the TTL; commit must refuse and sweep it.
    const internals = service as unknown as {
      staged: Map<string, { createdAt: number }>;
    };
    internals.staged.get(staged.token)!.createdAt = Date.now() - 16 * 60 * 1000;
    await assert.rejects(service.commit(staged.token, actor), /expired/);
    assert.equal(
      existsSync(join(tmpdir(), 'openpress-theme-stage', staged.token)),
      false,
    );
  });

  it('react-v1 stages with a loud warning but commit refuses while code themes are off', async () => {
    const previous = process.env.OPENPRESS_CODE_THEMES;
    delete process.env.OPENPRESS_CODE_THEMES;
    try {
      const service = new InstalledThemesService(fakeDb);
      const id = uniqueId();
      const file = themeZip(
        id,
        { 'index.jsx': 'export default function Theme() { return null; }' },
        { engine: 'react-v1', entry: 'index.jsx', tokens: undefined, dependencies: { lodash: '4.17.21' } },
      );
      const staged = await service.stage(file, actor);
      assert.equal(staged.codeTheme, true);
      assert.equal(staged.engine, 'react-v1');
      assert.equal(staged.codeThemesEnabled, false);
      assert.deepEqual(staged.dependencies, { lodash: '4.17.21' });
      assert.ok(staged.warnings.some((warning) => /code themes are disabled/i.test(warning)));
      await assert.rejects(service.commit(staged.token, actor), /code themes are disabled/);
      assert.equal(existsSync(join(THEMES_STORE_DIR, id)), false);
    } finally {
      if (previous === undefined) delete process.env.OPENPRESS_CODE_THEMES;
      else process.env.OPENPRESS_CODE_THEMES = previous;
    }
  });
});

describe('users role counts', () => {
  it('shapeRoleCounts zero-fills standard roles and keeps custom roles', () => {
    const counts = shapeRoleCounts([
      { role: 'ADMIN', count: 2 },
      { role: 'AUTHOR', count: 5 },
      { role: 'shop-manager', count: 1 },
      { role: null, count: 9 },
    ]);
    assert.deepEqual(counts, {
      ADMIN: 2,
      EDITOR: 0,
      AUTHOR: 5,
      CONTRIBUTOR: 0,
      SUBSCRIBER: 0,
      'shop-manager': 1,
    });
  });

  it('paginated findAll returns counts; bare shape stays a plain array', async () => {
    const userRow = {
      id: 'u1',
      email: 'a@example.com',
      name: 'A',
      role: 'ADMIN',
      avatarUrl: null,
      bio: null,
      createdAt: new Date(),
      contentCount: 0,
    };
    const queries: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('GROUP BY 1')) {
          return [
            { role: 'ADMIN', count: 1 },
            { role: 'AUTHOR', count: 3 },
          ];
        }
        return [userRow];
      },
      one: async () => ({ count: 4 }),
    };
    const caps = { known: () => false };
    const service = new UsersService(db as never, caps as never, {} as never, {} as never);

    const page = (await service.findAll({ page: 1, perPage: 50, role: 'ADMIN' })) as {
      items: unknown[];
      total: number;
      counts: Record<string, number>;
    };
    assert.equal(page.total, 4);
    assert.equal(page.items.length, 1);
    assert.equal(page.counts.ADMIN, 1);
    assert.equal(page.counts.AUTHOR, 3);
    assert.equal(page.counts.EDITOR, 0);
    // The counts query must not carry the role filter, or other roles vanish.
    const countsQuery = queries.find((entry) => entry.sql.includes('GROUP BY 1'));
    assert.ok(countsQuery);
    assert.ok(!countsQuery.params.includes('ADMIN'), JSON.stringify(countsQuery.params));

    const bare = await service.findAll({});
    assert.ok(Array.isArray(bare));
  });
});
