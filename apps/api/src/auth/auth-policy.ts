/**
 * Pure authorization and input policy for the auth core.
 *
 * Everything here is a plain function over plain data so the rules that
 * decide who may manage whom can be unit-tested without a database.
 * Services fetch the facts (roles, capabilities, membership) and then
 * ask these functions for the decision.
 */

/** Emails are case-insensitive identifiers; store and compare one form. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** First entry of a possibly comma-separated WEB_ORIGIN list. */
export function firstWebOrigin(raw: string | undefined, fallback = 'http://localhost:3000'): string {
  const first = (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)[0];
  return (first || fallback).replace(/\/$/, '');
}

export function isSubset(required: readonly string[], held: readonly string[]): boolean {
  const set = new Set(held);
  return required.every((cap) => set.has(cap));
}

/** Roles that carry no meaningful privilege on the primary site. */
const LOW_PRIVILEGE_ROLES = new Set(['SUBSCRIBER']);

export interface UserStanding {
  id: string;
  /** Global users.role (the primary-site role of record). */
  role: string;
  networkAdmin: boolean;
  /** Role on the site the request is scoped to, or null when not a member. */
  siteRole: string | null;
  /** Role on the primary site, or null when not a member there. */
  primaryRole: string | null;
  /** Capabilities the user holds on the site the request is scoped to. */
  capabilities: string[];
  /** Capabilities the user's primary-site role carries. */
  primaryCapabilities: string[];
}

export type ManageAction = 'view' | 'edit' | 'password' | 'delete' | 'access';

export interface ManageDecision {
  allowed: boolean;
  reason: string;
}

const allow = (): ManageDecision => ({ allowed: true, reason: '' });
const deny = (reason: string): ManageDecision => ({ allowed: false, reason });

/**
 * Who may manage whom, across sites.
 *
 * The capability guard has already checked that the actor holds the
 * route capability (edit_users, delete_users, ...) on the current site.
 * This decides whether that site-scoped power may touch this target:
 *
 * - A network admin may manage anyone.
 * - Nobody else may manage a network admin, in any way.
 * - On a non-primary site the target must be a member of that site.
 * - Editing, access grants, and deletion require the target's
 *   current-site capabilities to be a subset of the actor's, unless the
 *   actor is an administrator of the current site. This stops an
 *   edit_users delegate from resetting a stronger user's password or
 *   granting capabilities they do not hold themselves.
 * - A password reset is a global credential change, so on a non-primary
 *   site it additionally requires the target to hold no meaningful
 *   primary-site privilege; otherwise a subsite admin would gain the
 *   target's primary-site account.
 * - Global account deletion is reserved to network admins and
 *   primary-site administrators; other sites remove membership only
 *   (the service enforces that split).
 */
export function canManageUser(
  actor: UserStanding,
  target: UserStanding,
  action: ManageAction,
  context: { isPrimarySite: boolean },
): ManageDecision {
  if (actor.networkAdmin) return allow();
  // Managing your own account is always allowed here; role assignment
  // and self-deletion have their own guards.
  if (actor.id === target.id) return allow();
  if (target.networkAdmin) {
    return deny('Only a network administrator can manage a network administrator');
  }
  if (!context.isPrimarySite && target.siteRole === null) {
    return deny('That user is not a member of this site');
  }
  if (action === 'view') return allow();

  const actorIsSiteAdmin = actor.siteRole === 'ADMIN';
  const targetWithinActor =
    actorIsSiteAdmin || isSubset(target.capabilities, actor.capabilities);

  if (action === 'delete') {
    if (!context.isPrimarySite) {
      // Membership removal only; the service never deletes the account
      // from a subsite. Still require the target to be within reach.
      return targetWithinActor
        ? allow()
        : deny('You cannot remove a user with more capabilities than you hold');
    }
    if (!actorIsSiteAdmin && !isSubset(target.capabilities, actor.capabilities)) {
      return deny('You cannot delete a user with more capabilities than you hold');
    }
    return allow();
  }

  if (!targetWithinActor) {
    return deny('You cannot manage a user with more capabilities than you hold');
  }

  if (action === 'password' && !context.isPrimarySite) {
    const primaryRole = target.primaryRole ?? target.role;
    if (!LOW_PRIVILEGE_ROLES.has(primaryRole)) {
      return deny(
        'Only a network administrator can reset the password of a user with primary-site privileges',
      );
    }
    if (!isSubset(target.primaryCapabilities, actor.capabilities) && !actorIsSiteAdmin) {
      return deny('You cannot reset the password of a user with more capabilities than you hold');
    }
  }
  return allow();
}

