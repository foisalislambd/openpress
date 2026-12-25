import { isSafeInternalPath } from '../feeds/wxr';
import type { HooksService } from '../hooks/hooks.service';

/**
 * Shared safety validation for the redirect/response hook family
 * (redirect.canonical, redirect, redirect.allowed_hosts, response.status).
 *
 * Plugin-filtered redirect targets must stay on this site: either a safe
 * relative internal path, or an absolute http(s) URL whose host is in the
 * (narrow-only) allowed-hosts list, in which case only its path+query is
 * kept. Anything else falls back to the core target. Returning `false`
 * from redirect.canonical / redirect cancels the redirect (WP semantics).
 */

/** Hosts core itself allows for absolute redirect targets (site URL host). */
export function coreRedirectHosts(siteUrl: unknown): string[] {
  if (typeof siteUrl !== 'string' || !siteUrl.trim()) return [];
  try {
    const url = new URL(siteUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return [];
    return [url.host.toLowerCase()];
  } catch {
    return [];
  }
}

/**
 * redirect.allowed_hosts filter: plugins may only narrow the core host
 * list (intersect, case-insensitive); they can never add a host core did
 * not already allow, so this cannot become an open-redirect grant.
 */
export async function allowedRedirectHosts(
  hooks: HooksService,
  coreHosts: string[],
): Promise<string[]> {
  const filtered: unknown = await hooks.applyFilters('redirect.allowed_hosts', [...coreHosts], {
    hosts: [...coreHosts],
  });
  if (!Array.isArray(filtered)) return coreHosts;
  const wanted = new Set(
    filtered.filter((host): host is string => typeof host === 'string').map((host) => host.trim().toLowerCase()),
  );
  return coreHosts.filter((host) => wanted.has(host));
}

/**
 * Validate a plugin-supplied redirect target. Returns the relative
 * path(+query) to use, or null when the value is not a safe same-site
 * target. Absolute URLs are accepted only for allowed hosts and are
 * reduced to path+query so the response stays same-origin.
 */
export function safeRedirectTarget(value: unknown, allowedHosts: string[]): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000 || trimmed.includes('\\')) return null;
  if (/[\u0000-\u0020\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return isSafeInternalPath(trimmed) ? trimmed : null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!allowedHosts.includes(url.host.toLowerCase())) return null;
    const relative = `${url.pathname}${url.search}`;
    return isSafeInternalPath(relative) ? relative : null;
  } catch {
    return null;
  }
}

export type RedirectOutcome = { action: 'redirect'; to: string } | { action: 'cancelled' };

/**
 * Run the `redirect` filter over a core redirect target. `false` cancels;
 * an invalid/external value falls back to the core target (which is
 * trusted even when a plugin returns it unchanged).
 */
export async function filterRedirect(
  hooks: HooksService,
  coreTo: string,
  status: number,
  coreHosts: string[],
  precomputedHosts?: string[],
): Promise<RedirectOutcome> {
  const hosts = precomputedHosts ?? (await allowedRedirectHosts(hooks, coreHosts));
  const filtered: unknown = await hooks.applyFilters('redirect', coreTo, { url: coreTo, status });
  if (filtered === false) return { action: 'cancelled' };
  if (filtered === coreTo) return { action: 'redirect', to: coreTo };
  const safe = safeRedirectTarget(filtered, hosts);
  return { action: 'redirect', to: safe ?? coreTo };
}

/**
 * Canonical redirect: `redirect.canonical` runs first (url|false), then
 * the generic `redirect` filter over the surviving target.
 */
export async function filterCanonicalRedirect(
  hooks: HooksService,
  coreTo: string,
  path: string,
  status: number,
  coreHosts: string[],
): Promise<RedirectOutcome> {
  const hosts = await allowedRedirectHosts(hooks, coreHosts);
  const filtered: unknown = await hooks.applyFilters('redirect.canonical', coreTo, {
    url: coreTo,
    path,
  });
  if (filtered === false) return { action: 'cancelled' };
  const target =
    filtered === coreTo ? coreTo : (safeRedirectTarget(filtered, hosts) ?? coreTo);
  // Generic redirect filter sees the canonical result, reusing the
  // already-narrowed host list (allowed_hosts fires once per redirect).
  return filterRedirect(hooks, target, status, hosts, hosts);
}

/**
 * response.status filter: plugins may only pick from the status codes
 * core allows for this response kind (e.g. redirect codes, or 404/410);
 * anything else keeps the core status.
 */
export async function filterResponseStatus(
  hooks: HooksService,
  status: number,
  path: string,
  allowed: readonly number[],
): Promise<number> {
  const filtered: unknown = await hooks.applyFilters('response.status', status, { status, path });
  return typeof filtered === 'number' && allowed.includes(filtered) ? filtered : status;
}

export const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const;
