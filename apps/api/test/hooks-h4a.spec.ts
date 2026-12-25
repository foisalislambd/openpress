import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { clampCronTickCount, resolveCronScheduleEvent } from '../src/cron/cron.service';
import {
  isValidMailFrom,
  mergeMailTransportConfig,
  normalizeMailContentType,
  redactMailTransportConfig,
  sanitizeMailFromName,
  scrubMailError,
} from '../src/jobs/mail-hooks';
import {
  interpretBeforeUpdate,
  isSecretSettingKey,
  isValidHookUrl,
  isValidSettingValue,
  joinHookUrl,
  resolveHookUrl,
  resolveMaintenanceFilter,
  unwrapSettingHookResult,
} from '../src/settings/settings-hooks';

const H4A_HOOKS = [
  'settings.before_update',
  'settings.value',
  'settings.default',
  'siteinfo',
  'siteinfo_url',
  'home_url',
  'site_url',
  'admin_url',
  'customizer.saved',
  'customizer.register',
  'mail.failed',
  'mail.sent',
  'mail.from',
  'mail.from_name',
  'mail.content_type',
  'mail.transport',
  'cron.before_schedule',
  'cron.scheduled',
  'cron.before_unschedule',
  'cron.unscheduled',
  'cron.tick',
  'maintenance.active',
  'shutdown',
  'wp_loaded',
  'admin_init',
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

describe('hooks H4A emit sites', () => {
  it('every H4A hook has a real emit site', () => {
    const src = sourceTree(join(__dirname, '..', 'src'));
    for (const name of H4A_HOOKS) {
      assert.ok(
        src.includes(`doAction('${name}'`) ||
          src.includes(`applyFilters('${name}'`) ||
          src.includes(`applyFilters<unknown>('${name}'`),
        `${name} has no emit site`,
      );
    }
  });
});

describe('settings secret keys', () => {
  it('backup redaction list keys are secret', () => {
    for (const key of [
      'smtpPasswordEnc',
      'apiKey',
      'api-key',
      'webhookSecret',
      'authToken',
      'privateKey',
      'dbCredential',
    ]) {
      assert.equal(isSecretSettingKey(key), true, key);
    }
  });

  it('private settings keys are secret even without a scary name', () => {
    for (const key of ['adminEmail', 'smtpHost', 'smtpUser', 'require2faRoles', 'debugMode']) {
      assert.equal(isSecretSettingKey(key), true, key);
    }
  });

  it('ordinary keys are not secret', () => {
    for (const key of ['siteTitle', 'postsPerPage', 'maintenanceMode', 'themeMods', 'siteUrl']) {
      assert.equal(isSecretSettingKey(key), false, key);
    }
  });
});

describe('settings.before_update interpretation', () => {
  it('bare false vetoes', () => {
    assert.deepEqual(interpretBeforeUpdate(false, 'allowComments'), {
      vetoed: true,
      value: undefined,
    });
  });

  it('payload form can set a boolean to false without vetoing', () => {
    assert.deepEqual(
      interpretBeforeUpdate({ key: 'allowComments', value: false }, 'allowComments'),
      { vetoed: false, value: false },
    );
  });

  it('raw replacement passes through; foreign-key objects are not unwrapped', () => {
    assert.deepEqual(interpretBeforeUpdate('New title', 'siteTitle'), {
      vetoed: false,
      value: 'New title',
    });
    const mods = { key: 'other', value: 1 };
    assert.equal(unwrapSettingHookResult(mods, 'themeMods').value, mods);
    const legit = { value: 'x' };
    assert.equal(unwrapSettingHookResult(legit, 'themeMods').value, legit);
  });
});

describe('settings value validation', () => {
  it('keeps the core kind', () => {
    assert.equal(isValidSettingValue('siteTitle', 'A', 'B'), true);
    assert.equal(isValidSettingValue('siteTitle', 'A', 42), false);
    assert.equal(isValidSettingValue('postsPerPage', 10, 20), true);
    assert.equal(isValidSettingValue('postsPerPage', 10, Number.NaN), false);
    assert.equal(isValidSettingValue('allowComments', true, false), true);
    assert.equal(isValidSettingValue('languages', ['en'], ['en', 'bn']), true);
    assert.equal(isValidSettingValue('languages', ['en'], 'en'), false);
    assert.equal(isValidSettingValue('themeMods', {}, { accent: '#fff' }), true);
    assert.equal(isValidSettingValue('themeMods', {}, []), false);
    assert.equal(isValidSettingValue('homepageId', null, 'page-1'), true);
    assert.equal(isValidSettingValue('homepageId', null, { id: 1 }), false);
    assert.equal(isValidSettingValue('siteTitle', 'A', undefined), false);
  });

  it('siteUrl/homeUrl must stay empty or absolute http(s)', () => {
    assert.equal(isValidSettingValue('siteUrl', '', 'https://example.com'), true);
    assert.equal(isValidSettingValue('siteUrl', '', ''), true);
    assert.equal(isValidSettingValue('siteUrl', '', 'javascript:alert(1)'), false);
    assert.equal(isValidSettingValue('homeUrl', '', '//evil.example'), false);
    assert.equal(isValidSettingValue('homeUrl', '', '/relative'), false);
  });
});

describe('hook URL validation', () => {
  it('accepts http(s) and relative paths', () => {
    assert.equal(isValidHookUrl('https://example.com/x'), true);
    assert.equal(isValidHookUrl('http://example.com'), true);
    assert.equal(isValidHookUrl('/admin/settings'), true);
    assert.equal(isValidHookUrl('relative/path'), true);
  });

  it('rejects dangerous or broken URLs', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html;base64,x',
      '//evil.example/x',
      'https://example.com/" onclick="x',
      '/path with space',
      '',
      42,
      null,
    ]) {
      assert.equal(isValidHookUrl(bad), false, String(bad));
    }
  });

  it('resolveHookUrl falls back to core and accepts payload form', () => {
    assert.equal(resolveHookUrl('https://a.example', 'javascript:x'), 'https://a.example');
    assert.equal(resolveHookUrl('https://a.example', { url: '/home' }), '/home');
    assert.equal(resolveHookUrl('/admin', undefined), '/admin');
  });

  it('joinHookUrl joins with one slash', () => {
    assert.equal(joinHookUrl('https://a.example/', '/admin'), 'https://a.example/admin');
    assert.equal(joinHookUrl('', '/admin'), '/admin');
    assert.equal(joinHookUrl('https://a.example', ''), 'https://a.example');
  });
});

