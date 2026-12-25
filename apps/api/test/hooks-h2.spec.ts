import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  CORE_HOOKS,
  EXCLUDED_PLUGIN_HOOKS,
  SENSITIVE_HOOK_PERMISSIONS,
  isCoreHookName,
} from '../src/hooks/hook-catalog';
import { hookDenied, mergeHookErrors, safeRedirectPath } from '../src/auth/user-hooks';
import { validateMenuLinkAttrs } from '../src/menus/menu-hooks';

const H2_HOOKS = [
  'avatar.url', 'avatar.defaults', 'user.role_changed', 'user.password_reset',
  'user.password_reset_requested', 'allow_password_reset', 'registration.errors',
  'user.before_register', 'user.profile_errors', 'user.email_change_notice',
  'user.welcome_email', 'login_redirect', 'logout_redirect', 'login_message',
  'map_meta_cap', 'role_has_cap', 'editable_roles',
  'user.meta_added', 'user.meta_updated', 'user.meta_deleted',
  'the_author', 'author_description', 'author_link',
  'user.activated', 'user.added_to_site', 'user.invited',
  'media.before_upload', 'upload_mimes', 'upload_size_limit',
  'media.metadata_generated', 'media.image_sizes', 'media.image_size_names',
  'media.url', 'media.image_src', 'media.srcset', 'content.img_tag',
  'media.insert_html', 'media.fields_save', 'media.exif_read',
  'media.big_image_threshold', 'media.before_transform', 'media.transformed',
  'term.before_create', 'term_link', 'category_link', 'tag_link',
  'archive_title', 'archive_description', 'term_description',
  'term.meta_added', 'term.meta_updated', 'term.meta_deleted',
  'content.terms', 'terms.list',
  'menu.items', 'menu.item_title', 'menu.item_link_attrs', 'menu.item_saved',
  'widget_area.registered', 'widget.params', 'widget_title', 'widget.content',
  'widget_areas',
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

describe('hooks H2 catalog', () => {
  it('every H2 hook is catalogued, documented, and emitted', () => {
    const catalog = new Map(CORE_HOOKS.map((hook) => [hook.name, hook]));
    const src = sourceTree(join(__dirname, '..', 'src'));
    const docs = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'hooks.md'), 'utf8');
    for (const name of H2_HOOKS) {
      assert.ok(catalog.has(name), `${name} missing from catalog`);
      assert.ok(docs.includes(`\`${name}\``), `${name} missing from docs/hooks.md`);
      assert.ok(
        src.includes(`doAction('${name}'`) ||
          src.includes(`applyFilters('${name}'`) ||
          src.includes(`'${name}'`),
        `${name} has no emit site`,
      );
      assert.ok(isCoreHookName(name), `${name} must be core-owned (anti-spoof)`);
    }
  });

  it('sensitive H2 hooks are permission-gated; public/excluded ones are not', () => {
    for (const name of H2_HOOKS) {
      if (name === 'login_message' || EXCLUDED_PLUGIN_HOOKS.has(name)) {
        assert.equal(SENSITIVE_HOOK_PERMISSIONS[name], undefined, `${name} must not need a permission`);
      } else {
        assert.ok(SENSITIVE_HOOK_PERMISSIONS[name], `${name} missing permission`);
      }
    }
    assert.equal(SENSITIVE_HOOK_PERMISSIONS['user.welcome_email'], 'hooks:mail');
    assert.equal(SENSITIVE_HOOK_PERMISSIONS['upload_mimes'], 'media');
    assert.equal(SENSITIVE_HOOK_PERMISSIONS['upload_size_limit'], 'media');
    assert.equal(SENSITIVE_HOOK_PERMISSIONS['allow_password_reset'], 'users:read');
  });

  it('map_meta_cap and role_has_cap are excluded from plugins like user_has_cap', () => {
    assert.ok(EXCLUDED_PLUGIN_HOOKS.has('map_meta_cap'));
    assert.ok(EXCLUDED_PLUGIN_HOOKS.has('role_has_cap'));
    assert.ok(EXCLUDED_PLUGIN_HOOKS.has('user_has_cap'));
    assert.ok(EXCLUDED_PLUGIN_HOOKS.has('authenticate'));
  });

  it('plugin-sdk exports H2 hook name types', () => {
    const sdk = readFileSync(
      join(__dirname, '..', '..', '..', 'packages', 'plugin-sdk', 'src', 'index.ts'),
      'utf8',
    );
    for (const name of H2_HOOKS) {
      if (name === 'map_meta_cap' || name === 'role_has_cap') continue;
      assert.ok(sdk.includes(`'${name}'`), `${name} missing from plugin-sdk types`);
    }
  });
});

describe('hooks H2 safety helpers', () => {
  it('deny-only check: only explicit false denies', () => {
    assert.equal(hookDenied(false), true);
    assert.equal(hookDenied({ allow: false }), true);
    assert.equal(hookDenied(true), false);
    assert.equal(hookDenied(undefined), false);
    assert.equal(hookDenied('yes'), false);
  });

  it('error filters can add errors but never remove core errors', () => {
    assert.deepEqual(mergeHookErrors(['core'], []), ['core']);
    assert.deepEqual(mergeHookErrors(['core'], ['plugin']), ['core', 'plugin']);
    assert.deepEqual(mergeHookErrors([], 'garbage'), []);
  });

  it('redirect filter result must stay on-origin', () => {
    assert.equal(safeRedirectPath('/dashboard', '/admin'), '/dashboard');
    assert.equal(safeRedirectPath('https://evil.example/x', '/admin'), '/admin');
    assert.equal(safeRedirectPath('//evil.example/x', '/admin'), '/admin');
    assert.equal(safeRedirectPath('/\\evil.example', '/admin'), '/admin');
    assert.equal(safeRedirectPath(42, '/admin'), '/admin');
  });

  it('menu link attrs are allowlisted and validated', () => {
    const attrs = validateMenuLinkAttrs({
      class: 'btn primary',
      onclick: 'alert(1)',
      target: '_blank',
      rel: 'noopener evil-token',
      href: 'javascript:alert(1)',
      title: 'ok',
    });
    assert.equal(attrs.class, 'btn primary');
    assert.equal(attrs.onclick, undefined);
    assert.equal(attrs.target, '_blank');
    assert.ok(!String(attrs.rel ?? '').includes('evil-token'));
    assert.equal(attrs.href, undefined);
  });
});
