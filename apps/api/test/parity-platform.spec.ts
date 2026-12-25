import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  normalizeAdminFields,
  validateAdminFieldValue,
  validateAdminFieldValues,
} from '../src/extensions/admin-fields';
import {
  compileCollectionFilter,
  parseCollectionSchema,
  sanitizeRecord,
  uniqueViolations,
} from '../src/extensions/collections';
import { ExtensionRegistry, expandShortcodes } from '../src/extensions/extension-registry';
import { handlePluginCall } from '../src/extensions/plugin-calls';
import { activeDependents, bulkPluginOrder } from '../src/extensions/plugin-order';
import {
  assetTags,
  localizeScript,
  normalizeAssetOptions,
  safeJsonForScript,
  sortAssetsByDeps,
} from '../src/extensions/plugin-assets';
import { CORE_HOOKS, SENSITIVE_HOOK_PERMISSIONS, isCoreHookName } from '../src/hooks/hook-catalog';
import { HooksService } from '../src/hooks/hooks.service';
import {
  cptFieldName,
  graphqlMutationError,
  validateCreateCommentInput,
  validateCreateContentInput,
  validateUpdateContentInput,
} from '../src/graphql/graphql-mutations';

describe('enclosing shortcodes', () => {
  it('passes inner content and keeps self-closing working', () => {
    const render = (tag: string, attrs: Record<string, string>, inner?: string) =>
      tag === 'box' ? `<${attrs.title ?? ''}>${inner ?? ''}</>` : 'YEAR';
    assert.equal(expandShortcodes('[box title="Hi"]hello[/box]', render), '<Hi>hello</>');
    assert.equal(expandShortcodes('[year] and [year /]', render), 'YEAR and YEAR');
    assert.equal(expandShortcodes('[box]unclosed', render), '<></>unclosed');
  });

  it('matches nested same-tag pairs and expands nested shortcodes', () => {
    const render = (tag: string, _attrs: Record<string, string>, inner?: string) =>
      tag === 'box' ? `[${inner ?? ''}]` : 'Y';
    assert.equal(expandShortcodes('[box]a[box]b[/box]c[/box]', render), '[a[b]c]');
    assert.equal(expandShortcodes('[box][year][/box]', render), '[Y]');
    assert.equal(
      expandShortcodes('[unknown][year][/unknown]', render, (tag) => tag === 'year'),
      '[unknown]Y[/unknown]',
    );
  });

  it('registry expandBlocks escapes output once and passes inner content', async () => {
    const registry = new ExtensionRegistry();
    registry.addShortcode({
      pluginId: 'demo',
      tag: 'shout',
      render: (_attrs, inner) => `<b>${(inner ?? '').toUpperCase()}</b>`,
    });
    const blocks = await registry.expandBlocks([
      { type: 'paragraph', content: [{ type: 'text', text: '[shout]hi[/shout] [shout /]' }] },
    ]);
    const text = (blocks[0] as { content: { text: string }[] }).content[0].text;
    assert.equal(text, '&lt;b&gt;HI&lt;/b&gt; &lt;b&gt;&lt;/b&gt;');
  });
});

