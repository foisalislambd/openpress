// Pure-helper unit tests (node:test, no framework). The helpers under test
// are dependency-free TypeScript modules; Node >= 22.6 strips types on
// import. Run: node --test apps/web/test/web-helpers.spec.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalizeBridgePath, readBridgeCall } from '../src/components/admin/bridge-message.ts';
import {
  embedIframeSrc,
  safeMediaUrl,
  safeUrl,
  sanitizeHtml,
} from '../../../packages/shared/src/safe-html.ts';
import {
  datetimeLocalToUtcIso,
  utcIsoToDatetimeLocal,
} from '../src/components/datetime-local.ts';
import { listItems, normalizePage } from '../src/lib/paginated.ts';
import { codeThemesEnabled } from '../src/lib/code-theme-policy.ts';

describe('plugin bridge path validation (H1)', () => {
  const plugin = 'my-plugin';
  it('allows ordinary plugin REST paths', () => {
    assert.equal(normalizeBridgePath('/items', plugin), '/items');
    assert.equal(normalizeBridgePath('/items/42', plugin), '/items/42');
    assert.equal(normalizeBridgePath('/items/', plugin), '/items/');
    assert.equal(normalizeBridgePath('/', plugin), '/');
    assert.equal(normalizeBridgePath('/search?q=a b&page=2', plugin), '/search?q=a+b&page=2');
  });
  it('rejects encoded dot-segment escapes', () => {
    for (const path of [
      '/%2e%2e/%2e%2e/users/1',
      '/.%2e/users',
      '/%2e./users',
      '/../users',
      '/items/../../users',
      '/items/%2E%2E/settings',
      '/./items',
    ]) {
      assert.equal(normalizeBridgePath(path, plugin), null, path);
    }
  });
  it('rejects backslash, double-slash, encoded slash and fragments', () => {
    for (const path of [
      '/..\\users',
      '/items\\..\\users',
      '/%5c..%5cusers',
      '//evil.example/x',
      '/items//42',
      '/items%2f..%2fusers',
      '/items#frag',
      'items',
      '',
      '/%zz',
    ]) {
      assert.equal(normalizeBridgePath(path, plugin), null, path);
    }
  });
  it('re-encodes segments so fetch cannot reinterpret them', () => {
    assert.equal(normalizeBridgePath('/items/a b', plugin), '/items/a%20b');
    assert.equal(normalizeBridgePath('/items/%41', plugin), '/items/A');
  });
  it('rejects a hostile plugin id', () => {
    assert.equal(normalizeBridgePath('/items', '..'), null);
    assert.equal(normalizeBridgePath('/items', 'a/b'), null);
    assert.equal(normalizeBridgePath('/items', ''), null);
  });
  it('readBridgeCall enforces method and namespace', () => {
    assert.equal(
      readBridgeCall({ type: 'openpress:call', id: '1', method: 'DELETE', path: '/%2e%2e/users/1' }, plugin),
      null,
    );
    assert.equal(
      readBridgeCall({ type: 'openpress:call', id: '1', method: 'TRACE', path: '/items' }, plugin),
      null,
    );
    const ok = readBridgeCall(
      { type: 'openpress:call', id: '1', method: 'post', path: '/items', body: { a: 1 } },
      plugin,
    );
    assert.deepEqual(ok, { id: '1', method: 'POST', path: '/items', body: { a: 1 } });
  });
});