describe('maintenance.active deny-off', () => {
  it('plugin can turn maintenance on', () => {
    assert.deepEqual(resolveMaintenanceFilter(false, 'core', true), {
      active: true,
      message: 'core',
    });
    assert.deepEqual(resolveMaintenanceFilter(false, 'core', { active: true, message: 'soon' }), {
      active: true,
      message: 'soon',
    });
  });

  it('plugin cannot turn off admin-enabled maintenance, but can change the message', () => {
    assert.deepEqual(resolveMaintenanceFilter(true, 'core', false), {
      active: true,
      message: 'core',
    });
    assert.deepEqual(resolveMaintenanceFilter(true, 'core', { active: false, message: 'back soon' }), {
      active: true,
      message: 'back soon',
    });
  });

  it('invalid results keep core', () => {
    assert.deepEqual(resolveMaintenanceFilter(false, 'core', 'yes'), {
      active: false,
      message: 'core',
    });
    assert.deepEqual(resolveMaintenanceFilter(true, 'core', null), {
      active: true,
      message: 'core',
    });
  });
});

describe('mail helpers', () => {
  const core = { host: 'smtp.example.com', port: 587, secure: false, from: 'site@example.com' };

  it('redacted transport config carries no user/password', () => {
    const redacted = redactMailTransportConfig({
      ...core,
      user: 'smtp-user',
      pass: 'smtp-pass',
      auth: { user: 'u', pass: 'p' },
    } as never);
    assert.deepEqual(redacted, core);
    assert.equal(JSON.stringify(redacted).includes('smtp-pass'), false);
    assert.equal(JSON.stringify(redacted).includes('smtp-user'), false);
  });

  it('transport merge only accepts validated non-secret fields', () => {
    const merged = mergeMailTransportConfig(core, {
      host: 'mail.other.example',
      port: 465,
      secure: true,
      from: 'news@example.com',
      password: 'plugin-supplied',
      user: 'plugin-user',
      auth: { user: 'x', pass: 'y' },
    });
    assert.deepEqual(merged, {
      host: 'mail.other.example',
      port: 465,
      secure: true,
      from: 'news@example.com',
    });
    assert.equal('password' in merged, false);
    assert.equal('auth' in merged, false);
  });

  it('transport merge falls back per invalid field and accepts { config }', () => {
    assert.deepEqual(
      mergeMailTransportConfig(core, {
        config: { host: 'bad host!', port: 99999, secure: 'yes', from: 'not-an-email' },
      }),
      core,
    );
    assert.deepEqual(mergeMailTransportConfig(core, 'nope'), core);
    assert.deepEqual(mergeMailTransportConfig(core, null), core);
  });

  it('mail.from validation rejects header injection', () => {
    assert.equal(isValidMailFrom('site@example.com'), true);
    assert.equal(isValidMailFrom('openpress@localhost'), true);
    for (const bad of ['a@b\r\nBcc: x@y.z', 'Name <a@b.c>', 'a@b, c@d.e', 'no-at-sign', '', 7]) {
      assert.equal(isValidMailFrom(bad), false, String(bad));
    }
  });

  it('from_name sanitization and content_type allowlist', () => {
    assert.equal(sanitizeMailFromName('My "Site" <x>'), 'My Site x');
    assert.equal(sanitizeMailFromName(42), null);
    assert.equal(normalizeMailContentType('text'), 'text');
    assert.equal(normalizeMailContentType('HTML'), 'html');
    assert.equal(normalizeMailContentType('text/html'), null);
    assert.equal(normalizeMailContentType('multipart/mixed'), null);
  });

  it('mail.failed error scrubbing removes credentials', () => {
    const scrubbed = scrubMailError(new Error('535 auth failed for hunter2pass'), [
      'hunter2pass',
    ]);
    assert.equal(scrubbed.includes('hunter2pass'), false);
    assert.ok(scrubbed.includes('[redacted]'));
  });
});

