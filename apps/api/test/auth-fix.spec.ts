import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  UserStanding,
  apiKeyScopeAllows,
  appPasswordAllowed,
  canAssignRole,
  canCreateApiKeyScopes,
  canEditGlobalSurface,
  canGrantCapabilities,
  canManageUser,
  credentialExpiry,
  firstWebOrigin,
  isCredentialRoute,
  isSafeAvatarUrl,
  lockoutMs,
  normalizeEmail,
  refreshTtlSeconds,
  resolveDefaultRole,
  sessionExpired,
} from '../src/auth/auth-policy';
import { ROLE_CAPABILITIES } from '../src/auth/capabilities';
import { resolveCapabilities } from '../src/auth/capability-resolve';
import { hashPassword, hashResetToken, passwordNeedsPreHash, verifyPassword } from '../src/auth/password';
import {
  assertPurpose,
  isAccessTokenPayload,
  validateSessionClaims,
  validateSessionToken,
} from '../src/auth/session-token';
import { matchTotpCounter, totpCode, verifyTotp } from '../src/auth/totp';

const ALL = [...ROLE_CAPABILITIES.ADMIN];

function standing(overrides: Partial<UserStanding> = {}): UserStanding {
  return {
    id: 'user-1',
    role: 'SUBSCRIBER',
    networkAdmin: false,
    siteRole: 'SUBSCRIBER',
    primaryRole: 'SUBSCRIBER',
    capabilities: ['read'],
    primaryCapabilities: ['read'],
    ...overrides,
  };
}

const subsiteAdmin = standing({
  id: 'mallory',
  role: 'SUBSCRIBER',
  siteRole: 'ADMIN',
  primaryRole: 'SUBSCRIBER',
  capabilities: ALL,
  primaryCapabilities: ['read'],
});

const networkAdmin = standing({
  id: 'root',
  role: 'ADMIN',
  networkAdmin: true,
  siteRole: null,
  primaryRole: 'ADMIN',
  capabilities: ALL,
  primaryCapabilities: ALL,
});

describe('C1 subsite isolation', () => {
  it('a subsite admin cannot view, edit, reset, delete, or grant access to the network admin', () => {
    for (const action of ['view', 'edit', 'password', 'delete', 'access'] as const) {
      const decision = canManageUser(subsiteAdmin, networkAdmin, action, { isPrimarySite: false });
      assert.equal(decision.allowed, false, action);
    }
  });

  it('a subsite admin cannot touch users who are not members of the site', () => {
    const outsider = standing({ id: 'outsider', siteRole: null, role: 'AUTHOR', primaryRole: 'AUTHOR' });
    for (const action of ['view', 'edit', 'password', 'delete', 'access'] as const) {
      assert.equal(
        canManageUser(subsiteAdmin, outsider, action, { isPrimarySite: false }).allowed,
        false,
        action,
      );
    }
  });

  it('a subsite admin cannot reset the password of a member with primary-site privileges', () => {
    const author = standing({
      id: 'author',
      role: 'AUTHOR',
      siteRole: 'AUTHOR',
      primaryRole: 'AUTHOR',
      capabilities: [...ROLE_CAPABILITIES.AUTHOR],
      primaryCapabilities: [...ROLE_CAPABILITIES.AUTHOR],
    });
    assert.equal(canManageUser(subsiteAdmin, author, 'password', { isPrimarySite: false }).allowed, false);
    // Editing the member's site profile/role is still allowed.
    assert.equal(canManageUser(subsiteAdmin, author, 'edit', { isPrimarySite: false }).allowed, true);
  });

  it('a subsite admin can reset a pure subsite user and remove membership', () => {
    const member = standing({ id: 'member', siteRole: 'AUTHOR', capabilities: [...ROLE_CAPABILITIES.AUTHOR] });
    assert.equal(canManageUser(subsiteAdmin, member, 'password', { isPrimarySite: false }).allowed, true);
    assert.equal(canManageUser(subsiteAdmin, member, 'delete', { isPrimarySite: false }).allowed, true);
  });

  it('a primary-site admin who is not network admin cannot manage the network admin', () => {
    const primaryAdmin = standing({
      id: 'primary-admin',
      role: 'ADMIN',
      siteRole: 'ADMIN',
      primaryRole: 'ADMIN',
      capabilities: ALL,
      primaryCapabilities: ALL,
    });
    assert.equal(canManageUser(primaryAdmin, networkAdmin, 'password', { isPrimarySite: true }).allowed, false);
    assert.equal(canManageUser(networkAdmin, primaryAdmin, 'password', { isPrimarySite: true }).allowed, true);
  });

  it('users can always manage their own account', () => {
    assert.equal(canManageUser(networkAdmin, networkAdmin, 'password', { isPrimarySite: false }).allowed, true);
    const self = standing({ id: 'self' });
    assert.equal(canManageUser(self, self, 'edit', { isPrimarySite: false }).allowed, true);
  });
});

