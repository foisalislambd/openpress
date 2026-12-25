import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCollectionSchema } from '../src/extensions/collections';
import { PLUGIN_PERMISSIONS } from '../src/extensions/plugin-manifest';
import { mergeThemeManifest } from '../src/extensions/theme-merge';
import { themeSettingError, validateThemeManifest } from '../src/extensions/themes.service';

/**
 * The public SDKs are types-only mirrors of API contracts. These tests fail
 * when the mirror drifts: permissions, collection field types, manifest
 * fields, and theme customizer settings. SDK sources are monorepo files; a
 * scaffolded project may not carry them, so source reads are guarded (the
 * monorepo CI check job always runs them).
 */
const repoRoot = join(__dirname, '..', '..', '..');
const pluginSdkSource = join(repoRoot, 'packages', 'plugin-sdk', 'src', 'index.ts');
const themeSdkSource = join(repoRoot, 'packages', 'theme-sdk', 'src', 'index.ts');

function readIfPresent(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function stringList(source: string, marker: string): string[] {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `marker ${marker} not found`);
  const end = source.indexOf('] as const', start);
  assert.notEqual(end, -1, `list after ${marker} not terminated`);
  return [...source.slice(start, end).matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

describe('plugin SDK sync', () => {
  it('PLUGIN_PERMISSIONS matches the API list exactly', () => {
    const source = readIfPresent(pluginSdkSource);
    if (!source) return;
    assert.deepEqual(stringList(source, 'export const PLUGIN_PERMISSIONS'), [...PLUGIN_PERMISSIONS]);
  });

  it('manifest type has allowedPorts and no mustUse', () => {
    const source = readIfPresent(pluginSdkSource);
    if (!source) return;
    assert.match(source, /allowedPorts\?: number\[\]/);
    assert.doesNotMatch(source, /mustUse\?:/);
  });

  it('collection field types match the API parser', () => {
    const source = readIfPresent(pluginSdkSource);
    if (source) {
      const match = /export type FieldType =([^;]+);/.exec(source);
      assert.ok(match, 'FieldType not found in plugin SDK');
      const sdkTypes = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
      assert.deepEqual(sdkTypes, ['boolean', 'date', 'json', 'number', 'relation', 'string', 'text']);
      assert.match(source, /unique\?: boolean/);
      assert.match(source, /collection\?: string/);
    }
    const schema = parseCollectionSchema({
      name: 'books',
      fields: {
        isbn: { type: 'string', required: true, unique: true },
        publishedOn: { type: 'date' },
        meta: { type: 'json' },
        author: { type: 'relation', collection: 'authors' },
      },
    });
    assert.equal(schema.fields.isbn.unique, true);
    assert.equal(schema.fields.author.collection, 'authors');
  });
});

describe('theme settings AdminField sync', () => {
  const base = { id: 'harbor', name: 'Harbor', version: '1.0.0', engine: 'runtime-v1', tokens: {} };

  it('accepts rich AdminField settings', () => {
    const settings = [
      { key: 'tagline', type: 'text', label: 'Tagline', default: 'Notes', placeholder: 'Tagline', help: 'Shown in header' },
      { key: 'show-sidebar', type: 'checkbox', label: 'Show sidebar', default: true },
      {
        key: 'layout',
        type: 'select',
        label: 'Layout',
        default: 'cards',
        options: [{ value: 'cards', label: 'Cards' }, 'list'],
      },
      { key: 'perPage', type: 'number', label: 'Per page', default: 10, min: 1, max: 50, step: 1 },
      { key: 'accent', type: 'color', label: 'Accent', default: '#0f766e' },
      { key: 'hero', type: 'media', label: 'Hero image' },
      { key: 'customCss', type: 'code', label: 'CSS', default: '.a {\n  color: red;\n}' },
      { key: 'legacy', type: 'string', label: 'Legacy', default: 'x' },
      { key: 'legacyFlag', type: 'boolean', label: 'Legacy flag', default: 'true' },
    ];
    assert.equal(validateThemeManifest({ ...base, settings }), null);
  });

  it('rejects invalid settings', () => {
    const bad: unknown[] = [
      { key: 'x', type: 'wysiwyg' },
      { key: 'x', type: 'select', options: [{ value: 'a' }] },
      { key: 'x', type: 'select', options: [{ value: 'a', label: 'A', extra: 1 }] },
      { key: 'x', type: 'number', min: 10, max: 1 },
      { key: 'x', type: 'number', min: '1' },
      { key: 'x', onclick: 'alert(1)' },
      { key: 'bad key!', type: 'text' },
      { key: 'x', type: 'text', default: { nested: true } },
      { key: 'x', type: 'text', default: 'a'.repeat(5001) },
      { key: 'x', type: 'text', label: 'a'.repeat(121) },
      'not-an-object',
    ];
    for (const setting of bad) {
      assert.notEqual(themeSettingError(setting), null, JSON.stringify(setting));
      assert.notEqual(validateThemeManifest({ ...base, settings: [setting] }), null);
    }
    assert.match(
      validateThemeManifest({
        ...base,
        settings: [
          { key: 'dup', type: 'text' },
          { key: 'dup', type: 'text' },
        ],
      }) ?? '',
      /unique/,
    );
  });

  it('rich settings survive child-theme merge sanitization', () => {
    const merged = mergeThemeManifest(
      {
        id: 'child',
        settings: [
          {
            key: 'layout',
            type: 'select',
            label: 'Layout',
            default: 'cards',
            options: [{ value: 'cards', label: 'Cards' }],
            help: 'Pick one',
          },
          { key: 'perPage', type: 'number', default: 10, min: 1, max: 50, step: 1 },
        ],
      },
      { id: 'parent', settings: [{ key: 'tagline', type: 'text', default: 'Hi' }] },
    );
    assert.deepEqual(merged.settings, [
      { key: 'tagline', type: 'text', default: 'Hi' },
      {
        key: 'layout',
        type: 'select',
        label: 'Layout',
        help: 'Pick one',
        options: [{ value: 'cards', label: 'Cards' }],
        default: 'cards',
      },
      { key: 'perPage', type: 'number', min: 1, max: 50, step: 1, default: 10 },
    ]);
  });

  it('theme SDK ThemeSetting mirrors the validated shape', () => {
    const source = readIfPresent(themeSdkSource);
    if (!source) return;
    assert.match(source, /default\?: string \| number \| boolean/);
    for (const type of ['text', 'textarea', 'select', 'checkbox', 'number', 'url', 'email', 'color', 'media', 'code']) {
      assert.ok(source.includes(`'${type}'`), `theme SDK missing AdminField type ${type}`);
    }
  });
});
