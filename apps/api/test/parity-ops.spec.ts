import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBackup,
  isSafeIdentityUrl,
  parseBackup,
  sortByParentDepth,
  summarizeBackup,
} from '../src/ops/backup-format';
import { BackupService } from '../src/ops/backup.service';
import { maintenanceGate } from '../src/ops/maintenance.middleware';
import { OpsService } from '../src/ops/ops.service';

const sampleTables = () => ({
  users: [{ id: 'u1', email: 'a@example.com', passwordHash: '$2b$hash' }],
  settings: [
    { key: 'siteTitle', value: 'Harbor' },
    { key: 'smtpPassword', value: 'never-export' },
    { key: 'enabledPlugins', value: ['seo'] },
  ],
  contents: [{ id: 'c1', title: 'Hello', authorId: 'u1' }],
  media: [{ id: 'm1', filename: 'a.png', url: '/uploads/a.png', size: 123 }],
  user_sessions: [{ id: 's1' }],
});

describe('backup format (parity P3)', () => {
  it('round-trips, flags sensitivity, redacts secret settings, excludes credential tables', () => {
    const doc = buildBackup({ openpressVersion: '1.1.0', tables: sampleTables() });
    assert.equal(doc.sensitive, true);
    assert.deepEqual(doc.redactedSettings, ['smtpPassword']);
    assert.equal(doc.tables.settings.length, 2);
    assert.equal(doc.tables.user_sessions, undefined);
    assert.ok(doc.excluded.includes('user_sessions'));
    assert.equal(doc.mediaManifest[0].sizeBytes, 123);
    const parsed = parseBackup(JSON.parse(JSON.stringify(doc)));
    const summary = summarizeBackup(parsed);
    assert.equal(summary.checksumOk, true);
    assert.equal(summary.totalRows, 1 + 2 + 1 + 1);
  });

  it('rejects tampered, foreign and unknown-table documents', () => {
    const doc = buildBackup({ openpressVersion: '1.1.0', tables: sampleTables() });
    const tampered = JSON.parse(JSON.stringify(doc));
    tampered.tables.users[0].email = 'evil@example.com';
    assert.throws(() => parseBackup(tampered), /checksum/);
    assert.throws(() => parseBackup({ format: 'wxr' }), /Not an OpenPress backup/);
    const foreign = JSON.parse(JSON.stringify(doc));
    foreign.tables.api_keys = [];
    assert.throws(() => parseBackup(foreign), /unknown table/);
  });

  it('depth-sorts self-referencing rows parents-first', () => {
    const rows = [
      { id: 'child', parentId: 'parent' },
      { id: 'grandchild', parentId: 'child' },
      { id: 'parent', parentId: null },
    ];
    assert.deepEqual(sortByParentDepth(rows).map((row) => row.id), ['parent', 'child', 'grandchild']);
  });

  it('validates identity image URLs', () => {
    assert.equal(isSafeIdentityUrl(''), true);
    assert.equal(isSafeIdentityUrl('/uploads/logo.png'), true);
    assert.equal(isSafeIdentityUrl('https://cdn.example.com/logo.png'), true);
    assert.equal(isSafeIdentityUrl('javascript:alert(1)'), false);
    assert.equal(isSafeIdentityUrl('//evil.example.com/x.png'), false);
    assert.equal(isSafeIdentityUrl('data:image/svg+xml,<svg>'), false);
  });
});