describe('H1 delegation cannot escalate', () => {
  const delegate = standing({
    id: 'delegate',
    role: 'EDITOR',
    siteRole: 'EDITOR',
    primaryRole: 'EDITOR',
    capabilities: ['read', 'edit_users', 'create_users', 'list_users'],
    primaryCapabilities: ['read', 'edit_users', 'create_users', 'list_users'],
  });

  it('an edit_users delegate cannot grant capabilities they do not hold', () => {
    assert.equal(canGrantCapabilities(delegate, ['manage_options']).allowed, false);
    assert.equal(canGrantCapabilities(delegate, ['activate_plugins']).allowed, false);
    assert.equal(canGrantCapabilities(delegate, ['read']).allowed, true);
    assert.equal(canGrantCapabilities(subsiteAdmin, ['manage_options']).allowed, true);
  });

  it('an edit_users delegate cannot assign ADMIN or an all-capabilities custom role', () => {
    assert.equal(canAssignRole(delegate, 'ADMIN', ALL).allowed, false);
    assert.equal(canAssignRole(delegate, 'SUPER_EDITOR', ALL).allowed, false);
    assert.equal(canAssignRole(delegate, 'AUTHOR', [...ROLE_CAPABILITIES.AUTHOR]).allowed, false);
    assert.equal(canAssignRole(delegate, 'SUBSCRIBER', ['read']).allowed, true);
    assert.equal(canAssignRole(subsiteAdmin, 'ADMIN', ALL).allowed, true);
  });

  it('an edit_users delegate cannot edit or reset a stronger user', () => {
    const admin = standing({
      id: 'admin',
      role: 'ADMIN',
      siteRole: 'ADMIN',
      primaryRole: 'ADMIN',
      capabilities: ALL,
      primaryCapabilities: ALL,
    });
    assert.equal(canManageUser(delegate, admin, 'edit', { isPrimarySite: true }).allowed, false);
    assert.equal(canManageUser(delegate, admin, 'password', { isPrimarySite: true }).allowed, false);
    assert.equal(canManageUser(delegate, admin, 'delete', { isPrimarySite: true }).allowed, false);
    assert.equal(canManageUser(delegate, admin, 'access', { isPrimarySite: true }).allowed, false);
  });
});

describe('H3/L3 session token purpose', () => {
  it('only access tokens with sub and sid are session payloads', () => {
    assert.equal(isAccessTokenPayload({ sub: 'u', sid: 's', purpose: 'access' }), true);
    assert.equal(isAccessTokenPayload({ sub: 'u', sid: 's', purpose: 'mfa' }), false);
    assert.equal(isAccessTokenPayload({ provider: 'google', purpose: 'oauth' }), false);
    assert.equal(isAccessTokenPayload({ sub: 'u', purpose: 'access' }), false);
    assert.equal(isAccessTokenPayload({ sub: 'u', sid: 's' }), false);
    assert.equal(isAccessTokenPayload(null), false);
    assert.throws(() => assertPurpose({ purpose: 'mfa' }, 'access'));
    assert.doesNotThrow(() => assertPurpose({ purpose: 'access' }, 'access'));
  });

  it('validateSessionToken rejects MFA tickets, OAuth state, and revoked sessions', async () => {
    const payloads: Record<string, unknown> = {
      'mfa-ticket': { sub: 'u1', email: 'a@b.c', role: 'ADMIN', purpose: 'mfa' },
      'oauth-state': { provider: 'google', purpose: 'oauth' },
      'revoked-access': { sub: 'u1', sid: 'gone', purpose: 'access' },
      'live-access': { sub: 'u1', sid: 'live', purpose: 'access' },
    };
    const jwt = {
      verifyAsync: async (token: string) => {
        const payload = payloads[token];
        if (!payload) throw new Error('bad signature');
        return payload;
      },
    };
    const db = {
      one: async (_sql: string, params: unknown[] = []) =>
        params[0] === 'live' ? { id: 'live' } : null,
    };
    assert.equal(await validateSessionToken({ jwt, db }, 'mfa-ticket'), null);
    assert.equal(await validateSessionToken({ jwt, db }, 'oauth-state'), null);
    assert.equal(await validateSessionToken({ jwt, db }, 'revoked-access'), null);
    assert.equal(await validateSessionToken({ jwt, db }, 'forged'), null);
    assert.equal(await validateSessionToken({ jwt, db }, undefined), null);
    const live = await validateSessionToken({ jwt, db }, 'live-access');
    assert.equal(live?.sub, 'u1');
    assert.equal(await validateSessionClaims(db, { sub: 'u1', purpose: 'access' }), null);
  });
});