describe('safeUrl / safeMediaUrl (L9)', () => {
  it('allows http(s), mailto, tel and relative URLs', () => {
    assert.equal(safeUrl('https://example.com/x'), 'https://example.com/x');
    assert.equal(safeUrl('/about'), '/about');
    assert.equal(safeUrl('#top'), '#top');
    assert.equal(safeUrl('mailto:a@example.com'), 'mailto:a@example.com');
    assert.equal(safeUrl('page.html'), 'page.html');
  });
  it('rejects script/data schemes incl. entity and control disguises', () => {
    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'javas&Tab;cript:alert(1)',
      '&#106;avascript:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      '//evil.example/x',
      '\\\\evil.example',
    ]) {
      assert.equal(safeUrl(url), undefined, url);
    }
  });
  it('media URLs reject data: except raster images when allowed', () => {
    assert.equal(safeMediaUrl('data:text/html,x'), undefined);
    assert.equal(safeMediaUrl('data:image/svg+xml,x', { allowDataImage: true }), undefined);
    assert.equal(
      safeMediaUrl('data:image/png;base64,AAAA', { allowDataImage: true }),
      'data:image/png;base64,AAAA',
    );
    assert.equal(safeMediaUrl('/uploads/a.mp4'), '/uploads/a.mp4');
  });
});

describe('embedIframeSrc (H2)', () => {
  it('maps YouTube and Vimeo to allowlisted iframe hosts', () => {
    assert.equal(
      embedIframeSrc('https://www.youtube.com/watch?v=abc123_-X'),
      'https://www.youtube-nocookie.com/embed/abc123_-X',
    );
    assert.equal(embedIframeSrc('https://youtu.be/abc123'), 'https://www.youtube-nocookie.com/embed/abc123');
    assert.equal(embedIframeSrc('https://vimeo.com/12345'), 'https://player.vimeo.com/video/12345');
  });
  it('rejects other hosts and schemes', () => {
    assert.equal(embedIframeSrc('https://evil.example/embed/1'), undefined);
    assert.equal(embedIframeSrc('javascript:alert(1)'), undefined);
    assert.equal(embedIframeSrc('https://youtube.com.evil.example/watch?v=abc'), undefined);
  });
});

describe('sanitizeHtml (H2 custom HTML)', () => {
  it('keeps safe markup', () => {
    assert.equal(
      sanitizeHtml('<p>Hello <strong>world</strong> <a href="https://example.com">link</a></p>'),
      '<p>Hello <strong>world</strong> <a href="https://example.com">link</a></p>',
    );
  });
  it('drops scripts, handlers, forms and unsafe hrefs', () => {
    assert.equal(sanitizeHtml('<script>alert(1)</script><p>x</p>'), '<p>x</p>');
    assert.equal(sanitizeHtml('<p onclick="alert(1)">x</p>'), '<p>x</p>');
    assert.equal(sanitizeHtml('<a href="javascript:alert(1)">x</a>'), '<a>x</a>');
    assert.equal(sanitizeHtml('<a href="javas&Tab;cript:alert(1)">x</a>'), '<a>x</a>');
    assert.equal(
      sanitizeHtml('<form><input type="submit" formaction="javascript:alert(1)"></form>after'),
      'after',
    );
    assert.equal(sanitizeHtml('<img src="x" onerror="alert(1)">'), '<img src="x" alt="" loading="lazy">');
    assert.equal(sanitizeHtml('<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>ok'), 'ok');
  });
  it('escapes stray angle brackets in text', () => {
    assert.equal(sanitizeHtml('1 < 2 & 3 > 2'), '1 &lt; 2 &amp; 3 &gt; 2');
  });
});

