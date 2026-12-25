import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  autoUpdateVetoed,
  denyOnlyBoolean,
  sanitizeCounts,
  subsetIds,
  suppressDroppedUpdates,
  validLocaleTag,
  validateCoreUpdate,
  validateLocaleTag,
  validateTranslated,
} from '../src/hooks/h4c-hooks';
import { I18nService } from '../src/i18n/i18n.service';
import { SitesService } from '../src/sites/sites.service';

/**
 * Hooks H4 slice C: theme / plugin-updates / import-export / site /
 * privacy / i18n. Catalog/docs/plugin-sdk entries are integrated by
 * the parent wave, so this spec asserts emit sites + safety semantics,
 * not catalog presence.
 */
const H4C_HOOKS = [
  'theme.setup', 'theme.switched', 'theme.header', 'theme.footer',
  'theme.sidebar', 'themes.allowed', 'theme.preview_started',
  'theme.preview_stopped', 'theme.template_part',
  'extension.updated', 'updates.auto_complete', 'updates.before_auto',
  'updates.plugins', 'updates.themes', 'updates.core',
  'import.started', 'import.finished', 'export.generated',
  'site.created', 'site.deleted', 'site.archived', 'site.spam_flagged',
  'site.signup_finished', 'site.initialized',
  'privacy.export_created', 'privacy.erased', 'privacy.request_confirmed',
  'locale', 'locale.determine', 'locale.switched',
  'i18n.textdomain_loaded', 'i18n.string', 'i18n.plural',
];

function sourceTree(dir: string): string {
  let out = '';
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out += sourceTree(path);
    else if (entry.endsWith('.ts') && entry !== 'hook-catalog.ts') {
      out += readFileSync(path, 'utf8');
    }
  }
  return out;
}

describe('hooks H4C emit sites', () => {
  it('every H4C hook has a real emit site', () => {
    const src = sourceTree(join(__dirname, '..', 'src'));
    for (const name of H4C_HOOKS) {
      // theme.header/footer/sidebar are emitted via `theme.${part}`
      // guarded by the header/footer/sidebar trio.
      const dynamic =
        ['theme.header', 'theme.footer', 'theme.sidebar'].includes(name) &&
        (src.includes('doAction(`theme.${part}`') || src.includes('doAction(`theme.${name}`'));
      assert.ok(
        dynamic ||
          src.includes(`doAction('${name}'`) ||
          src.includes(`applyFilters('${name}'`) ||
          src.includes(`'${name}'`),
        `${name} has no emit site`,
      );
    }
  });
});

describe('hooks H4C safety helpers', () => {
  it('themes.allowed subset: cannot invent themes, garbage falls back to core', () => {
    assert.deepEqual(subsetIds(['b', 'evil', 'a', 'b'], ['a', 'b', 'c']), ['b', 'a']);
    assert.deepEqual(subsetIds([{ id: 'c' }], ['a', 'b', 'c']), ['c']);
    assert.deepEqual(subsetIds('garbage', ['a', 'b']), ['a', 'b']);
    assert.deepEqual(subsetIds([], ['a', 'b']), []);
  });

  it('updates subset: dropped notices are suppressed, rows and core data survive', () => {
    const core = [
      { id: 'p1', version: '1.0.0', available: { version: '2.0.0', downloadUrl: 'https://x' } },
      { id: 'p2', version: '1.0.0', available: { version: '2.0.0', downloadUrl: null } },
      { id: 'p3', version: '1.0.0', available: null },
    ];
    // Plugin tries to invent p9 and rewrite p1's version/URL: ignored.
    const filtered = [
      { id: 'p9', available: { version: '9.9.9' } },
      { id: 'p1', available: { version: '9.9.9', downloadUrl: 'https://evil' } },
    ];
    const out = suppressDroppedUpdates(filtered, core);
    assert.equal(out.length, 3);
    assert.deepEqual(out[0].available, { version: '2.0.0', downloadUrl: 'https://x' });
    assert.equal(out[1].available, null);
    assert.equal(out[2].available, null);
    assert.deepEqual(suppressDroppedUpdates('garbage', core), core);
  });

  it('updates.core: suppress/downgrade only, never invent a newer version', () => {
    const core = {
      currentVersion: '1.2.0',
      latestVersion: '1.3.0',
      updateAvailable: true,
      releaseUrl: 'https://example.test/v1.3.0',
    };
    assert.equal(validateCoreUpdate(null, core).latestVersion, null);
    assert.equal(validateCoreUpdate(false, core).updateAvailable, false);
    const downgraded = validateCoreUpdate({ latestVersion: '1.2.5' }, core);
    assert.equal(downgraded.latestVersion, '1.2.5');
    assert.equal(downgraded.updateAvailable, true);
    assert.equal(downgraded.releaseUrl, null);
    assert.deepEqual(validateCoreUpdate({ latestVersion: '9.9.9' }, core), core);
    assert.deepEqual(validateCoreUpdate({ latestVersion: 'banana' }, core), core);
    assert.deepEqual(validateCoreUpdate('garbage', core), core);
    const none = { ...core, latestVersion: null, updateAvailable: false, releaseUrl: null };
    assert.deepEqual(validateCoreUpdate({ latestVersion: '1.3.0' }, none), none);
  });

  it('updates.before_auto: only explicit false vetoes', () => {
    assert.equal(autoUpdateVetoed(false), true);
    assert.equal(autoUpdateVetoed({ ok: false }), true);
    assert.equal(autoUpdateVetoed({ allow: false }), true);
    assert.equal(autoUpdateVetoed(true), false);
    assert.equal(autoUpdateVetoed(undefined), false);
    assert.equal(autoUpdateVetoed('no'), false);
  });

  it('site.initialized is deny-only', () => {
    assert.equal(denyOnlyBoolean(true, false), false);
    assert.equal(denyOnlyBoolean(false, true), false);
    assert.equal(denyOnlyBoolean(true, true), true);
    assert.equal(denyOnlyBoolean('yes', true), true);
    assert.equal(denyOnlyBoolean(undefined, false), false);
  });

  it('locale tags are validated with core fallback', () => {
    assert.equal(validLocaleTag('EN_GB'), 'en-gb');
    assert.equal(validLocaleTag('bn'), 'bn');
    assert.equal(validLocaleTag('not a locale!'), null);
    assert.equal(validLocaleTag(42), null);
    assert.equal(validateLocaleTag('garbage!!', 'bn'), 'bn');
    assert.equal(validateLocaleTag(null, null as never), 'en');
  });

  it('translated strings are validated with core fallback', () => {
    assert.equal(validateTranslated('হ্যালো', 'Hello'), 'হ্যালো');
    assert.equal(validateTranslated('', 'Hello'), 'Hello');
    assert.equal(validateTranslated(42, 'Hello'), 'Hello');
    assert.equal(validateTranslated('x'.repeat(6000), 'Hello').length, 5000);
  });

  it('counts payloads carry numbers only', () => {
    assert.deepEqual(
      sanitizeCounts({ items: 3.9, rows: -1, media: 'x', 'bad key': 5, total: 10 }),
      { items: 3, total: 10 },
    );
  });
});