describe('admin field types', () => {
  const fields = normalizeAdminFields([
    { key: 'title', label: 'Title', type: 'text' },
    { key: 'mode', label: 'Mode', type: 'select', options: [{ value: 'a', label: 'A' }, 'b'] },
    { key: 'enabled', label: 'Enabled', type: 'checkbox' },
    { key: 'count', label: 'Count', type: 'number', min: 1, max: 10 },
    { key: 'site', label: 'Site', type: 'url' },
    { key: 'mail', label: 'Mail', type: 'email' },
    { key: 'accent', label: 'Accent', type: 'color' },
    { key: 'hero', label: 'Hero', type: 'media' },
    { key: 'css', label: 'CSS', type: 'code', help: 'Custom CSS', placeholder: '.x{}' },
    { key: 'bad key!', label: 'Bad', type: 'text' },
    { key: 'weird', label: 'Weird', type: 'hologram' },
  ]);
  const byKey = new Map(fields.map((field) => [field.key, field]));

  it('normalizes definitions from untrusted registrations', () => {
    assert.equal(byKey.has('bad key!'), false);
    assert.equal(byKey.get('weird')?.type, 'text');
    assert.deepEqual(byKey.get('mode')?.options, [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'b' },
    ]);
    assert.equal(byKey.get('css')?.help, 'Custom CSS');
  });

  it('coerces valid values', () => {
    assert.equal(validateAdminFieldValue(byKey.get('enabled')!, 'on'), true);
    assert.equal(validateAdminFieldValue(byKey.get('enabled')!, ''), false);
    assert.equal(validateAdminFieldValue(byKey.get('count')!, '4'), 4);
    assert.equal(validateAdminFieldValue(byKey.get('accent')!, '#2271B1'), '#2271b1');
    assert.equal(validateAdminFieldValue(byKey.get('site')!, '/about'), '/about');
    assert.equal(validateAdminFieldValue(byKey.get('hero')!, 'media-123'), 'media-123');
    assert.equal(validateAdminFieldValue(byKey.get('mode')!, ''), '');
  });

  it('rejects invalid values', () => {
    assert.throws(() => validateAdminFieldValue(byKey.get('mode')!, 'nope'), /allowed options/);
    assert.throws(() => validateAdminFieldValue(byKey.get('count')!, 99), /at most 10/);
    assert.throws(() => validateAdminFieldValue(byKey.get('count')!, 'abc'), /must be a number/);
    assert.throws(() => validateAdminFieldValue(byKey.get('site')!, 'javascript:alert(1)'), /http/);
    assert.throws(() => validateAdminFieldValue(byKey.get('site')!, '//evil.example'), /valid URL|http/);
    assert.throws(() => validateAdminFieldValue(byKey.get('mail')!, 'not-an-email'), /valid email/);
    assert.throws(() => validateAdminFieldValue(byKey.get('accent')!, 'red'), /hex color/);
    assert.throws(() => validateAdminFieldValue(byKey.get('hero')!, 'has spaces'), /media id/);
  });

  it('validates a values object, ignoring undeclared keys', () => {
    assert.deepEqual(
      validateAdminFieldValues(fields, { count: '2', enabled: true, injected: 'x' }),
      { count: 2, enabled: true },
    );
    const required = normalizeAdminFields([{ key: 'name', label: 'Name', type: 'text', required: true }]);
    assert.throws(() => validateAdminFieldValues(required, {}, { requireAll: true }), /required/);
  });
});

describe('asset enqueue options', () => {
  const asset = (handle: string, extra: Record<string, unknown> = {}) => ({
    pluginId: 'demo',
    handle,
    href: `/api/plugins/files/demo/${handle}.js`,
    kind: 'script' as const,
    file: `${handle}.js`,
    ...extra,
  });

  it('topo-sorts by deps, ignoring missing deps and breaking cycles', () => {
    const sorted = sortAssetsByDeps([
      asset('app', { deps: ['lib', 'missing'] }),
      asset('lib'),
      asset('other'),
    ]);
    assert.deepEqual(sorted.map((row) => row.handle), ['lib', 'app', 'other']);
    const cyclic = sortAssetsByDeps([asset('a', { deps: ['b'] }), asset('b', { deps: ['a'] })]);
    assert.equal(cyclic.length, 2);
  });

  it('renders version, media, placement, and escaped localize data', () => {
    const assets = [
      {
        pluginId: 'demo',
        handle: 'main',
        href: '/api/plugins/files/demo/main.css',
        kind: 'style' as const,
        file: 'main.css',
        version: '1.2.3',
        media: 'print',
      },
      asset('app', {
        placement: 'footer' as const,
        version: '2',
        data: { name: 'DemoData', value: { x: '</script><script>alert(1)</script>' } },
      }),
    ];
    assert.deepEqual(assetTags(assets, 'head'), [
      '<link rel="stylesheet" href="/api/plugins/files/demo/main.css?ver=1.2.3" media="print">',
    ]);
    const footer = assetTags(assets, 'footer');
    assert.equal(footer.length, 2);
    assert.match(footer[0], /^<script>window\.DemoData=/);
    assert.equal(footer[0].includes('</script><script>alert'), false);
    assert.match(footer[1], /app\.js\?ver=2/);
  });

  it('localize data cannot break out of the script tag', () => {
    const encoded = safeJsonForScript({ x: '</script><!--\u2028' });
    assert.equal(encoded.includes('</script>'), false);
    assert.equal(JSON.parse(encoded).x, '</script><!--\u2028');
    const tag = localizeScript(asset('app', { data: { a: 1 } }));
    assert.match(tag ?? '', /OpenPressAssetData\["demo:app"\]=\{"a":1\}/);
  });

  it('soft-sanitizes options from plugin processes', () => {
    assert.deepEqual(
      normalizeAssetOptions({
        deps: ['lib', 'BAD HANDLE', 'lib'],
        version: '1.0" onerror="x',
        media: 'screen and (min-width: 600px)',
        placement: 'footer',
        data: { ok: true },
      }),
      { deps: ['lib'], media: 'screen and (min-width: 600px)', placement: 'footer', data: { ok: true } },
    );
    assert.deepEqual(normalizeAssetOptions({ data: 'x'.repeat(20_000) }), {});
  });

  it('registry keeps the old chrome contract and adds placement fields', () => {
    const registry = new ExtensionRegistry();
    registry.addAsset({
      pluginId: 'demo',
      handle: 'app',
      href: '/api/plugins/files/demo/app.js',
      kind: 'script',
      file: 'app.js',
      deps: ['lib'],
      placement: 'footer',
      version: '3',
    });
    registry.addAsset({
      pluginId: 'demo',
      handle: 'lib',
      href: '/api/plugins/files/demo/lib.js',
      kind: 'script',
      file: 'lib.js',
    });
    const site = registry.assetsForSite();
    assert.deepEqual(site.map((row) => row.handle), ['lib', 'app']);
    assert.equal(site[1].href, '/api/plugins/files/demo/app.js?ver=3');
    assert.equal(site[1].placement, 'footer');
    assert.equal(registry.assetTagsForSite().footer.length, 1);
  });
});