describe('scheduled datetime-local round trip (report06 H2)', () => {
  it('UTC -> local -> UTC is stable', () => {
    const iso = '2026-12-25T03:30:00.000Z';
    const local = utcIsoToDatetimeLocal(iso);
    assert.match(local, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(datetimeLocalToUtcIso(local), iso);
  });
  it('invalid values are empty/null, not shifted dates', () => {
    assert.equal(utcIsoToDatetimeLocal(''), '');
    assert.equal(utcIsoToDatetimeLocal('not-a-date'), '');
    assert.equal(datetimeLocalToUtcIso(''), null);
    assert.equal(datetimeLocalToUtcIso('2026-02-30T10:00'), null);
  });
});

describe('paginated list shapes (comments/users)', () => {
  it('reads the paginated object shape', () => {
    const page = normalizePage(
      { items: [{ id: '1' }], total: 137, page: 2, perPage: 50, totalPages: 3 },
      50,
    );
    assert.deepEqual(page, {
      items: [{ id: '1' }],
      total: 137,
      totalPages: 3,
      serverPaged: true,
      counts: undefined,
    });
  });
  it('passes through per-role counts when the API sends them', () => {
    const page = normalizePage(
      {
        items: [],
        total: 9,
        page: 1,
        perPage: 50,
        totalPages: 1,
        counts: { ADMIN: 2, EDITOR: 3, AUTHOR: 4, total: 9, BAD: 'x', NEG: -1 },
      },
      50,
    );
    assert.deepEqual(page.counts, { ADMIN: 2, EDITOR: 3, AUTHOR: 4, total: 9 });
    assert.equal(normalizePage({ items: [], counts: 'no' }, 50).counts, undefined);
    assert.equal(normalizePage([{ id: '1' }], 50).counts, undefined);
  });
  it('falls back to a bare array from an older API', () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ id: String(i) }));
    const page = normalizePage(rows, 50);
    assert.equal(page.serverPaged, false);
    assert.equal(page.total, 120);
    assert.equal(page.totalPages, 3);
    assert.equal(page.items.length, 120);
  });
  it('never crashes on an unknown shape', () => {
    for (const data of [null, undefined, {}, { items: 'no' }, 'x', 42]) {
      assert.deepEqual(normalizePage(data, 50).items, []);
      assert.deepEqual(listItems(data), []);
    }
    assert.deepEqual(listItems([{ id: 'a' }]), [{ id: 'a' }]);
    assert.deepEqual(listItems({ items: [{ id: 'b' }], total: 9 }), [{ id: 'b' }]);
  });
});

describe('code themes gate (report03 L5)', () => {
  it('is off unless explicitly enabled, in every environment', () => {
    assert.equal(codeThemesEnabled({}), false);
    assert.equal(codeThemesEnabled({ NODE_ENV: 'development' }), false);
    assert.equal(codeThemesEnabled({ NODE_ENV: 'production' }), false);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: '0' }), false);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: 'yes' }), false);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: '1' }), true);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: 'true' }), true);
  });
});

import {
  coerceFieldValue,
  fieldOptions,
  initialFieldValue,
} from '../src/components/admin/admin-field-value.ts';
import {
  describeBulkResults,
  normalizeBulkResults,
} from '../src/components/admin/bulk-results.ts';

describe('AdminField value coercion', () => {
  it('coerces checkbox to boolean', () => {
    const field = { key: 'on', label: 'On', type: 'checkbox' };
    assert.equal(coerceFieldValue(field, true), true);
    assert.equal(coerceFieldValue(field, 'true'), true);
    assert.equal(coerceFieldValue(field, 'false'), false);
    assert.equal(coerceFieldValue(field, undefined), false);
  });
  it('coerces number to number, clamps, empty to null', () => {
    const field = { key: 'n', label: 'N', type: 'number', min: 1, max: 10 };
    assert.equal(coerceFieldValue(field, '4'), 4);
    assert.equal(coerceFieldValue(field, 99), 10);
    assert.equal(coerceFieldValue(field, 0), 1);
    assert.equal(coerceFieldValue(field, ''), null);
    assert.equal(coerceFieldValue(field, 'abc'), null);
  });
  it('keeps strings for text-like types and select', () => {
    for (const type of ['text', 'textarea', 'url', 'email', 'color', 'media', 'code', 'select']) {
      assert.equal(coerceFieldValue({ key: 'k', label: 'K', type }, 42), '42', type);
      assert.equal(coerceFieldValue({ key: 'k', label: 'K', type }, null), '', type);
    }
    assert.deepEqual(
      fieldOptions({ key: 'k', label: 'K', type: 'select', options: ['a', { value: 'b', label: 'B' }] }),
      [{ value: 'a', label: 'a' }, { value: 'b', label: 'B' }],
    );
  });
  it('initial value falls back to the declared default', () => {
    const field = { key: 'n', label: 'N', type: 'number', default: '3' };
    assert.equal(initialFieldValue(field, undefined), 3);
    assert.equal(initialFieldValue(field, 7), 7);
  });
});