describe('cron helpers', () => {
  const core = {
    hook: 'openpress.retention',
    runAt: '2027-01-01T00:00:00.000Z',
    intervalSeconds: 3600,
    args: [] as unknown[],
  };

  it('before_schedule false vetoes', () => {
    assert.equal(resolveCronScheduleEvent(core, false).vetoed, true);
  });

  it('hook name is immutable; valid adjustments apply', () => {
    const resolved = resolveCronScheduleEvent(core, {
      event: {
        hook: 'evil.hook',
        runAt: '2027-06-01T00:00:00.000Z',
        intervalSeconds: 7200,
        args: ['x'],
      },
    });
    assert.equal(resolved.vetoed, false);
    assert.equal(resolved.event.hook, 'openpress.retention');
    assert.equal(resolved.event.runAt, '2027-06-01T00:00:00.000Z');
    assert.equal(resolved.event.intervalSeconds, 7200);
    assert.deepEqual(resolved.event.args, ['x']);
  });

  it('invalid adjustments fall back per field', () => {
    const resolved = resolveCronScheduleEvent(core, {
      runAt: 'not-a-date',
      intervalSeconds: 5,
      args: 'nope',
    });
    assert.deepEqual(resolved.event, core);
    assert.deepEqual(resolveCronScheduleEvent(core, 'junk').event, core);
  });

  it('tick count is clamped to actually due', () => {
    assert.equal(clampCronTickCount(5, { dueCount: 3 }), 3);
    assert.equal(clampCronTickCount(5, 99), 5);
    assert.equal(clampCronTickCount(5, -2), 0);
    assert.equal(clampCronTickCount(5, 'junk'), 5);
    assert.equal(clampCronTickCount(0, 3), 0);
  });
});