describe('bulk plugin ordering and dependency protection', () => {
  const nodes = [
    { id: 'base', dependencies: [], enabled: true },
    { id: 'addon', dependencies: ['base'], enabled: true },
    { id: 'solo', dependencies: [], enabled: false },
  ];

  it('finds active dependents', () => {
    assert.deepEqual(activeDependents('base', nodes), ['addon']);
    assert.deepEqual(activeDependents('solo', nodes), []);
  });

  it('activates dependencies first, deactivates/deletes dependents first', () => {
    assert.deepEqual(bulkPluginOrder('activate', ['addon', 'base'], nodes), ['base', 'addon']);
    assert.deepEqual(bulkPluginOrder('deactivate', ['base', 'addon'], nodes), ['addon', 'base']);
    assert.deepEqual(bulkPluginOrder('delete', ['base', 'addon', 'ghost'], nodes), [
      'ghost',
      'addon',
      'base',
    ]);
  });
});

describe('collection field types', () => {
  const schema = parseCollectionSchema({
    name: 'books',
    fields: {
      isbn: { type: 'string', required: true, unique: true },
      published: { type: 'date' },
      meta: { type: 'json' },
      author: { type: 'relation', collection: 'authors' },
      inPrint: { type: 'boolean' },
    },
  });

  it('coerces date, json, and relation values', () => {
    const record = sanitizeRecord(
      schema,
      { isbn: '978', published: '2026-02-03', meta: { tags: ['a'] }, author: 'auth-1', inPrint: true },
      false,
    );
    assert.equal(record.published, '2026-02-03');
    assert.deepEqual(record.meta, { tags: ['a'] });
    assert.equal(
      sanitizeRecord(schema, { isbn: '1', published: '2026-02-03T10:00:00Z' }, false).published,
      '2026-02-03T10:00:00.000Z',
    );
    assert.throws(
      () => sanitizeRecord(schema, { isbn: '1', published: '2026-02-30' }, false),
      /calendar date/,
    );
    assert.throws(
      () => sanitizeRecord(schema, { isbn: '1', author: 'bad id!' }, false),
      /record id/,
    );
    assert.throws(
      () => parseCollectionSchema({ name: 'x', fields: { ref: { type: 'relation' } } }),
      /target collection/,
    );
  });

  it('detects unique violations, excluding the record being updated', () => {
    const existing = [
      { id: '1', data: { isbn: '978' } },
      { id: '2', data: { isbn: '979' } },
    ];
    assert.deepEqual(uniqueViolations(schema, { isbn: '978' }, existing), ['isbn']);
    assert.deepEqual(uniqueViolations(schema, { isbn: '978' }, existing, '1'), []);
    assert.deepEqual(uniqueViolations(schema, { isbn: '980' }, existing), []);
  });

  it('compiles date and json filters with bound parameters', () => {
    const byDate = compileCollectionFilter(schema, { where: { published: { gte: '2026-01-01' } } });
    assert.match(byDate.sql, /data->>\$1 >= \$2/);
    assert.deepEqual(byDate.params, ['published', '2026-01-01']);
    const byJson = compileCollectionFilter(schema, { where: { meta: { eq: { tags: ['a'] } } } });
    assert.match(byJson.sql, /data->\$1 = \$2::jsonb/);
    assert.throws(
      () => compileCollectionFilter(schema, { where: { meta: { gt: 1 } } }),
      /only supports eq/,
    );
  });

  it('enforces unique and relation constraints on insert', async () => {
    const registry = new ExtensionRegistry();
    registry.addCollection('books-plugin', parseCollectionSchema({
      name: 'authors',
      fields: { name: { type: 'string', required: true } },
    }));
    registry.addCollection('books-plugin', schema);
    const db = {
      async query(sql: string) {
        assert.match(sql, /plugin_records|pg_advisory/);
        return [];
      },
      async one(sql: string, params: unknown[] = []) {
        if (sql.includes('collection = $2 AND id = $3')) {
          return params[2] === 'auth-1' ? { id: 'auth-1' } : null;
        }
        // Unique check: isbn 978 already exists.
        return params[3] === '"978"' ? { id: 'existing' } : null;
      },
    };
    const deps = {
      db,
      hooks: new HooksService(new EventEmitter2()),
      registry,
      core: { capabilitiesFor: () => [] } as never,
      cron: { schedule: async () => ({ id: '1', hook: 'x.y' }) },
      manifest: { id: 'books-plugin', name: 'Books', version: '1.0.0', main: 'index.js' },
    };
    await assert.rejects(
      () => handlePluginCall(deps, 'data.insert', ['books', { isbn: '978', author: 'auth-1' }]),
      /must be unique/,
    );
    await assert.rejects(
      () => handlePluginCall(deps, 'data.insert', ['books', { isbn: '980', author: 'missing' }]),
      /missing "authors" record/,
    );
    const inserted = (await handlePluginCall(deps, 'data.insert', [
      'books',
      { isbn: '980', author: 'auth-1', published: '2026-01-01' },
    ])) as { data: Record<string, unknown> };
    assert.equal(inserted.data.isbn, '980');
  });
});