/**
 * May the actor assign this role? The role's capability set must fit
 * inside the actor's, so delegating create_users/edit_users cannot be
 * turned into full admin through a pre-existing all-capabilities role.
 * The ADMIN role additionally requires an administrator actor.
 */
export function canAssignRole(
  actor: UserStanding,
  role: string,
  roleCapabilities: readonly string[],
): ManageDecision {
  if (actor.networkAdmin) return allow();
  if (role === 'ADMIN' && actor.siteRole !== 'ADMIN') {
    return deny('Only an administrator can assign the administrator role');
  }
  if (actor.siteRole === 'ADMIN') return allow();
  if (!isSubset(roleCapabilities, actor.capabilities)) {
    return deny('You cannot assign a role with capabilities you do not hold');
  }
  return allow();
}

/** Capabilities an actor may grant through per-user access grants. */
export function canGrantCapabilities(
  actor: UserStanding,
  grants: readonly string[],
): ManageDecision {
  if (actor.networkAdmin || actor.siteRole === 'ADMIN') return allow();
  if (!isSubset(grants, actor.capabilities)) {
    return deny('You cannot grant capabilities you do not hold');
  }
  return allow();
}

/**
 * Global surfaces (role definitions, core settings, theme files) may
 * only be changed from the primary site or by a network admin. A
 * subsite manage_options holder must not rewrite every site.
 */
export function canEditGlobalSurface(
  actor: Pick<UserStanding, 'networkAdmin'>,
  context: { isPrimarySite: boolean },
): ManageDecision {
  if (actor.networkAdmin || context.isPrimarySite) return allow();
  return deny('This can only be changed from the primary site or by a network administrator');
}

/** Default role for self-registration: a real role, never ADMIN. */
export function resolveDefaultRole(
  configured: unknown,
  knownRoles: readonly string[],
): string {
  const slug = typeof configured === 'string' ? configured.trim().toUpperCase() : '';
  if (slug && slug !== 'ADMIN' && knownRoles.includes(slug)) return slug;
  return 'SUBSCRIBER';
}

/** Absolute session lifetime: a session dies 30 days after creation. */
export const SESSION_ABSOLUTE_MAX_MS = 30 * 24 * 60 * 60 * 1000;

export function sessionExpired(createdAt: Date | string, now = Date.now()): boolean {
  const created = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  if (!Number.isFinite(created)) return true;
  return now - created >= SESSION_ABSOLUTE_MAX_MS;
}

/** Refresh tokens live at most 7 days and never past the absolute cap. */
export function refreshTtlSeconds(createdAt: Date | string, now = Date.now()): number {
  const created = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  const absoluteRemaining = Math.floor((created + SESSION_ABSOLUTE_MAX_MS - now) / 1000);
  return Math.max(0, Math.min(7 * 24 * 60 * 60, absoluteRemaining));
}

/**
 * Per-account login lockout. The first few failures are free (typos),
 * then the lock doubles from one minute to a fifteen-minute ceiling.
 */
export function lockoutMs(consecutiveFailures: number): number {
  if (consecutiveFailures < 5) return 0;
  const exponent = Math.min(consecutiveFailures - 5, 4);
  return Math.min(60_000 * 2 ** exponent, 15 * 60_000);
}