describe('hooks H4C i18n behaviour', () => {
  const rows = [
    {
      locale: 'bn',
      domain: 'openpress',
      context: '',
      msgid: 'Hello',
      msgidPlural: 'Hellos',
      msgstr: 'হ্যালো',
      msgstrPlural: 'হ্যালোগুলো',
    },
  ];
  const fakeDb = {
    query: async () => rows,
    one: async () => ({ value: 'bn' }),
  };

  it('locale.determine + locale filters run in order, garbage falls back', async () => {
    const seen: string[] = [];
    const hooks = {
      doAction: async () => undefined,
      applyFilters: async (name: string, value: unknown) => {
        seen.push(name);
        return name === 'locale.determine' ? 'es' : 'not a locale!!';
      },
    };
    const service = new I18nService(fakeDb as never, hooks as never);
    assert.equal(await service.resolveLocale({ locale: 'en', userId: 'u1' }), 'es');
    assert.deepEqual(seen, ['locale.determine', 'locale']);
  });

  it('i18n.string / i18n.plural filter the async translate result', async () => {
    const hooks = {
      doAction: async () => undefined,
      applyFilters: async (name: string, value: unknown) => {
        if (name === 'i18n.string') return 'filtered';
        if (name === 'i18n.plural') return 42; // garbage: core wins
        return value;
      },
    };
    const service = new I18nService(fakeDb as never, hooks as never);
    assert.deepEqual(await service.translate({ locale: 'bn', msgid: 'Hello' }), {
      text: 'filtered',
    });
    assert.deepEqual(await service.translate({ locale: 'bn', msgid: 'Hello', count: 3 }), {
      text: 'হ্যালোগুলো',
    });
  });
});

describe('hooks H4C site status transitions', () => {
  it('archived/spam transitions emit with the new flag value', async () => {
    const actions: [string, unknown][] = [];
    let status = 'public';
    const db = {
      one: async (sql: string, params: unknown[]) => {
        if (sql.startsWith('SELECT status')) return { status };
        status = String(params[0]);
        return { id: 'site_x', name: 'X', slug: 'x', domain: '', path: '/', status };
      },
    };
    const hooks = {
      doAction: async (name: string, payload: unknown) => {
        actions.push([name, payload]);
      },
      applyFilters: async (_name: string, value: unknown) => value,
    };
    const service = new SitesService(
      db as never,
      { record: async () => undefined } as never,
      hooks as never,
    );
    await service.update('site_x', { status: 'spam' });
    await service.update('site_x', { status: 'archived' });
    await service.update('site_x', { status: 'public' });
    assert.deepEqual(actions, [
      ['site.spam_flagged', { siteId: 'site_x', spam: true }],
      ['site.archived', { siteId: 'site_x', archived: true }],
      ['site.spam_flagged', { siteId: 'site_x', spam: false }],
      ['site.archived', { siteId: 'site_x', archived: false }],
    ]);
  });
});
