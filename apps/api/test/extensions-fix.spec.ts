import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isPluginFilePath, isPluginPath, readBridgeCall } from '../src/extensions/isolated-app';
import { compareVersions, hashPackageFiles, verifyPackageHash } from '../src/extensions/package-signature';
import {
  assertPluginCallAllowed,
  pluginRegistrationPermission,
  rewritePatternError,
  sensitiveHookPermission,
} from '../src/extensions/plugin-calls';
import { validatePluginManifest } from '../src/extensions/plugin-manifest';
import {
  manifestsDeepEqual,
  sortPluginHistoryNewestFirst,
  validatePluginZipEntries,
} from '../src/extensions/plugin-package';
import { validateThemeZipEntries } from '../src/extensions/themes.service';
import { blocksFromEncoded, mapCommentStatus, mapStatus } from '../src/feeds/wxr';
import { isPublicIp } from '../src/security/outbound-url';
import {
  escapeHtml,
  renderThemeTemplate,
  sanitizeThemeHtml,
} from '../../../packages/theme-sdk/src/templates.ts';

const noPerms = { id: 'hello', permissions: [] as never[] };

describe('C1 parent-side RPC permission enforcement', () => {
  it('denies raw-RPC host calls for a zero-permission plugin', () => {
    for (const method of [
      'users.list',
      'users.get',
      'comments.list',
      'comments.moderate',
      'content.query',
      'content.types',
      'data.insert',
      'cron.schedule',
      'transient.get',
      'transient.set',
      'http.fetch',
      'email.send',
    ]) {
      assert.throws(() => assertPluginCallAllowed(noPerms, method, [{}]), /has not declared/, method);
    }
    // content.meta write form needs content:write, not just read.
    assert.throws(
      () => assertPluginCallAllowed({ id: 'hello', permissions: ['content:read'] as never[] }, 'content.meta', ['id', 'k', 'v']),
      /content:write/,
    );
  });

  it('refuses unknown methods and core-hook spoofing, allows own hooks', () => {
    assert.throws(() => assertPluginCallAllowed(noPerms, 'db.query', []), /Unknown plugin call/);
    assert.throws(
      () => assertPluginCallAllowed(noPerms, 'hooks.doAction', ['content.published', {}]),
      /may not fire|own namespace/,
    );
    assert.throws(
      () => assertPluginCallAllowed(noPerms, 'hooks.doAction', ['other-plugin.event', {}]),
      /own namespace/,
    );
    assertPluginCallAllowed(noPerms, 'hooks.doAction', ['hello.event', {}]);
    assertPluginCallAllowed(
      { id: 'hello', permissions: ['users:read'] as never[] },
      'users.list',
      [{}],
    );
  });
});

describe('C5/H3 registration and sensitive-hook gating', () => {
  it('maps every privileged registration kind to a permission', () => {
    assert.equal(pluginRegistrationPermission('asset'), 'assets');
    assert.equal(pluginRegistrationPermission('rest'), 'rest');
    assert.equal(pluginRegistrationPermission('page'), 'admin_menu');
    assert.equal(pluginRegistrationPermission('collection'), 'data');
    assert.equal(pluginRegistrationPermission('rewrite'), 'rest');
    assert.equal(pluginRegistrationPermission('capability'), 'settings');
    assert.equal(pluginRegistrationPermission('nonsense-kind'), undefined);
  });

  it('excludes auth hooks and gates mail/assistant hooks', () => {
    assert.equal(sensitiveHookPermission('authenticate'), undefined);
    assert.equal(sensitiveHookPermission('user_has_cap'), undefined);
    assert.equal(sensitiveHookPermission('wp_mail'), 'hooks:mail');
    assert.equal(sensitiveHookPermission('assistant.complete'), 'hooks:assistant');
  });

  it('rejects ReDoS rewrite patterns', () => {
    assert.ok(rewritePatternError('^/(a+)+$'));
    assert.equal(rewritePatternError('^/books/([^/]+)$'), null);
  });
});