describe('hook catalog growth', () => {
  it('lists the new lifecycle hooks with sensitive permissions', () => {
    const names = new Set(CORE_HOOKS.map((hook) => hook.name));
    for (const name of [
      'media.uploaded', 'media.deleted', 'term.created', 'term.updated', 'term.deleted',
      'user.registered', 'user.updated', 'user.deleted', 'menu.saved',
      'comment.deleted', 'media.filename', 'term.name',
    ]) {
      assert.equal(names.has(name), true, name);
      assert.equal(isCoreHookName(name), true, name);
      assert.ok(SENSITIVE_HOOK_PERMISSIONS[name], name);
    }
  });
});

describe('graphql core mutations', () => {
  const author = { sub: 'u1', email: 'a@example.com', role: 'AUTHOR' };

  it('requires sign-in and editing capabilities', () => {
    assert.equal(graphqlMutationError(null, [], 'createContent'), 'Sign in required');
    assert.match(graphqlMutationError(author, ['read'], 'createContent') ?? '', /edit_posts/);
    assert.equal(graphqlMutationError(author, ['read', 'edit_posts'], 'createContent'), null);
    assert.match(
      graphqlMutationError(author, ['edit_posts'], 'createContent', { type: 'PAGE' }) ?? '',
      /edit_pages/,
    );
    assert.match(
      graphqlMutationError(author, ['edit_posts'], 'createContent', { status: 'PUBLISHED' }) ?? '',
      /publish_posts/,
    );
    assert.equal(graphqlMutationError(author, ['read'], 'createComment'), null);
    assert.match(graphqlMutationError(author, [], 'createComment') ?? '', /read/);
  });

  it('validates mutation inputs', () => {
    const created = validateCreateContentInput({ title: ' Hi ', body: 'one\n\ntwo' });
    assert.equal(created.title, 'Hi');
    assert.equal(created.status, 'DRAFT');
    assert.equal(created.blocks?.length, 2);
    assert.throws(() => validateCreateContentInput({ title: '' }), /title is required/);
    assert.throws(
      () => validateCreateContentInput({ title: 'x', status: 'SCHEDULED' }),
      /status must be/,
    );
    assert.throws(
      () => validateCreateContentInput({ title: 'x', blocksJson: '{"nope":1}' }),
      /JSON array/,
    );
    assert.throws(() => validateUpdateContentInput({ id: 'abc' }), /Nothing to update/);
    assert.equal(validateUpdateContentInput({ id: 'abc', title: 'New' }).title, 'New');
    assert.throws(() => validateCreateCommentInput({ contentId: 'x', body: '' }), /body is required/);
    assert.equal(
      validateCreateCommentInput({ contentId: 'post-1', body: 'Nice' }).contentId,
      'post-1',
    );
  });

  it('derives CPT query field names safely', () => {
    assert.equal(cptFieldName('book'), 'books');
    assert.equal(cptFieldName('press-release'), 'pressReleases');
    assert.equal(cptFieldName('post'), null);
    assert.equal(cptFieldName('Bad Slug!'), null);
  });
});