describe('bulk action results', () => {
  it('normalizes array and wrapped payloads, flags unreported ids', () => {
    assert.deepEqual(
      normalizeBulkResults([{ id: 'a', ok: true }, { id: 'b', error: 'nope' }], ['a', 'b', 'c']),
      [
        { id: 'a', ok: true, message: undefined },
        { id: 'b', ok: false, message: 'nope' },
        { id: 'c', ok: false, message: 'No result reported by the server' },
      ],
    );
    assert.deepEqual(
      normalizeBulkResults({ results: [{ id: 'a', success: true }] }, ['a']),
      [{ id: 'a', ok: true, message: undefined }],
    );
    assert.deepEqual(normalizeBulkResults(null, ['a']), [
      { id: 'a', ok: false, message: 'No result reported by the server' },
    ]);
  });
  it('describes success, partial and total failure', () => {
    assert.equal(describeBulkResults('Bulk delete', [{ id: 'a', ok: true }]).kind, 'success');
    const partial = describeBulkResults(
      'Bulk delete',
      [{ id: 'a', ok: true }, { id: 'b', ok: false, message: 'in use' }],
      (id) => id.toUpperCase(),
    );
    assert.equal(partial.kind, 'warning');
    assert.deepEqual(partial.lines, ['Bulk delete: 1 of 2 succeeded.', 'B: in use']);
    assert.equal(describeBulkResults('Bulk delete', [{ id: 'a', ok: false }]).kind, 'error');
  });
});

import {
  ariaSort,
  mergePrefs,
  moveItem,
  nextSort,
  nextThemeMode,
  normalizePrefs,
  parseStoredPrefs,
  resolveAdminTheme,
  sanitizePerPage,
  sanitizeSort,
} from '../src/lib/admin-prefs.ts';

describe('admin theme resolve (P6-B)', () => {
  it('system follows the OS, light/dark pin the scheme', () => {
    assert.equal(resolveAdminTheme('system', true), 'dark');
    assert.equal(resolveAdminTheme('system', false), 'light');
    assert.equal(resolveAdminTheme('light', true), 'light');
    assert.equal(resolveAdminTheme('dark', false), 'dark');
  });
  it('toggle cycles system -> light -> dark -> system', () => {
    assert.equal(nextThemeMode('system'), 'light');
    assert.equal(nextThemeMode('light'), 'dark');
    assert.equal(nextThemeMode('dark'), 'system');
  });
});

describe('list sort state (P6-B)', () => {
  it('new column uses its first direction, same column flips', () => {
    const dateDesc = { orderby: 'date', order: 'desc' };
    assert.deepEqual(nextSort(dateDesc, 'title'), { orderby: 'title', order: 'asc' });
    assert.deepEqual(nextSort(dateDesc, 'date', 'desc'), { orderby: 'date', order: 'asc' });
    assert.deepEqual(nextSort({ orderby: 'title', order: 'asc' }, 'title'), {
      orderby: 'title',
      order: 'desc',
    });
  });
  it('aria-sort only on the active column', () => {
    const sort = { orderby: 'title', order: 'asc' };
    assert.equal(ariaSort(sort, 'title'), 'ascending');
    assert.equal(ariaSort(sort, 'date'), undefined);
    assert.equal(ariaSort({ orderby: 'date', order: 'desc' }, 'date'), 'descending');
  });
  it('sanitises stored sort/perPage', () => {
    assert.deepEqual(sanitizeSort({ orderby: 'title', order: 'sideways' }, { orderby: 'date', order: 'desc' }), {
      orderby: 'title',
      order: 'desc',
    });
    assert.deepEqual(sanitizeSort(null, { orderby: 'date', order: 'desc' }), {
      orderby: 'date',
      order: 'desc',
    });
    assert.equal(sanitizePerPage(500, 20), 100);
    assert.equal(sanitizePerPage(0, 20), 20);
    assert.equal(sanitizePerPage('40', 20), 40);
  });
});