describe('C2 API-side plugin path validation', () => {
  it('rejects encoded traversal and separators', () => {
    for (const path of ['/%2e%2e/%2e%2e/users/1', '/..%2fusers', '//evil', '/a\\b', '/a?b', '/a#b']) {
      assert.equal(isPluginPath(path), false, path);
      assert.equal(
        readBridgeCall({ type: 'openpress:call', id: '1', method: 'DELETE', path }),
        null,
        path,
      );
    }
    assert.equal(isPluginPath('/items/42'), true);
  });

  it('accepts bundle filenames but never traversal (app screens, block editors)', () => {
    // Regression: the strict REST validator rejected the dot in
    // `/admin/inbox.html`, silently dropping every app screen and block
    // editor at registration (e2e extension-platform iframe never rendered).
    assert.equal(isPluginFilePath('/admin/inbox.html'), true);
    assert.equal(isPluginFilePath('/editor/note.html'), true);
    assert.equal(isPluginFilePath('/app.js'), true);
    for (const path of [
      '/../secret.html',
      '/admin/../../secret.html',
      '/admin/./inbox.html',
      '/admin//inbox.html',
      '/%2e%2e/secret.html',
      '/admin/inbox.html%00.js',
      '/admin/.hidden.html',
      '/admin/inbox',
      '/admin/inbox.php',
      'admin/inbox.html',
      '/admin/inbox.html?x=1',
    ]) {
      assert.equal(isPluginFilePath(path), false, path);
    }
    // REST paths stay dot-free strict.
    assert.equal(isPluginPath('/admin/inbox.html'), false);
  });
});

describe('C3/H1 zip duplicate entries and bombs', () => {
  const entry = (entryName: string, size = 10, compressedSize = 10) => ({
    entryName,
    header: { size, compressedSize },
  });

  it('rejects duplicate plugin manifest entries', () => {
    assert.match(
      validatePluginZipEntries([entry('plugin.json'), entry('index.js'), entry('plugin.json')]) ?? '',
      /duplicate/i,
    );
    assert.match(
      validatePluginZipEntries([entry('Plugin.JSON'), entry('plugin.json')]) ?? '',
      /duplicate/i,
    );
    assert.equal(validatePluginZipEntries([entry('plugin.json'), entry('index.js')]), null);
  });

  it('caps entry count, total size and compression ratio', () => {
    assert.match(
      validatePluginZipEntries(Array.from({ length: 2001 }, (_, i) => entry(`f${i}.js`))) ?? '',
      /too many/i,
    );
    assert.match(
      validatePluginZipEntries([entry('plugin.json'), entry('big.js', 21 * 1024 * 1024, 21 * 1024 * 1024)]) ?? '',
      /too large|size/i,
    );
    assert.match(
      validatePluginZipEntries([entry('plugin.json'), entry('bomb.js', 50 * 1024 * 1024, 1000)]) ?? '',
      /ratio|too large|size/i,
    );
  });

  it('rejects duplicate theme entries and zip-supplied package.json', () => {
    const themeEntry = (entryName: string) => ({
      entryName,
      isDirectory: false,
      size: 10,
      compressedSize: 10,
    });
    assert.ok(validateThemeZipEntries([themeEntry('theme.json'), themeEntry('theme.json')]));
    assert.ok(validateThemeZipEntries([themeEntry('theme.json'), themeEntry('package.json')]));
    assert.equal(
      validateThemeZipEntries([themeEntry('theme.json'), themeEntry('templates/index.html')]),
      null,
    );
  });

  it('reviewed manifest must deep-equal installed manifest', () => {
    assert.equal(manifestsDeepEqual({ id: 'a', permissions: [] }, { permissions: [], id: 'a' }), true);
    assert.equal(
      manifestsDeepEqual({ id: 'a', permissions: [] }, { id: 'a', permissions: ['users:read'] }),
      false,
    );
  });
});

describe('H2 SSRF IPv6 specials', () => {
  it('blocks mapped/NAT64/6to4/Teredo/documentation forms of private IPv4', () => {
    for (const ip of [
      '::ffff:7f00:1', // 127.0.0.1 hex form
      '::ffff:127.0.0.1',
      '::ffff:a9fe:a9fe', // 169.254.169.254
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::a9fe:a9fe',
      '2002:7f00:1::',
      '2001::7f00:1',
      '2001:db8::1',
      '100::1',
      '::1',
      'fe80::1',
      'fd00::1',
      '10.0.0.1',
      '169.254.169.254',
    ]) {
      assert.equal(isPublicIp(ip), false, ip);
    }
    assert.equal(isPublicIp('8.8.8.8'), true);
    assert.equal(isPublicIp('2606:4700:4700::1111'), true);
  });
});

