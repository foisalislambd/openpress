import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expandShortcodes } from '../src/extensions/extension-registry';
import { validatePluginManifest, versionSatisfies } from '../src/extensions/plugin-manifest';

describe('plugin manifest', () => {
  it('accepts a compatible manifest and rejects unknown permissions', () => {
    assert.equal(versionSatisfies('>=0.1.0', '0.1.0'), true);
    assert.equal(versionSatisfies('^0.1.0', '0.9.0'), true);
    assert.equal(versionSatisfies('^0.1.0', '1.0.0'), false);
    assert.equal(versionSatisfies('0.1.0', '0.1.1'), false);
    validatePluginManifest({
      id: 'hello-logger',
      name: 'Hello',
      version: '1.0.0',
      main: 'index.js',
      requires: { openpress: '>=0.1.0' },
      permissions: ['settings', 'admin_menu'],
    });
    assert.throws(
      () =>
        validatePluginManifest({
          id: 'hello-logger',
          name: 'Hello',
          version: '1.0.0',
          main: 'index.js',
          permissions: ['shell' as 'settings'],
        }),
      /Unknown plugin permission/,
    );
    assert.throws(
      () =>
        validatePluginManifest({
          id: 'hello-logger',
          name: 'Hello',
          version: '1.0.0',
          main: 'index.js',
          requires: { openpress: '>=9.0.0' },
        }),
      /requires OpenPress/,
    );
  });
});

describe('shortcodes', () => {
  it('expands built-in shortcodes', () => {
    assert.equal(expandShortcodes('[year]', () => '2026'), '2026');
  });
});