describe('ui prefs normalise/merge (P6-B)', () => {
  it('unwraps endpoint envelopes and drops invalid values', () => {
    for (const raw of [
      { theme: { mode: 'dark', scheme: 'ocean' } },
      { prefs: { theme: { mode: 'dark', scheme: 'ocean' } } },
      { ui_prefs: { theme: { mode: 'dark', scheme: 'ocean' } } },
    ]) {
      assert.deepEqual(normalizePrefs(raw).theme, { mode: 'dark', scheme: 'ocean' });
    }
    assert.deepEqual(normalizePrefs({ theme: { mode: 'neon', scheme: 'x' } }).theme, {
      mode: 'system',
      scheme: 'modern',
    });
    assert.deepEqual(normalizePrefs(null).screens, {});
    assert.deepEqual(normalizePrefs('junk').dashboard.widgets, {});
  });
  it('keeps screen options, sanitising columns/perPage/sort', () => {
    const prefs = normalizePrefs({
      screens: {
        posts: {
          columns: { author: false, tags: 'yes' },
          perPage: 999,
          sort: { orderby: 'title', order: 'asc' },
          mode: 'list',
        },
      },
      dashboard: { widgets: { glance: false, draft: 1 }, welcomeDismissed: true },
    });
    assert.deepEqual(prefs.screens.posts.columns, { author: false });
    assert.equal(prefs.screens.posts.perPage, 100);
    assert.deepEqual(prefs.screens.posts.sort, { orderby: 'title', order: 'asc' });
    assert.equal(prefs.screens.posts.mode, 'list');
    assert.deepEqual(prefs.dashboard.widgets, { glance: false });
    assert.equal(prefs.dashboard.welcomeDismissed, true);
  });
  it('merge patches do not clobber sibling screens or widgets', () => {
    const base = normalizePrefs({
      theme: { mode: 'dark', scheme: 'plum' },
      screens: { posts: { perPage: 40, columns: { author: true } } },
      dashboard: { widgets: { glance: true } },
    });
    const next = mergePrefs(base, {
      screens: { posts: { columns: { tags: false } }, media: { mode: 'list' } },
      dashboard: { widgets: { draft: false } },
    });
    assert.equal(next.theme.mode, 'dark');
    assert.equal(next.screens.posts.perPage, 40);
    assert.deepEqual(next.screens.posts.columns, { author: true, tags: false });
    assert.equal(next.screens.media.mode, 'list');
    assert.deepEqual(next.dashboard.widgets, { glance: true, draft: false });
  });
  it('parseStoredPrefs survives corrupt cache', () => {
    assert.equal(parseStoredPrefs('{nope').theme.mode, 'system');
    assert.equal(parseStoredPrefs(null).theme.scheme, 'modern');
    assert.equal(
      parseStoredPrefs(JSON.stringify({ theme: { mode: 'light', scheme: 'forest' } })).theme
        .scheme,
      'forest',
    );
  });
});

describe('keyboard reorder moveItem (P6-B)', () => {
  it('swaps with the neighbour and stops at the ends', () => {
    assert.deepEqual(moveItem(['a', 'b', 'c'], 1, -1), ['b', 'a', 'c']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 1, 1), ['a', 'c', 'b']);
    const list = ['a', 'b'];
    assert.equal(moveItem(list, 0, -1), list);
    assert.equal(moveItem(list, 1, 1), list);
    assert.equal(moveItem(list, 5, 1), list);
  });
});

import {
  blockLocks,
  clampCrop,
  commandMatches,
  cropFromDrag,
  cropWithAspect,
  effectiveLocks,
  filterPatterns,
  insertLocked,
  parseBlocksJson,
  patternCategories,
  templateLockOf,
} from '../src/components/gutenberg/editor-helpers.ts';