/** Avatar URLs: http(s) or a same-site relative path, nothing else. */
export function isSafeAvatarUrl(value: string): boolean {
  const url = value.trim();
  if (!url) return true;
  if (url.length > 2048) return false;
  if (url.startsWith('/') && !url.startsWith('//') && !url.includes('\\')) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Application passwords are for API clients (WordPress-style REST and
 * content APIs). They must never reach credential management or other
 * admin surfaces, where a leaked app password would become a full
 * account takeover.
 */
const APP_PASSWORD_BLOCKED_PREFIXES = [
  '/api/auth',
  '/api/users',
  '/api/roles',
  '/api/settings',
  '/api/network',
  '/api/sites',
  '/api/extensions',
  '/api/tools',
  '/api/platform',
  '/auth',
  '/users',
  '/roles',
  '/settings',
  '/network',
  '/sites',
  '/extensions',
  '/tools',
  '/platform',
];

export function appPasswordAllowed(path: string): boolean {
  const normalized = normalizePath(path);
  return !APP_PASSWORD_BLOCKED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/** Credential-management routes no delegated credential may use. */
export function isCredentialRoute(path: string): boolean {
  const normalized = normalizePath(path);
  return normalized === '/api/auth' || normalized.startsWith('/api/auth/');
}

function normalizePath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split('?')[0].replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

export type ApiKeyScope = '*' | 'content:read' | 'content:write' | 'media:read' | 'media:write' | 'mcp';

/**
 * API-key scope check on route segments, not substrings. The first
 * segments after /api decide the surface, so a path that merely
 * contains "/content/" deeper down does not inherit content access.
 * GraphQL mutations travel over POST, so a read-only key may not POST
 * to the GraphQL endpoint at all.
 */
export function apiKeyScopeAllows(scopes: readonly string[], method: string, path: string): boolean {
  const normalized = normalizePath(path);
  if (isCredentialRoute(normalized)) return false;
  if (scopes.includes('*')) return true;
  const segments = normalized.split('/').filter(Boolean);
  const rest = segments[0] === 'api' ? segments.slice(1) : segments;
  const surface = rest[0] ?? '';
  const verb = method.toUpperCase();
  const read = verb === 'GET' || verb === 'HEAD';
  const write = verb === 'POST' || verb === 'PUT' || verb === 'PATCH' || verb === 'DELETE';

  if (surface === 'graphql') {
    if (read) return scopes.includes('content:read') || scopes.includes('content:write');
    return scopes.includes('content:write');
  }
  if (surface === 'mcp' || surface === 'assistant') {
    return scopes.includes('mcp') && (verb === 'POST' || read);
  }
  if (surface === 'media') {
    if (read) return scopes.includes('media:read') || scopes.includes('content:read');
    return write && scopes.includes('media:write');
  }
  const isContentSurface =
    surface === 'content' ||
    surface === 'taxonomy' ||
    surface === 'comments' ||
    (surface === 'wp' && rest[1] === 'v2');
  if (isContentSurface) {
    if (read) return scopes.includes('content:read') || scopes.includes('content:write');
    return write && scopes.includes('content:write');
  }
  return false;
}

/** Only manage_options holders may mint an unrestricted API key. */
export function canCreateApiKeyScopes(
  capabilities: readonly string[],
  scopes: readonly string[],
): ManageDecision {
  if (scopes.includes('*') && !capabilities.includes('manage_options')) {
    return deny('Only users with manage_options can create an unrestricted API key');
  }
  return allow();
}

export const MAX_API_KEYS_PER_USER = 20;
export const MAX_APP_PASSWORDS_PER_USER = 20;
export const MAX_CREDENTIAL_EXPIRY_DAYS = 365;

/** Optional credential expiry, bounded to one year. */
export function credentialExpiry(expiresInDays: unknown, now = Date.now()): Date | null {
  if (expiresInDays === undefined || expiresInDays === null) return null;
  const days = Number(expiresInDays);
  if (!Number.isInteger(days) || days < 1 || days > MAX_CREDENTIAL_EXPIRY_DAYS) {
    throw new Error(`expiresInDays must be between 1 and ${MAX_CREDENTIAL_EXPIRY_DAYS}`);
  }
  return new Date(now + days * 24 * 60 * 60 * 1000);
}