describe('H4 application passwords stay out of account security', () => {
  it('blocks credential and admin surfaces, allows API surfaces', () => {
    for (const path of [
      '/api/auth/profile',
      '/api/auth/totp',
      '/api/auth/api-keys',
      '/api/auth/application-passwords',
      '/api/auth/passkeys/register/options',
      '/api/users/123',
      '/api/roles',
      '/api/settings',
      '/api/network/users',
      '/api/sites',
      '/api/extensions/abc',
    ]) {
      assert.equal(appPasswordAllowed(path), false, path);
    }
    for (const path of ['/api/wp/v2/posts', '/api/content', '/api/media', '/wp-json/wp/v2/posts']) {
      assert.equal(appPasswordAllowed(path), true, path);
    }
    assert.equal(isCredentialRoute('/api/auth/me'), true);
    assert.equal(isCredentialRoute('/api/content'), false);
  });
});

describe('H6 global surfaces', () => {
  it('roles and core settings need the primary site or a network admin', () => {
    assert.equal(canEditGlobalSurface(subsiteAdmin, { isPrimarySite: false }).allowed, false);
    assert.equal(canEditGlobalSurface(subsiteAdmin, { isPrimarySite: true }).allowed, true);
    assert.equal(canEditGlobalSurface(networkAdmin, { isPrimarySite: false }).allowed, true);
  });
});

describe('M3 default role', () => {
  it('honours a configured role but never ADMIN or an unknown slug', () => {
    const known = ['ADMIN', 'EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER', 'MEMBER'];
    assert.equal(resolveDefaultRole('MEMBER', known), 'MEMBER');
    assert.equal(resolveDefaultRole('author', known), 'AUTHOR');
    assert.equal(resolveDefaultRole('ADMIN', known), 'SUBSCRIBER');
    assert.equal(resolveDefaultRole('NOPE', known), 'SUBSCRIBER');
    assert.equal(resolveDefaultRole(undefined, known), 'SUBSCRIBER');
  });
});

describe('M4 lockout and TOTP replay', () => {
  it('lockout grows from one minute to a fifteen minute ceiling', () => {
    assert.equal(lockoutMs(0), 0);
    assert.equal(lockoutMs(4), 0);
    assert.equal(lockoutMs(5), 60_000);
    assert.equal(lockoutMs(6), 120_000);
    assert.equal(lockoutMs(20), 15 * 60_000);
  });

  it('matchTotpCounter reports the matched step so codes cannot replay', () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    const at = 1_700_000_000_000;
    const code = totpCode(secret, at);
    const counter = matchTotpCounter(secret, code, at);
    assert.equal(counter, Math.floor(at / 30_000));
    assert.equal(verifyTotp(secret, code, at), true);
    // The same code one step later matches the old counter, which a
    // caller that recorded it must refuse.
    assert.equal(matchTotpCounter(secret, code, at + 30_000), counter);
    assert.equal(matchTotpCounter(secret, '000000', at), null);
  });
});

describe('M5 email normalization', () => {
  it('trims and lowercases', () => {
    assert.equal(normalizeEmail('  Admin@Example.COM '), 'admin@example.com');
  });
});

describe('M6 session lifetime', () => {
  it('sessions die absolutely after 30 days and refresh TTL is capped', () => {
    const now = Date.now();
    assert.equal(sessionExpired(new Date(now - 29 * 24 * 3600_000), now), false);
    assert.equal(sessionExpired(new Date(now - 31 * 24 * 3600_000), now), true);
    assert.equal(refreshTtlSeconds(new Date(now), now), 7 * 24 * 3600);
    const nearCap = refreshTtlSeconds(new Date(now - 29 * 24 * 3600_000), now);
    assert.ok(nearCap <= 24 * 3600 && nearCap > 0);
    assert.equal(refreshTtlSeconds(new Date(now - 31 * 24 * 3600_000), now), 0);
  });
});