describe('block locking (P4)', () => {
  it('reads own lock props', () => {
    assert.deepEqual(blockLocks({ lockMove: true, lockEdit: true }), { move: true, remove: false, edit: true });
    assert.deepEqual(blockLocks(undefined), { move: false, remove: false, edit: false });
    assert.equal(templateLockOf({ templateLock: 'contentOnly' }), 'contentOnly');
    assert.equal(templateLockOf({ templateLock: 'bogus' }), '');
  });
  it('ancestor templateLock constrains children', () => {
    assert.deepEqual(effectiveLocks({}, [{ templateLock: 'all' }]), { move: true, remove: true, edit: false });
    assert.deepEqual(effectiveLocks({}, [{ templateLock: 'insert' }]), { move: false, remove: true, edit: false });
    assert.deepEqual(effectiveLocks({ lockEdit: true }, [{ templateLock: 'contentOnly' }]), {
      move: true,
      remove: true,
      edit: true,
    });
    assert.equal(insertLocked([{ templateLock: 'insert' }]), true);
    assert.equal(insertLocked([{}, undefined]), false);
  });
});

describe('code editor JSON validation (P4)', () => {
  it('accepts a valid block tree', () => {
    const result = parseBlocksJson(
      JSON.stringify([
        { type: 'paragraph', props: { align: 'left' }, content: [{ type: 'text', text: 'Hi', styles: {} }], children: [] },
        { type: 'group', children: [{ type: 'heading', content: [{ type: 'text', text: 'T' }] }] },
      ]),
    );
    assert.equal(result.ok, true);
    assert.equal(result.blocks.length, 2);
  });
  it('rejects bad JSON and bad shapes with a path', () => {
    assert.equal(parseBlocksJson('{nope').ok, false);
    assert.match(parseBlocksJson('{}').error, /array/);
    assert.match(parseBlocksJson('[{"props":{}}]').error, /blocks\[0\]\.type/);
    assert.match(parseBlocksJson('[{"type":"x","props":{"a":{"b":1}}}]').error, /props\.a/);
    assert.match(parseBlocksJson('[{"type":"x","children":[{"type":3}]}]').error, /children\[0\]\.type/);
    assert.match(parseBlocksJson('[{"type":"x","content":[{"text":1}]}]').error, /content\[0\]/);
  });
});

describe('pattern filtering + command matching (P4)', () => {
  const patterns = [
    { id: '1', title: 'Hero banner', category: 'hero', keywords: ['landing'] },
    { id: '2', title: 'Pricing table', categories: ['commerce'], description: 'Plans' },
    { id: '3', title: 'Plain text', keywords: ['hero'] },
  ];
  it('collects categories and filters by category + search', () => {
    assert.deepEqual(patternCategories(patterns), ['commerce', 'hero']);
    assert.deepEqual(filterPatterns(patterns, '', 'all').map((p) => p.id), ['1', '2', '3']);
    assert.deepEqual(filterPatterns(patterns, '', 'hero').map((p) => p.id), ['1']);
    assert.deepEqual(filterPatterns(patterns, 'hero', 'all').map((p) => p.id), ['1', '3']);
    assert.deepEqual(filterPatterns(patterns, 'plans', 'commerce').map((p) => p.id), ['2']);
  });
  it('command palette matches every word', () => {
    assert.equal(commandMatches('Media Library', 'images uploads', 'media'), true);
    assert.equal(commandMatches('Media Library', 'images uploads', 'upload media'), true);
    assert.equal(commandMatches('Media Library', 'images', 'settings'), false);
    assert.equal(commandMatches('Anything', '', ''), true);
  });
});

