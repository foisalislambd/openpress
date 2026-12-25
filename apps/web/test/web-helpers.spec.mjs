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