describe('M7 API key scopes', () => {
  it('matches route segments, not substrings', () => {
    assert.equal(apiKeyScopeAllows(['content:read'], 'GET', '/api/content'), true);
    assert.equal(apiKeyScopeAllows(['content:read'], 'POST', '/api/content'), false);
    assert.equal(apiKeyScopeAllows(['content:write'], 'POST', '/api/content'), true);
    assert.equal(apiKeyScopeAllows(['content:read'], 'GET', '/api/wp/v2/posts'), true);
    assert.equal(apiKeyScopeAllows(['content:read'], 'GET', '/api/settings/content'), false);
    assert.equal(apiKeyScopeAllows(['content:read'], 'GET', '/api/users/content'), false);
    assert.equal(apiKeyScopeAllows(['media:read'], 'GET', '/api/media/1'), true);
    assert.equal(apiKeyScopeAllows(['mcp'], 'POST', '/api/mcp'), true);
    assert.equal(apiKeyScopeAllows(['*'], 'DELETE', '/api/users/1'), true);
    assert.equal(apiKeyScopeAllows(['*'], 'GET', '/api/auth/me'), false);
  });

  it('a read-only key cannot POST GraphQL mutations', () => {
    assert.equal(apiKeyScopeAllows(['content:read'], 'POST', '/api/graphql'), false);
    assert.equal(apiKeyScopeAllows(['content:write'], 'POST', '/api/graphql'), true);
    assert.equal(apiKeyScopeAllows(['content:read'], 'GET', '/api/graphql'), true);
  });

  it('unrestricted keys require manage_options and expiry is bounded', () => {
    assert.equal(canCreateApiKeyScopes(['read'], ['*']).allowed, false);
    assert.equal(canCreateApiKeyScopes(['manage_options'], ['*']).allowed, true);
    assert.equal(canCreateApiKeyScopes(['read'], ['content:read']).allowed, true);
    assert.equal(credentialExpiry(undefined), null);
    assert.ok(credentialExpiry(30) instanceof Date);
    assert.throws(() => credentialExpiry(0));
    assert.throws(() => credentialExpiry(366));
  });
});

describe('M8 multi-origin WEB_ORIGIN', () => {
  it('uses the first origin for redirects and cookies', () => {
    assert.equal(firstWebOrigin('https://a.example, https://b.example'), 'https://a.example');
    assert.equal(firstWebOrigin('https://a.example/'), 'https://a.example');
    assert.equal(firstWebOrigin(undefined), 'http://localhost:3000');
  });
});

describe('M9 capability resolution', () => {
  it('an empty stored role set stays empty and denies still apply', () => {
    assert.deepEqual(
      resolveCapabilities({ role: 'EDITOR', roleCapabilities: [], grants: [], denies: [] }),
      [],
    );
    assert.deepEqual(
      resolveCapabilities({
        role: 'AUTHOR',
        roleCapabilities: ['read', 'publish_posts'],
        grants: ['upload_files'],
        denies: ['publish_posts'],
      }),
      ['read', 'upload_files'],
    );
  });
});

describe('L6 password and avatar bounds', () => {
  it('long passwords are pre-hashed instead of truncated at 72 bytes', async () => {
    const long = `correct horse battery staple ${'x'.repeat(80)}`;
    assert.equal(passwordNeedsPreHash(long), true);
    assert.equal(passwordNeedsPreHash('short-password'), false);
    const hash = await hashPassword(long);
    assert.equal(await verifyPassword(long, hash), true);
    // A different password sharing the first 72 bytes must not match.
    const impostor = `${long.slice(0, 72)}different-tail`;
    assert.equal(await verifyPassword(impostor, hash), false);
    const shortHash = await hashPassword('short-password');
    assert.equal(await verifyPassword('short-password', shortHash), true);
    assert.equal(await verifyPassword('wrong-password', shortHash), false);
  });

  it('avatar URLs must be http(s) or site-relative', () => {
    assert.equal(isSafeAvatarUrl('https://example.com/a.png'), true);
    assert.equal(isSafeAvatarUrl('/uploads/a.png'), true);
    assert.equal(isSafeAvatarUrl(''), true);
    assert.equal(isSafeAvatarUrl('javascript:alert(1)'), false);
    assert.equal(isSafeAvatarUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
    assert.equal(isSafeAvatarUrl('//evil.example/a.png'), false);
  });

  it('reset tokens are hashed at rest', () => {
    const token = 'a'.repeat(43);
    assert.equal(hashResetToken(token).length, 64);
    assert.notEqual(hashResetToken(token), token);
    assert.equal(hashResetToken(token), hashResetToken(token));
  });
});