describe('media crop geometry (P4)', () => {
  it('clamps inside the image', () => {
    assert.deepEqual(clampCrop({ x: -5, y: 90, width: 50, height: 50 }, 100, 100), { x: 0, y: 50, width: 50, height: 50 });
    assert.deepEqual(clampCrop({ x: 0, y: 0, width: 500, height: 10 }, 100, 100), { x: 0, y: 0, width: 100, height: 10 });
  });
  it('drag fractions become natural pixels, any direction', () => {
    assert.deepEqual(cropFromDrag({ fx: 0.1, fy: 0.2 }, { fx: 0.6, fy: 0.7 }, 1000, 500, 0), {
      x: 100, y: 100, width: 500, height: 250,
    });
    assert.deepEqual(cropFromDrag({ fx: 0.6, fy: 0.7 }, { fx: 0.1, fy: 0.2 }, 1000, 500, 0), {
      x: 100, y: 100, width: 500, height: 250,
    });
  });
  it('aspect presets constrain the box', () => {
    const box = cropFromDrag({ fx: 0, fy: 0 }, { fx: 0.8, fy: 0.1 }, 1000, 1000, 16 / 9);
    assert.equal(box.width, 800);
    assert.equal(box.height, 450);
    assert.deepEqual(cropWithAspect({ x: 0, y: 0, width: 400, height: 400 }, 1000, 1000, 1), {
      x: 0, y: 0, width: 400, height: 400,
    });
    assert.equal(cropWithAspect({ x: 0, y: 900, width: 800, height: 100 }, 1000, 1000, 16 / 9).height, 100);
  });
});

import { designCss, resolveDesign } from '../../../packages/shared/src/design.ts';

describe('design system helpers (P7)', () => {
  it('resolves variation + overrides and emits variables', () => {
    const { design } = resolveDesign(
      { palette: [{ slug: 'accent', name: 'Accent', value: '#111111' }] },
      [{ id: 'dark', name: 'Dark', design: { palette: [{ slug: 'accent', name: 'Accent', value: '#eeeeee' }] } }],
      { variation: 'dark' },
    );
    assert.equal(design.palette[0].value, '#eeeeee');
    assert.match(designCss(design), /--op-color-accent: #eeeeee/);
  });
  it('drops unsafe design values', () => {
    const css = designCss({
      palette: [{ slug: 'x', name: 'X', value: 'red; } * { display:none' }],
      elements: { h1: { textColor: 'url(javascript:alert(1))' } },
    });
    assert.equal(css, '');
  });
});

import {
  metaboxFieldValues,
  visibleMetaBoxes,
} from '../src/components/metabox-fields.ts';

describe('metabox editor helpers (R1)', () => {
  const boxes = [
    {
      pluginId: 'plug-a',
      id: 'box',
      title: 'Box',
      postTypes: ['post'],
      fields: [
        { key: 'rating', label: 'Rating', type: 'number', min: 0, max: 5 },
        { key: 'flag', label: 'Flag', type: 'checkbox' },
        { key: 'accent', label: 'Accent', type: 'color', default: '#112233' },
        { key: 'note', label: 'Note', type: 'textarea' },
      ],
    },
    {
      pluginId: 'plug-b',
      id: 'page-box',
      title: 'Page box',
      postTypes: ['page'],
      fields: [{ key: 'hero', label: 'Hero', type: 'media' }],
    },
  ];

  it('shows boxes for the post type or generic post/page', () => {
    assert.deepEqual(
      visibleMetaBoxes(boxes, 'book', 'POST').map((box) => box.id),
      ['box'],
    );
    assert.deepEqual(
      visibleMetaBoxes(boxes, 'page', 'PAGE').map((box) => box.id),
      ['page-box'],
    );
  });

  it('coerces edited/stored/default values and omits untouched fields', () => {
    const values = metaboxFieldValues(
      visibleMetaBoxes(boxes, 'post', 'POST'),
      { rating: '4', flag: true },
      { note: 'stored note' },
    );
    assert.deepEqual(values, {
      rating: 4,
      flag: true,
      accent: '#112233',
      note: 'stored note',
    });
    assert.deepEqual(
      metaboxFieldValues(visibleMetaBoxes(boxes, 'page', 'PAGE'), {}, {}),
      {},
    );
    assert.deepEqual(
      metaboxFieldValues(visibleMetaBoxes(boxes, 'post', 'POST'), { rating: '' }, {}),
      { rating: '', accent: '#112233' },
    );
  });
});
