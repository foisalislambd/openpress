import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  adminCatalog,
  isRtlLocale,
  normalizeLocale,
  translateAdmin,
} from '../src/i18n/admin-catalog';
import {
  DebugLog,
  clampRetentionDays,
  evaluateRequirements,
  hashToken,
  mailDnsGuidance,
  mailHtml,
  parsePackageCatalog,
  privacyPolicyText,
  redact,
  retentionCutoff,
  tokenMatches,
} from '../src/p10/p10-helpers';
import { ObjectCacheService } from '../src/p10/object-cache.service';

describe('admin i18n catalog (P10)', () => {
  it('ships en/bn/es for shell keys and falls back honestly', () => {
    assert.equal(translateAdmin('en', 'nav.posts'), 'Posts');
    assert.equal(translateAdmin('bn', 'nav.posts'), 'পোস্ট');
    assert.equal(translateAdmin('es', 'nav.settings'), 'Ajustes');
    assert.equal(translateAdmin('bn-BD', 'nav.dashboard'), 'ড্যাশবোর্ড');
    assert.equal(translateAdmin('fr', 'nav.posts'), 'Posts');
    assert.equal(translateAdmin('bn', 'no.such.key'), 'no.such.key');
  });

  it('extra catalogs (DB/package) win over builtin', () => {
    assert.equal(translateAdmin('bn', 'nav.posts', { 'nav.posts': 'লেখা' }), 'লেখা');
    const merged = adminCatalog('es', { 'custom.key': 'Hola' });
    assert.equal(merged['nav.posts'], 'Entradas');
    assert.equal(merged['custom.key'], 'Hola');
  });

  it('normalizes locales and detects RTL', () => {
    assert.equal(normalizeLocale('bn_BD'), 'bn');
    assert.equal(normalizeLocale('nonsense!'), 'en');
    assert.equal(isRtlLocale('ar'), true);
    assert.equal(isRtlLocale('bn'), false);
  });

  it('parses package languages/*.json defensively', () => {
    assert.deepEqual(parsePackageCatalog({ 'nav.posts': 'লেখা', bad: 42 }), { 'nav.posts': 'লেখা' });
    assert.deepEqual(parsePackageCatalog({ messages: { 'a.b': 'x' } }), { 'a.b': 'x' });
    assert.deepEqual(parsePackageCatalog('nope'), {});
    assert.deepEqual(parsePackageCatalog({ 'bad key!': 'x' }), {});
  });
});

describe('install requirements (P10)', () => {
  it('marks required vs optional checks', () => {
    const checks = evaluateRequirements({
      nodeVersion: 'v22.1.0', databaseUrlSet: true, databaseReachable: false,
      jwtSecretSet: false, uploadsWritable: true, smtpConfigured: false, redisConfigured: false,
    });
    assert.equal(checks.find((c) => c.id === 'node')?.ok, true);
    assert.equal(checks.find((c) => c.id === 'database')?.required, true);
    assert.equal(checks.find((c) => c.id === 'smtp')?.required, false);
  });
});

describe('privacy helpers (P10)', () => {
  it('hashes tokens and compares safely', () => {
    const hash = hashToken('secret-token');
    assert.notEqual(hash, 'secret-token');
    assert.equal(tokenMatches('secret-token', hash), true);
    assert.equal(tokenMatches('wrong', hash), false);
  });

  it('retention: 0 means keep forever, values clamp', () => {
    assert.equal(retentionCutoff(0), null);
    assert.equal(retentionCutoff(-5), null);
    const cutoff = retentionCutoff(30, new Date('2026-12-25T00:00:00Z'));
    assert.equal(cutoff?.toISOString(), '2026-11-25T00:00:00.000Z');
    assert.equal(clampRetentionDays(99999), 3650);
    assert.equal(clampRetentionDays('x'), 0);
  });

  it('policy text reflects actual settings', () => {
    const text = privacyPolicyText({
      siteTitle: 'Harbor', adminEmail: 'a@example.com', commentsEnabled: true,
      registrationEnabled: false, cookieConsentEnabled: true, retentionCommentDays: 30,
    });
    assert.match(text, /Harbor/);
    assert.match(text, /public registration is disabled/);
    assert.match(text, /deleted after 30 days/);
    assert.match(text, /consent banner/);
  });
});

describe('email helpers (P10)', () => {
  it('HTML template escapes content', () => {
    const html = mailHtml({ siteTitle: '<b>Site</b>', subject: 'Hi', text: 'Line <script>alert(1)</script>' });
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
  });

  it('DNS guidance targets the from domain', () => {
    const guidance = mailDnsGuidance('hello@harbor.example');
    assert.equal(guidance.domain, 'harbor.example');
    assert.equal(guidance.records.length, 3);
    assert.match(guidance.records[2].host, /_dmarc\.harbor\.example/);
  });

  it('redacts secrets in logs', () => {
    const out = redact({ smtpPassword: 'hunter2', note: 'Bearer abc.def', nested: { token: 'x' } }) as Record<string, unknown>;
    assert.equal(out.smtpPassword, '[redacted]');
    assert.match(String(out.note), /\[redacted\]/);
    assert.equal((out.nested as Record<string, unknown>).token, '[redacted]');
  });
});

describe('object cache + debug log (P10)', () => {
  it('memory cache groups, ttl and flush', async () => {
    const cache = new ObjectCacheService();
    await cache.set('transients', 'site:a', { n: 1 });
    await cache.set('other', 'b', 2);
    assert.deepEqual(await cache.get('transients', 'site:a'), { n: 1 });
    await cache.flush('transients');
    assert.equal(await cache.get('transients', 'site:a'), null);
    assert.equal(await cache.get('other', 'b'), 2);
    await cache.set('g', 'short', 'x', 1);
    assert.equal(await cache.get('g', 'short'), 'x');
    await cache.delete('g', 'short');
    assert.equal(await cache.get('g', 'short'), null);
    assert.equal(cache.backend, 'memory');
    cache.onModuleDestroy();
  });

  it('debug log is bounded and redacted', () => {
    const log = new DebugLog(3);
    for (let i = 0; i < 5; i += 1) log.record({ level: 'error', message: `boom ${i} Bearer abc` });
    const entries = log.list(10);
    assert.equal(entries.length, 3);
    assert.match(entries[0].message, /boom 4/);
    assert.doesNotMatch(entries[0].message, /Bearer abc/);
  });
});
