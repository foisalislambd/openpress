import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { currentSiteId } from '../sites/site-context';

/**
 * Public HTTP caching for anonymous GET responses (public content list /
 * slug / id, author archive).
 *
 * - Anonymous responses get `Cache-Control: public, max-age=0,
 *   must-revalidate, s-maxage=60, stale-while-revalidate=300` plus a strong
 *   ETag. Browsers revalidate every time (cheap 304s, publishes are visible
 *   immediately); a CDN/shared cache may serve for 60s and stale for a
 *   further 300s while revalidating in the background.
 * - Requests carrying credentials (Authorization, session/unlock cookies,
 *   the unlock header) always get `private, no-store` and no ETag handling:
 *   password-unlocked bodies must never enter a shared cache. Authenticated
 *   admin routes do not use this helper at all, so they never gain public
 *   cache headers.
 * - Purge-on-publish: content mutations bump a per-site version counter
 *   that is mixed into every ETag, so the next revalidation after a
 *   publish/update/delete misses and returns the fresh body.
 *
 * CDN purge limitation: there is no CDN purge API wired up, so a shared
 * cache may keep serving the previous body until s-maxage expires (then
 * stale-while-revalidate refreshes it). The version bump guarantees
 * correctness on revalidation, not instant eviction from a CDN edge.
 */

export const PUBLIC_CACHE_CONTROL =
  'public, max-age=0, must-revalidate, s-maxage=60, stale-while-revalidate=300';
export const PRIVATE_CACHE_CONTROL = 'private, no-store';

const versions = new Map<string, number>();

export function publicCacheVersion(siteId: string = currentSiteId()): number {
  return versions.get(siteId) ?? 0;
}

/** Call after any mutation that changes public output for a site. */
export function bumpPublicCacheVersion(siteId: string = currentSiteId()): number {
  const next = publicCacheVersion(siteId) + 1;
  versions.set(siteId, next);
  return next;
}

/** Test hook: forget all version counters. */
export function resetPublicCacheVersions() {
  versions.clear();
}

type HeaderBag = Record<string, string | string[] | undefined>;

/** True when the request carries anything that can change the body per-user. */
export function requestIsCredentialed(headers: HeaderBag): boolean {
  if (headers.authorization) return true;
  if (headers['x-openpress-unlock']) return true;
  const cookie = Array.isArray(headers.cookie) ? headers.cookie.join(';') : headers.cookie;
  if (!cookie) return false;
  return /(?:^|;\s*)(?:op_unlock_[^=;]*|op_access|op_refresh|op_session)=/.test(cookie);
}

export function publicCacheControlFor(headers: HeaderBag): string {
  return requestIsCredentialed(headers) ? PRIVATE_CACHE_CONTROL : PUBLIC_CACHE_CONTROL;
}

/**
 * Strong ETag over the exact JSON body plus the site cache version, so a
 * publish (version bump) or any body change produces a new validator.
 */
export function etagForBody(body: unknown, version: number, scope = ''): string {
  const json = JSON.stringify(body) ?? 'null';
  const hash = createHash('sha256').update(`${version}\n${scope}\n${json}`).digest('hex');
  return `"op-${version}-${hash.slice(0, 32)}"`;
}

/** RFC 9110 If-None-Match matching: list, `*`, and weak validators. */
export function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  const bare = etag.replace(/^W\//, '');
  for (const part of value.split(',')) {
    const candidate = part.trim();
    if (candidate === '*') return true;
    if (candidate.replace(/^W\//, '') === bare) return true;
  }
  return false;
}

/**
 * Send a public JSON body with cache headers, answering 304 when the
 * client's validator is current. Handlers use `@Res()` (no passthrough)
 * because Nest would otherwise overwrite the 304 status with its default.
 * Errors thrown before this call still go through the exception filter.
 */
export function sendPublicJson(req: Request, res: Response, body: unknown): void {
  res.setHeader('Vary', 'Authorization, Cookie, X-OpenPress-Unlock, X-OpenPress-Site');
  if (requestIsCredentialed(req.headers)) {
    res.setHeader('Cache-Control', PRIVATE_CACHE_CONTROL);
    res.status(200).json(body);
    return;
  }
  const etag = etagForBody(body, publicCacheVersion(), req.originalUrl ?? req.url ?? '');
  res.setHeader('Cache-Control', PUBLIC_CACHE_CONTROL);
  res.setHeader('ETag', etag);
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    ifNoneMatchMatches(req.headers['if-none-match'], etag)
  ) {
    res.status(304).end();
    return;
  }
  res.status(200).json(body);
}