describe('H5/04-M1 template sanitizer', () => {
  it('strips slash-separated and entity-encoded payloads', () => {
    const payloads = [
      '<img src="x"/onerror="alert(1)">',
      '<details/open/ontoggle=alert(1)>x</details>',
      '<svg/onload=alert(1)></svg>',
      '<a href="&#106;avascript:alert(1)">x</a>',
      '<a href="javas&Tab;cript:alert(1)">x</a>',
      '<form><input type="submit" formaction="javascript:alert(1)"></form>',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      '<script>alert(1)</script><p>ok</p>',
    ];
    for (const payload of payloads) {
      const out = sanitizeThemeHtml(payload);
      assert.doesNotMatch(out, /on\w+\s*=|javascript:|<script|<svg|<form|<meta|<base/i, payload);
    }
    assert.match(sanitizeThemeHtml('<p>ok</p>'), /<p>ok<\/p>/);
    assert.match(
      sanitizeThemeHtml('<a href="https://example.com">x</a>'),
      /href="https:\/\/example\.com"/,
    );
  });

  it('placeholder values cannot break out of attributes', () => {
    const out = renderThemeTemplate("<h1 title='{{title}}'>{{title}}</h1>", {
      title: "' onmouseover='alert(1)",
    } as never);
    // The payload stays inside the title value / text; no event attribute is created.
    assert.match(out, /^<h1 title="&#39; onmouseover=&#39;alert\(1\)">/);
    assert.equal(escapeHtml(`<a href='x' title="y">\``), '&lt;a href=&#39;x&#39; title=&quot;y&quot;&gt;&#96;');
  });
});

describe('06-C1/H6 WXR content and mapping fidelity', () => {
  it('preserves HTML structure and links instead of flattening', () => {
    const blocks = blocksFromEncoded(
      '<h2>Head</h2><p>See <a href="https://example.com">link</a> and <strong>bold</strong>.</p><ul><li>One</li><li>Two</li></ul>',
    ) as Array<Record<string, unknown>>;
    const json = JSON.stringify(blocks);
    assert.match(json, /heading/);
    assert.match(json, /https:\/\/example\.com/);
    assert.match(json, /One/);
    assert.ok(blocks.length >= 3);
  });

  it('does not truncate long posts at 10k characters', () => {
    const long = `<p>${'word '.repeat(6000)}</p>`;
    const json = JSON.stringify(blocksFromEncoded(long));
    assert.ok(json.length > 20000, `expected preserved body, got ${json.length}`);
  });

  it('private+password never publishes; spam/trash comments keep status', () => {
    assert.deepEqual(mapStatus('private', 'secret'), { status: 'PUBLISHED', visibility: 'PRIVATE' });
    assert.equal(mapStatus('draft', 'secret').status, 'DRAFT');
    assert.equal(mapCommentStatus('spam'), 'SPAM');
    assert.equal(mapCommentStatus('trash'), 'TRASHED');
    assert.equal(mapCommentStatus('1'), 'APPROVED');
    assert.equal(mapCommentStatus('0'), 'PENDING');
  });
});

describe('M1/M2 history order, semver, signature robustness', () => {
  it('sorts history by timestamp, not lexicographically', () => {
    assert.deepEqual(
      sortPluginHistoryNewestFirst(['9.0.0-1000', '10.0.0-2000', '1.0.0-3000']),
      ['1.0.0-3000', '10.0.0-2000', '9.0.0-1000'],
    );
  });

  it('compares prerelease versions and survives malformed signatures', () => {
    assert.ok(compareVersions('1.0.0-beta', '1.0.0') < 0);
    assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
    assert.equal(
      verifyPackageHash('not a pem', 'abc', { version: 1, algorithm: 'ed25519', signature: '!!' } as never),
      false,
    );
    const a = hashPackageFiles([{ path: 'a\nb.js', data: Buffer.from('x') }]);
    const b = hashPackageFiles([
      { path: 'a', data: Buffer.from('x') },
      { path: 'b.js', data: Buffer.from('x') },
    ]);
    assert.notEqual(a, b);
  });
});

describe('L3 manifest validation', () => {
  const base = { id: 'hello', name: 'Hello', version: '1.0.0', main: 'index.js', permissions: [] };
  it('rejects reserved ids and over-broad allowed hosts', () => {
    assert.throws(() => validatePluginManifest({ ...base, id: 'openpress' }));
    assert.throws(() => validatePluginManifest({ ...base, allowedHosts: ['*.com'] }));
    assert.throws(() => validatePluginManifest({ ...base, allowedHosts: ['*'] }));
    validatePluginManifest({ ...base, allowedHosts: ['api.example.com', '*.example.com'] });
  });
});