describe('must-use plugins and bulk actions (service)', () => {
  it('lists must-use read-only, refuses toggle/delete/install, bulk-protects dependencies', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'op-must-use-'));
    const mustUseDir = join(root, 'mu');
    const writePlugin = (dir: string, manifest: Record<string, unknown>) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest));
      writeFileSync(join(dir, 'index.js'), 'exports.activate = () => {};');
    };
    writePlugin(join(mustUseDir, 'guardian'), {
      id: 'guardian', name: 'Guardian', version: '1.0.0', main: 'index.js', permissions: [],
    });
    writePlugin(join(root, 'plugins', 'base'), {
      id: 'base', name: 'Base', version: '1.0.0', main: 'index.js', permissions: [],
    });
    writePlugin(join(root, 'plugins', 'addon'), {
      id: 'addon', name: 'Addon', version: '1.0.0', main: 'index.js',
      permissions: [], dependencies: ['base'],
    });

    const previousCwd = process.cwd();
    const previousEnv = process.env.OPENPRESS_MUST_USE_DIR;
    process.chdir(root);
    process.env.OPENPRESS_MUST_USE_DIR = mustUseDir;
    try {
      // Fresh import so PLUGINS_DIR resolves under the temp cwd.
      const { PluginsService } = await import(
        `../src/extensions/plugins.service.ts?must-use-test=${Date.now()}`
      );
      let enabled: string[] = ['base', 'addon'];
      const db = {
        async query(sql: string, params: unknown[] = []) {
          if (sql.includes('INSERT INTO settings')) enabled = JSON.parse(String(params[1]));
          return [];
        },
        async one(sql: string) {
          if (sql.includes("key = $1") || sql.includes('FROM settings')) return { value: enabled };
          return null;
        },
      };
      const service = new PluginsService(
        db as never,
        new HooksService(new EventEmitter2()),
        new ExtensionRegistry(),
        { clear() {}, capabilitiesFor: () => [], optionsFor: () => [] } as never,
        {} as never,
        {} as never,
      );

      const listed = await service.list();
      const guardian = listed.find((plugin: { id: string }) => plugin.id === 'guardian');
      assert.equal(guardian?.mustUse, true);
      assert.equal(guardian?.enabled, true);
      assert.equal(listed.find((plugin: { id: string }) => plugin.id === 'base')?.mustUse, false);

      await assert.rejects(() => service.toggle('guardian'), /must-use/);
      await assert.rejects(() => service.remove('guardian'), /must-use/);

      // Dependency protection: base cannot deactivate while addon is active.
      await assert.rejects(() => service.toggle('base'), /depend on it: addon/);

      // Bulk deactivate in one batch succeeds (dependents first), with
      // per-item results including the must-use refusal.
      const bulk = await service.bulk('deactivate', ['base', 'addon', 'guardian', 'ghost']);
      const byId = new Map(bulk.results.map((row: { id: string }) => [row.id, row]));
      assert.equal(byId.get('addon')?.ok, true);
      assert.equal(byId.get('base')?.ok, true);
      assert.equal(byId.get('guardian')?.ok, false);
      assert.match(byId.get('guardian')?.error ?? '', /must-use/);
      assert.equal(byId.get('ghost')?.ok, false);
      assert.deepEqual(enabled, []);

      // Zip install colliding with a must-use id is rejected at stage.
      const AdmZip = (await import('adm-zip')).default;
      const zip = new AdmZip();
      zip.addFile('plugin.json', Buffer.from(JSON.stringify({
        id: 'guardian', name: 'Fake', version: '9.9.9', main: 'index.js', permissions: [],
      })));
      zip.addFile('index.js', Buffer.from('exports.activate = () => {};'));
      await assert.rejects(
        () => service.stage({ buffer: zip.toBuffer() } as never),
        /must-use/,
      );
    } finally {
      process.chdir(previousCwd);
      if (previousEnv === undefined) delete process.env.OPENPRESS_MUST_USE_DIR;
      else process.env.OPENPRESS_MUST_USE_DIR = previousEnv;
    }
  });
});