describe('backup service restore (parity P3)', () => {
  function fakeService() {
    const executed: string[] = [];
    const db = {
      query: async (sql: string) => {
        executed.push(sql);
        if (sql.includes('information_schema')) {
          return [{ table_name: 'users' }, { table_name: 'contents' }, { table_name: 'settings' }];
        }
        if (sql.startsWith('SELECT * FROM "users"')) return sampleTables().users;
        if (sql.startsWith('SELECT * FROM "contents"')) return sampleTables().contents;
        if (sql.startsWith('SELECT * FROM "settings"')) return sampleTables().settings;
        if (sql.includes('FROM backups ORDER BY')) return [];
        return [];
      },
      one: async (sql: string) => {
        if (sql.includes('FROM backups WHERE id')) {
          return { id: 'b1', kind: 'pre-restore', createdAt: new Date().toISOString(), sizeBytes: '10', checksum: 'x', summary: {} };
        }
        return null;
      },
      tx: async (fn: (sql: unknown) => Promise<void>) => fn(db),
    };
    const audit = { record: async () => undefined };
    return { service: new BackupService(db as never, audit as never), executed };
  }

  it('exports only existing allowlisted tables', async () => {
    const { service } = fakeService();
    const doc = await service.exportDocument();
    assert.deepEqual(Object.keys(doc.tables).sort(), ['contents', 'settings', 'users']);
    assert.deepEqual(doc.redactedSettings, ['smtpPassword']);
  });

  it('dry-run touches nothing; real restore needs confirmation and deletes child-first', async () => {
    const { service, executed } = fakeService();
    const doc = buildBackup({ openpressVersion: '1.1.0', tables: sampleTables() });
    const dry = await service.restore(doc, { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(executed.filter((sql) => sql.startsWith('DELETE')).length, 0);
    await assert.rejects(() => service.restore(doc, { dryRun: false }), /RESTORE/);
    // createStored inside restore writes a snapshot file + row; stub it out.
    (service as unknown as { createStored: unknown }).createStored = async () => ({ id: 'snap1' });
    const done = await service.restore(doc, { dryRun: false, confirm: 'RESTORE', actorId: 'u1' });
    assert.equal(done.dryRun, false);
    const deletes = executed.filter((sql) => sql.startsWith('DELETE FROM'));
    assert.ok(deletes.indexOf('DELETE FROM "contents"') < deletes.indexOf('DELETE FROM "users"'));
    const inserts = executed.filter((sql) => sql.startsWith('INSERT INTO'));
    assert.ok(inserts[0].includes('"users"'));
  });
});

describe('maintenance gate (parity P3)', () => {
  const state = { enabled: true, message: 'Soon', retryAfterSeconds: 600 };
  it('blocks public API, exempts auth/health/settings, admins bypass', () => {
    assert.equal(maintenanceGate(state, '/api/content', false), true);
    assert.equal(maintenanceGate(state, '/api/content', true), false);
    assert.equal(maintenanceGate(state, '/api/auth/login', false), false);
    assert.equal(maintenanceGate(state, '/api/health', false), false);
    assert.equal(maintenanceGate(state, '/api/settings', false), false);
    assert.equal(maintenanceGate({ ...state, enabled: false }, '/api/content', false), false);
  });
});

describe('updates + health (parity P3)', () => {
  function fakeOps(settings: Record<string, unknown>) {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('maintenanceMode')) return [];
        return [];
      },
      one: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM settings WHERE key')) {
          const key = String(params?.[0]);
          return key in settings ? { value: settings[key] } : null;
        }
        if (sql.includes('count(*)')) return { count: '0' };
        if (sql.includes('server_version')) return { ok: 1, version: '16.0' };
        return null;
      },
    };
    const settingsService = { updateMany: async () => ({}) };
    return new OpsService(db as never, {} as never, {} as never, settingsService as never);
  }

  it('update check is offline-safe and never fakes "latest"', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('network down');
    };
    try {
      const result = await fakeOps({}).updates(true);
      assert.equal(result.core.updateAvailable, false);
      assert.equal(result.core.latestVersion, null);
      assert.match(result.core.error ?? '', /network down/);
      assert.equal(result.core.applyMode, 'notify-only');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reports a newer core release from the feed', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ tag_name: 'v99.0.0', html_url: 'https://example.com/r' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    try {
      const result = await fakeOps({}).updates(true);
      assert.equal(result.core.latestVersion, '99.0.0');
      assert.equal(result.core.updateAvailable, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('health checks return a registry with statuses; debug info is redacted', async () => {
    const ops = fakeOps({});
    const health = await ops.healthChecks();
    const ids = health.checks.map((check) => check.id);
    for (const id of ['database', 'runtime', 'cron', 'mail', 'https', 'extensions', 'backup', 'updates']) {
      assert.ok(ids.includes(id), `missing health check ${id}`);
    }
    const { text } = await ops.debugInfo();
    assert.match(text, /OpenPress/);
    assert.doesNotMatch(text, /password|secret/i);
  });
});
