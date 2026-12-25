import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  CORE_HOOKS,
  SENSITIVE_HOOK_PERMISSIONS,
  isCoreHookName,
} from '../src/hooks/hook-catalog';
import {
  intersectAllowedBlockTypes,
  sanitizeFilteredHtml,
  sanitizePluginHtml,
  validateClassList,
} from '../src/blocks/render-hooks';
import { safeRedirectTarget } from '../src/rewrite/redirect-hooks';

const H3_HOOKS = [
  'render_block', 'render_block_data', 'pre_render_block', 'allowed_block_types',
  'block_type.args', 'block_categories', 'body_class', 'post_class',
  'language_attributes', 'wp_body_open', 'assets.enqueue', 'assets.enqueue_admin',
  'assets.enqueue_editor', 'shortcode.render', 'embed.html', 'oembed.data',
  'oembed.providers', 'block.binding_value',
  'design.theme_data', 'design.user_data', 'theme.setup', 'customizer.saved',
  'customizer.register', 'theme.header', 'theme.footer', 'theme.sidebar',
  'theme.template_part', 'template.not_found', 'template.404', 'template.hierarchy',
  'theme.switched', 'themes.allowed', 'theme.preview_started',
  'post_type.registered', 'post_type.deleted', 'taxonomy.registered',
  'taxonomy.deleted', 'content.terms_set', 'request.query_vars', 'query_vars',
  'rewrite_rules', 'rewrite.rules_generated', 'redirect.canonical',
  'redirect.allowed_hosts', 'redirect', 'request.resolved', 'request.parse',
  'request.not_found', 'response.status', 'response.headers', 'date_link',
];

function sourceTree(dir: string): string {
  let out = '';
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out += sourceTree(path);
    else if (entry.endsWith('.ts') && entry !== 'hook-catalog.ts') out += readFileSync(path, 'utf8');
  }
  return out;
}

describe('hooks H3 catalog', () => {
  it('every H3 hook is catalogued, permissioned, documented, in SDK, and emitted', () => {
    assert.equal(H3_HOOKS.length, 51);
    const catalog = new Map(CORE_HOOKS.map((hook) => [hook.name, hook]));
    const src = sourceTree(join(__dirname, '..', 'src'));
    const docs = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'hooks.md'), 'utf8');
    const sdk = readFileSync(
      join(__dirname, '..', '..', '..', 'packages', 'plugin-sdk', 'src', 'index.ts'),
      'utf8',
    );
    for (const name of H3_HOOKS) {
      assert.ok(catalog.has(name), `${name} missing from catalog`);
      assert.ok(SENSITIVE_HOOK_PERMISSIONS[name], `${name} missing sensitive permission`);
      assert.ok(isCoreHookName(name), `${name} not core-owned (spoofable)`);
      assert.ok(docs.includes(`\`${name}\``), `${name} missing from docs/hooks.md`);
      assert.ok(sdk.includes(`'${name}'`), `${name} missing from plugin-sdk`);
      assert.ok(
        src.includes(`doAction('${name}'`) ||
          src.includes(`applyFilters('${name}'`) ||
          src.includes(`'${name}'`) ||
          (name.startsWith('theme.') && src.includes('doAction(`theme.${')),
        `${name} has no emit site`,
      );
    }
  });

  it('rendering filters are sanitized after; unchanged core HTML passes verbatim', () => {
    const core = '<p style="color:red">hi</p>';
    assert.equal(sanitizeFilteredHtml(core, core), core);
    const changed = sanitizeFilteredHtml(core, '<p onclick="x()">hi</p><script>alert(1)</script>');
    assert.ok(!changed.includes('onclick') && !changed.includes('<script'));
    assert.ok(!sanitizePluginHtml('<iframe src="https://evil.example"></iframe>').includes('iframe'));
  });

  it('class lists and allowed block types cannot be widened', () => {
    assert.deepEqual(validateClassList(['ok-class', 'bad class', '<x>'], ['fallback']), ['ok-class', 'bad', 'class']);
    assert.deepEqual(validateClassList('nope', ['fallback']), ['fallback']);
    assert.deepEqual(
      intersectAllowedBlockTypes(['paragraph', 'evil/block'], ['paragraph', 'heading']),
      ['paragraph'],
    );
  });

  it('redirect targets stay internal or on allowed hosts', () => {
    assert.equal(safeRedirectTarget('/new-path', []), '/new-path');
    assert.equal(safeRedirectTarget('https://evil.example/x', []), null);
    assert.equal(safeRedirectTarget('//evil.example/x', []), null);
    assert.equal(safeRedirectTarget('javascript:alert(1)', []), null);
  });
});
