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
import { PLUGIN_PERMISSIONS } from '../src/extensions/plugin-manifest';
import { isSecretSettingKey } from '../src/settings/settings-hooks';
import { intersectAllowedHosts, intersectOembedProviders, restAuthErrors } from '../src/hooks/http-hooks';

/** Hooks wave H4: settings/mail/cron/REST/search/feeds/sitemap/oEmbed/theme/plugin/site/privacy/i18n/ops. */
const H4_HOOKS = [
  'settings.before_update', 'settings.value', 'settings.default', 'siteinfo', 'siteinfo_url',
  'home_url', 'site_url', 'admin_url', 'customizer.saved', 'customizer.register',
  'customizer.changeset_applied',
  'mail.failed', 'mail.sent', 'mail.from', 'mail.from_name', 'mail.content_type', 'mail.transport',
  'cron.before_schedule', 'cron.scheduled', 'cron.before_unschedule', 'cron.unscheduled', 'cron.tick',
  'maintenance.active', 'shutdown', 'wp_loaded', 'admin_init',
  'rest.routes_register', 'rest.before_dispatch', 'rest.auth_errors', 'rest.prepare_comment',
  'rest.prepare_user', 'rest.prepare_media', 'rest.prepare_taxonomy', 'rest.comment_inserted',
  'request.query_vars', 'query_vars', 'rewrite_rules', 'redirect.canonical',
  'redirect.allowed_hosts', 'redirect', 'rewrite.rules_generated', 'request.not_found',
  'request.resolved', 'request.parse', 'response.headers', 'response.status',
  'feed.rendered', 'feed.head', 'feed.content_type', 'sitemap.init', 'sitemap.query', 'robots_txt',
  'oembed.data', 'oembed.providers', 'embed.html', 'date_link',
  'theme.setup', 'theme.switched', 'theme.header', 'theme.footer', 'theme.sidebar',
  'themes.allowed', 'theme.preview_started', 'theme.preview_stopped', 'theme.template_part',
  'extension.updated', 'updates.auto_complete', 'updates.before_auto', 'updates.plugins',
  'updates.themes', 'updates.core', 'import.started', 'import.finished', 'export.generated',
  'site.created', 'site.deleted', 'site.archived', 'site.spam_flagged', 'site.signup_finished',
  'site.initialized',
  'privacy.export_created', 'privacy.erased', 'privacy.request_confirmed',
  'privacy.exporters', 'privacy.erasers',
  'locale', 'locale.determine', 'locale.switched', 'i18n.textdomain_loaded', 'i18n.string',
  'i18n.plural',
  'media.trashed', 'media.restored', 'media.original_restored',
];

function sourceTree(dir: string): string {
  let out = '';
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out += sourceTree(full);
    else if (full.endsWith('.ts') && !full.endsWith('hook-catalog.ts')) out += readFileSync(full, 'utf8');
  }
  return out;
}

describe('hooks H4 catalog/docs/sdk/emit', () => {
  const catalog = new Map(CORE_HOOKS.map((h) => [h.name, h]));
  const docs = readFileSync(join(__dirname, '../../../docs/hooks.md'), 'utf8');
  const sdk = readFileSync(join(__dirname, '../../../packages/plugin-sdk/src/index.ts'), 'utf8');
  const src = sourceTree(join(__dirname, '../src'));

  it('every H4 hook is catalogued, documented, in the SDK, and emitted', () => {
    for (const name of H4_HOOKS) {
      assert.ok(catalog.has(name), `${name} missing from catalog`);
      assert.ok(docs.includes(`\`${name}\``), `${name} missing from docs/hooks.md`);
      if (!EXCLUDED_PLUGIN_HOOKS.has(name)) assert.ok(sdk.includes(`'${name}'`), `${name} missing from plugin-sdk`);
      assert.ok(
        src.includes(`'${name}'`) || src.includes(`\`${name}\``) || name.startsWith('theme.'),
        `${name} has no emit site`,
      );
      assert.ok(isCoreHookName(name), `${name} not core-owned (spoofable)`);
    }
  });

  it('sensitive H4 hooks require a real manifest permission', () => {
    for (const name of H4_HOOKS) {
      const perm = SENSITIVE_HOOK_PERMISSIONS[name];
      if (perm) assert.ok((PLUGIN_PERMISSIONS as readonly string[]).includes(perm), `${name} -> unknown permission ${perm}`);
    }
  });

  it('rest.auth_errors is excluded for plugins (deny-only, lockout risk)', () => {
    assert.ok(EXCLUDED_PLUGIN_HOOKS.has('rest.auth_errors'));
    // Deny-only semantics in the helper: core error can never be cleared.
    const core = { code: 'x', message: 'core-error' };
    assert.equal(restAuthErrors(core, null).error, core);
    assert.equal(restAuthErrors(core, { error: null }).error, core);
    assert.equal(restAuthErrors(null, 'plugin-error').error?.message, 'plugin-error');
    assert.equal(restAuthErrors(null, null).error, null);
  });

  it('settings.value never sees secret-looking keys', () => {
    for (const key of ['smtpPassword', 'apiKey', 'jwtSecret', 'adminEmail', 'webhookSecret']) {
      assert.equal(isSecretSettingKey(key), true, key);
    }
    assert.equal(isSecretSettingKey('siteTitle'), false);
  });

  it('allowed hosts / oEmbed providers intersect the hard allowlist', () => {
    assert.deepEqual(intersectAllowedHosts(['example.com'], ['evil.example']), []);
    const providers = intersectOembedProviders(
      [{ name: 'YouTube', url: 'https://www.youtube.com/oembed' }] as never,
      [{ name: 'Evil', url: 'https://evil.example/oembed' }] as never,
    );
    assert.deepEqual(providers, []);
  });
});
