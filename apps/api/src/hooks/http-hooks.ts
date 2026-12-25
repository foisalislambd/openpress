import { kses } from '../html/kses';

/**
 * Shared validation for the H4 slice B hook wave (REST, rewrite/redirect/
 * request/response, feeds, sitemap, robots, oEmbed, date_link).
 *
 * Plugin filter results are untrusted input. Every helper here either
 * keeps the core value or accepts a bounded, shape-checked replacement:
 *
 * - deny-only: `rest.auth_errors` can add an error, never clear a core
 *   one, so a plugin cannot grant authentication.
 * - intersect-only: `redirect.allowed_hosts` and `oembed.providers` can
 *   only narrow the hard core allowlist, never widen it.
 * - subset/reorder-only: `rewrite_rules` picks existing rules by id; a
 *   plugin cannot invent a rule (pattern/query always come from core).
 * - allowlist re-pick: `rest.prepare_*` and `oembed.data` results are
 *   re-picked against the core public shape, so keys a plugin adds
 *   (email, passwordHash, script, ...) never reach the response.
 * - `response.headers` accepts an allowlist of header names only (no
 *   set-cookie / authorization / location / cache-control override).
 * - `response.status` transitions are clamped: 301<->302 and 404<->410
 *   only. A 200 stays 200 and a 404 can never become a 200 (which would
 *   serve a not-found body as a successful page) or a redirect.
 * - `robots_txt` cannot remove the private-blog disallow: when
 *   blogPublic=false the final text always contains `Disallow: /` and
 *   never `Allow: /`.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cappedString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, max);
  return text || null;
}

export function escapeHookHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const RESERVED_PATH = /^\/(admin|api|wp-json|_next)(\/|$)/;

/**
 * A site-relative path from a filter result (bare string or {url}).
 * Protocol-relative, backslash, control-character, and (by default)
 * reserved-prefix targets keep the fallback.
 */
export function safeRelativePath(
  result: unknown,
  fallback: string,
  options: { allowReserved?: boolean } = {},
): string {
  const raw =
    typeof result === 'string'
      ? result
      : isRecord(result)
        ? result.url
        : undefined;
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim().slice(0, 2048);
  if (!value.startsWith('/') || value.startsWith('//')) return fallback;
  if (value.includes('\\') || CONTROL.test(value)) return fallback;
  try {
    const parsed = new URL(value, 'http://openpress.invalid');
    const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!options.allowReserved && RESERVED_PATH.test(parsed.pathname)) return fallback;
    return path || fallback;
  } catch {
    return fallback;
  }
}

/**
 * The hard redirect-host allowlist: hosts of the configured WEB_ORIGIN
 * list plus any extra core origins (settings siteUrl/homeUrl). Stored
 * redirects are internal-path only; this list only bounds where the
 * `redirect` filter may point an absolute URL.
 */
export function hardAllowedRedirectHosts(
  webOriginEnv: string | undefined,
  extraOrigins: unknown[] = [],
): string[] {
  const hosts: string[] = [];
  const candidates = [
    ...(webOriginEnv ?? '').split(','),
    ...extraOrigins.filter((item): item is string => typeof item === 'string'),
  ];
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate.trim());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      const host = url.hostname.toLowerCase();
      if (host && !hosts.includes(host)) hosts.push(host);
    } catch {
      // Ignore malformed configured origins.
    }
  }
  return hosts;
}

/**
 * redirect.allowed_hosts: intersect the plugin result with the hard
 * allowlist. A plugin can only narrow (drop hosts); invented hosts are
 * discarded. An invalid result keeps the hard list; a valid empty list
 * means "no absolute redirect hosts" and is honored.
 */
export function intersectAllowedHosts(hard: string[], result: unknown): string[] {
  const raw = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.hosts)
      ? result.hosts
      : null;
  if (!raw) return [...hard];
  const wanted = new Set(
    raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase()),
  );
  return hard.filter((host) => wanted.has(host));
}

/**
 * redirect filter: a relative path, or an absolute http(s) URL whose
 * host is in the (already intersected) allowed list. Anything else
 * keeps the core target.
 */
export function safeRedirectUrl(
  result: unknown,
  fallback: string,
  allowedHosts: string[],
): string {
  const raw =
    typeof result === 'string'
      ? result
      : isRecord(result)
        ? result.url
        : undefined;
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim().slice(0, 2048);
  if (!value || value.includes('\\') || CONTROL.test(value)) return fallback;
  if (value.startsWith('/')) return safeRelativePath(value, fallback, { allowReserved: true });
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    if (parsed.username || parsed.password) return fallback;
    if (!allowedHosts.includes(parsed.hostname.toLowerCase())) return fallback;
    return parsed.toString();
  } catch {
    return fallback;
  }
}

/**
 * redirect.canonical: `false` cancels the canonical redirect; otherwise
 * relative / same-origin only (an absolute URL on a hard-allowlisted
 * host is reduced to its path). Invalid results keep the core target.
 */
export function canonicalRedirect(
  result: unknown,
  fallback: string,
  hardHosts: string[],
): string | null {
  if (result === false) return null;
  if (isRecord(result) && result.url === false) return null;
  const raw =
    typeof result === 'string'
      ? result
      : isRecord(result)
        ? result.url
        : undefined;
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim().slice(0, 2048);
  if (value.startsWith('/')) return safeRelativePath(value, fallback);
  try {
    const parsed = new URL(value);
    if (!hardHosts.includes(parsed.hostname.toLowerCase())) return fallback;
    return safeRelativePath(
      `${parsed.pathname}${parsed.search}${parsed.hash}`,
      fallback,
    );
  } catch {
    return fallback;
  }
}

/** Query-var names a plugin may never declare or set. */
export const RESERVED_QUERY_VARS = new Set([
  'siteId',
  'authorId',
  'userId',
  'status',
  'visibility',
  'password',
  'token',
  'role',
  'capabilities',
  'isAdmin',
  'networkAdmin',
]);

const QUERY_VAR_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/;

/**
 * query_vars: add-only. Core names always survive; a plugin may declare
 * additional validated names (never reserved ones). Declaring a name is
 * what later lets request.query_vars set a value for it.
 */
export function validateQueryVarNames(coreVars: string[], result: unknown): string[] {
  const raw = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.vars)
      ? result.vars
      : null;
  const names = [...coreVars];
  if (!raw) return names;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!QUERY_VAR_NAME.test(name) || RESERVED_QUERY_VARS.has(name)) continue;
    if (!names.includes(name)) names.push(name);
    if (names.length >= 100) break;
  }
  return names;
}

/**
 * request.query_vars: values may be set/changed only for core keys or
 * names declared through query_vars; reserved keys are always dropped
 * and core keys a plugin omits are restored. `rewriteTo` is
 * re-validated as an internal non-reserved path.
 */
export function validateRequestQueryVars(
  coreVars: Record<string, string>,
  result: unknown,
  allowedNames: string[],
): Record<string, string> {
  const raw = isRecord(result)
    ? isRecord(result.vars)
      ? result.vars
      : result
    : null;
  const next: Record<string, string> = { ...coreVars };
  if (!raw) return next;
  const allowed = new Set([...Object.keys(coreVars), ...allowedNames]);
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key) || RESERVED_QUERY_VARS.has(key)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      continue;
    }
    const text = String(value).slice(0, 300);
    if (CONTROL.test(text)) continue;
    if (key === 'rewriteTo') {
      const safe = safeRelativePath(text, '');
      if (!safe) continue;
      next[key] = safe;
      continue;
    }
    next[key] = text;
  }
  return next;
}

/**
 * rewrite_rules: subset/reorder existing rules by id only. Pattern,
 * query, source, and priority always come from the core rule object, so
 * a plugin cannot invent or mutate a rule. A valid empty array disables
 * the (non-core) rules for this resolution; an invalid shape keeps core.
 */
export function subsetRulesById<T extends { id: string }>(core: T[], result: unknown): T[] {
  const raw = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.rules)
      ? result.rules
      : null;
  if (!raw) return [...core];
  const byId = new Map(core.map((rule) => [rule.id, rule]));
  const picked: T[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id =
      typeof item === 'string'
        ? item
        : isRecord(item) && typeof item.id === 'string'
          ? item.id
          : null;
    if (!id || seen.has(id)) continue;
    const rule = byId.get(id);
    if (!rule) continue;
    seen.add(id);
    picked.push(rule);
  }
  return picked;
}

/**
 * request.parse: the path must stay a same-origin, non-reserved path;
 * query keys/values are bounded strings. Invalid pieces keep core.
 */
export function validateRequestParse(
  core: { path: string; query: Record<string, string> },
  result: unknown,
): { path: string; query: Record<string, string> } {
  if (!isRecord(result)) return core;
  const path =
    typeof result.path === 'string'
      ? safeRelativePath(result.path, core.path)
      : core.path;
  const query: Record<string, string> = { ...core.query };
  if (isRecord(result.query)) {
    for (const [key, value] of Object.entries(result.query)) {
      if (!QUERY_VAR_NAME.test(key) || RESERVED_QUERY_VARS.has(key)) continue;
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const text = String(value).slice(0, 300);
      if (CONTROL.test(text)) continue;
      query[key] = text;
    }
  }
  return { path, query };
}

/** Header names response.headers may set. Everything else is dropped. */
export const RESPONSE_HEADER_ALLOWLIST = new Set([
  'x-robots-tag',
  'link',
  'expires',
  'content-language',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
  'x-permitted-cross-domain-policies',
]);

const HEADER_VALUE_RULES: Record<string, (value: string) => boolean> = {
  'x-content-type-options': (value) => value.toLowerCase() === 'nosniff',
  'x-frame-options': (value) => ['DENY', 'SAMEORIGIN'].includes(value.toUpperCase()),
  'referrer-policy': (value) =>
    [
      'no-referrer',
      'no-referrer-when-downgrade',
      'origin',
      'origin-when-cross-origin',
      'same-origin',
      'strict-origin',
      'strict-origin-when-cross-origin',
      'unsafe-url',
    ].includes(value.toLowerCase()),
  'content-language': (value) => /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(value),
};

/**
 * response.headers: allowlisted names only, bounded printable values,
 * per-header value rules where a loose value could weaken security.
 * set-cookie / authorization / location / cache-control can never be
 * set or overridden through this filter. Core headers are preserved
 * unless the plugin sets the same allowlisted name.
 */
export function validateResponseHeaders(
  core: Record<string, string>,
  result: unknown,
): Record<string, string> {
  const raw = isRecord(result)
    ? isRecord(result.headers)
      ? result.headers
      : result
    : null;
  const next: Record<string, string> = { ...core };
  if (!raw) return next;
  for (const [rawName, rawValue] of Object.entries(raw)) {
    const name = rawName.trim().toLowerCase();
    if (!RESPONSE_HEADER_ALLOWLIST.has(name)) continue;
    if (typeof rawValue !== 'string') continue;
    const value = rawValue.trim().slice(0, 500);
    if (!value || CONTROL.test(value) || /[^\x20-\x7e]/.test(value)) continue;
    const rule = HEADER_VALUE_RULES[name];
    if (rule && !rule(value)) continue;
    next[name] = value;
  }
  return next;
}

/** Allowed response.status transitions (see module doc). */
export const RESPONSE_STATUS_TRANSITIONS: Record<number, number[]> = {
  200: [200],
  301: [301, 302],
  302: [302, 301],
  404: [404, 410],
  410: [410, 404],
};

/**
 * response.status: clamp to the safe transition set. 200 stays 200,
 * redirects may swap 301/302, not-found may become 410 (gone) — never
 * 200, so a missing page cannot be served as a successful one.
 */
export function clampResponseStatus(coreStatus: number, result: unknown): number {
  const raw =
    typeof result === 'number'
      ? result
      : isRecord(result)
        ? result.status
        : undefined;
  const wanted = typeof raw === 'number' ? Math.trunc(raw) : NaN;
  const allowed = RESPONSE_STATUS_TRANSITIONS[coreStatus];
  if (!allowed || !allowed.includes(wanted)) return coreStatus;
  return wanted;
}

export interface RestDispatchBlock {
  ok: false;
  code: string;
  message: string;
  status: number;
}

/**
 * rest.before_dispatch: `false` or an error object blocks dispatch
 * (403 unless the error carries a 4xx status). Anything else — true,
 * undefined, the unchanged payload — lets core dispatch proceed. This
 * filter can only block; it cannot grant auth or skip core checks.
 */
export function restBeforeDispatch(
  result: unknown,
): { ok: true } | RestDispatchBlock {
  const errorObject = (value: unknown): Record<string, unknown> | null => {
    if (!isRecord(value)) return null;
    if (isRecord(value.error)) return value.error;
    if (typeof value.code === 'string' && typeof value.message === 'string') return value;
    return null;
  };
  if (result === false || (isRecord(result) && result.ok === false)) {
    return {
      ok: false,
      code: 'rest_forbidden',
      message: 'Request blocked by a plugin filter.',
      status: 403,
    };
  }
  const error = errorObject(result);
  if (!error) return { ok: true };
  const statusRaw = typeof error.status === 'number' ? Math.trunc(error.status) : 403;
  return {
    ok: false,
    code: cappedString(error.code, 80) ?? 'rest_forbidden',
    message: cappedString(error.message, 300) ?? 'Request blocked by a plugin filter.',
    status: statusRaw >= 400 && statusRaw <= 499 ? statusRaw : 403,
  };
}

export interface RestAuthError {
  code: string;
  message: string;
}

/**
 * rest.auth_errors, deny-only: when core already has an auth error the
 * plugin result is ignored entirely (it can never clear the error and
 * thereby grant auth). When core has none, a plugin may add one.
 * `pluginAdded` distinguishes the two so public routes keep their
 * existing core behaviour for bad credentials.
 */
export function restAuthErrors(
  coreError: RestAuthError | null,
  result: unknown,
): { error: RestAuthError | null; pluginAdded: boolean } {
  if (coreError) return { error: coreError, pluginAdded: false };
  const raw = isRecord(result) ? result.error : result;
  if (typeof raw === 'string' && raw.trim()) {
    return {
      error: { code: 'rest_forbidden', message: raw.trim().slice(0, 300) },
      pluginAdded: true,
    };
  }
  if (isRecord(raw)) {
    const message = cappedString(raw.message, 300);
    if (message) {
      return {
        error: { code: cappedString(raw.code, 80) ?? 'rest_forbidden', message },
        pluginAdded: true,
      };
    }
  }
  return { error: null, pluginAdded: false };
}

export type PreparedFieldKind = 'html' | 'text' | 'url';

/**
 * Allowlist re-pick for rest.prepare_*: the result is rebuilt from the
 * core public shape key by key. Added keys (email, passwordHash, ...)
 * are dropped, `id` is pinned, dates keep the core value, strings are
 * capped, and fields declared html/text/url are re-sanitized after the
 * filter. Nested objects/arrays recurse against the core template.
 */
export function repickPrepared<T extends Record<string, unknown>>(
  core: T,
  result: unknown,
  fieldKinds: Record<string, PreparedFieldKind> = {},
): T {
  if (!isRecord(result)) return core;
  const out: Record<string, unknown> = {};
  for (const [key, coreValue] of Object.entries(core)) {
    out[key] = repickValue(key, coreValue, result[key], fieldKinds);
  }
  return out as T;
}

function repickValue(
  key: string,
  coreValue: unknown,
  candidate: unknown,
  fieldKinds: Record<string, PreparedFieldKind>,
): unknown {
  if (key === 'id') return coreValue;
  if (coreValue instanceof Date) return coreValue;
  if (typeof coreValue === 'string') {
    if (typeof candidate !== 'string') return coreValue;
    const text = candidate.slice(0, 10_000);
    const kind = fieldKinds[key];
    if (kind === 'html') return kses(text);
    if (kind === 'text') return escapeHookHtml(text.trim().slice(0, 500));
    if (kind === 'url') {
      const safe = safeHttpOrRelativeUrl(text);
      return safe ?? coreValue;
    }
    return text;
  }
  if (typeof coreValue === 'number') {
    return typeof candidate === 'number' && Number.isFinite(candidate)
      ? candidate
      : coreValue;
  }
  if (typeof coreValue === 'boolean') {
    return typeof candidate === 'boolean' ? candidate : coreValue;
  }
  if (coreValue === null) {
    if (typeof candidate === 'string') {
      const kind = fieldKinds[key];
      if (kind === 'url') return safeHttpOrRelativeUrl(candidate);
      if (kind === 'html') return kses(candidate.slice(0, 10_000));
      if (kind === 'text') return escapeHookHtml(candidate.trim().slice(0, 500));
      return candidate.slice(0, 1000);
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === 'boolean' || candidate === null) return candidate;
    return null;
  }
  if (Array.isArray(coreValue)) {
    if (!Array.isArray(candidate)) return coreValue;
    const template = coreValue[0];
    return candidate.slice(0, 100).map((item) => {
      if (isRecord(template) && isRecord(item)) return repickPrepared(template, item, fieldKinds);
      if (typeof template === 'string' && typeof item === 'string') return item.slice(0, 1000);
      if (typeof template === 'number' && typeof item === 'number' && Number.isFinite(item)) {
        return item;
      }
      return template;
    });
  }
  if (isRecord(coreValue)) {
    return isRecord(candidate) ? repickPrepared(coreValue, candidate, fieldKinds) : coreValue;
  }
  return coreValue;
}

export function safeHttpOrRelativeUrl(value: string): string | null {
  const text = value.trim().slice(0, 2048);
  if (!text || text.includes('\\') || CONTROL.test(text)) return null;
  if (text.startsWith('/') && !text.startsWith('//')) return text;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

const FEED_CONTENT_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/xml',
  'text/xml',
]);

/** feed.content_type: XML types only, charset pinned to utf-8. */
export function validateFeedContentType(result: unknown, fallback: string): string {
  const raw =
    typeof result === 'string'
      ? result
      : isRecord(result)
        ? result.type
        : undefined;
  if (typeof raw !== 'string') return fallback;
  const type = raw.split(';')[0].trim().toLowerCase();
  if (!FEED_CONTENT_TYPES.has(type)) return fallback;
  return `${type}; charset=utf-8`;
}

const FEED_HEAD_TAGS = new Set([
  'link',
  'atom:link',
  'image',
  'ttl',
  'copyright',
  'language',
  'generator',
  'docs',
  'managingeditor',
  'webmaster',
  'category',
  'sy:updateperiod',
  'sy:updatefrequency',
  'itunes:author',
  'itunes:summary',
]);
const FEED_HEAD_ATTRS = new Set(['href', 'rel', 'type', 'title']);

/**
 * feed.head: each plugin line is parsed and rebuilt from an allowlist
 * of feed-head elements/attributes with escaped values. Script, event
 * handlers, javascript:/data: URLs, and anything unparsable are
 * dropped; at most 20 lines survive.
 */
export function sanitizeFeedHeadLines(result: unknown): string[] {
  const raw = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.lines)
      ? result.lines
      : null;
  if (!raw) return [];
  const lines: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > 500 || CONTROL.test(item)) continue;
    const match =
      /^<([a-z][a-z0-9:_-]*)((?:\s+[a-z][a-z0-9:_-]*="[^"<>]*")*)\s*(?:\/>|>([^<>]*)<\/\1>)$/i.exec(
        item.trim(),
      );
    if (!match) continue;
    const tag = match[1].toLowerCase();
    if (!FEED_HEAD_TAGS.has(tag)) continue;
    const attrs: string[] = [];
    let valid = true;
    for (const attr of match[2].matchAll(/([a-z][a-z0-9:_-]*)="([^"<>]*)"/gi)) {
      const name = attr[1].toLowerCase();
      const value = attr[2];
      if (!FEED_HEAD_ATTRS.has(name)) {
        valid = false;
        break;
      }
      if (name === 'href' && !safeHttpOrRelativeUrl(value)) {
        valid = false;
        break;
      }
      attrs.push(`${name}="${escapeHookHtml(value.slice(0, 500))}"`);
    }
    if (!valid) continue;
    const attrText = attrs.length ? ` ${attrs.join(' ')}` : '';
    const text = (match[3] ?? '').trim().slice(0, 300);
    lines.push(
      text
        ? `<${tag}${attrText}>${escapeHookHtml(text)}</${tag}>`
        : `<${tag}${attrText} />`,
    );
    if (lines.length >= 20) break;
  }
  return lines;
}

/**
 * sitemap.query: a plugin may only narrow the limit and pick an order
 * from the core allowlist for that sitemap kind. Visibility clauses
 * (published + public + current site) are built by core after this and
 * cannot be widened through the filter.
 */
export function narrowSitemapQuery(
  core: { limit: number; order: string },
  result: unknown,
  allowedOrders: string[],
): { limit: number; order: string } {
  const raw = isRecord(result)
    ? isRecord(result.query)
      ? result.query
      : result
    : null;
  if (!raw) return core;
  const limitRaw = typeof raw.limit === 'number' ? Math.trunc(raw.limit) : NaN;
  const limit =
    Number.isFinite(limitRaw) && limitRaw >= 1
      ? Math.min(core.limit, limitRaw)
      : core.limit;
  const order =
    typeof raw.order === 'string' && allowedOrders.includes(raw.order)
      ? raw.order
      : core.order;
  return { limit, order };
}

/** Core robots.txt text (mirrors the previous web robots route). */
export function coreRobotsTxt(isPublic: boolean, siteUrl: string | null): string {
  if (!isPublic) return 'User-agent: *\nDisallow: /\n';
  const lines = [
    'User-agent: *',
    'Allow: /',
    // /search stays crawlable so crawlers can see its noindex meta.
    'Disallow: /admin',
    'Disallow: /admin/',
    'Disallow: /api/',
  ];
  if (siteUrl) lines.push('', `Sitemap: ${siteUrl.replace(/\/$/, '')}/sitemap.xml`);
  return `${lines.join('\n')}\n`;
}

const ROBOTS_DIRECTIVES = new Set([
  'user-agent',
  'allow',
  'disallow',
  'sitemap',
  'crawl-delay',
  'host',
]);

/**
 * robots_txt: directive-allowlisted lines only. When the blog is
 * private the result can never remove the disallow: `Allow: /` lines
 * are stripped and a `Disallow: /` block is guaranteed present.
 */
export function validateRobotsTxt(
  coreText: string,
  result: unknown,
  isPublic: boolean,
): string {
  const raw =
    typeof result === 'string'
      ? result
      : isRecord(result)
        ? result.text
        : undefined;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 10_000) return coreText;
  const lines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim().slice(0, 500);
    if (!trimmed) {
      lines.push('');
      continue;
    }
    if (trimmed.startsWith('#')) {
      if (!CONTROL.test(trimmed)) lines.push(trimmed);
      continue;
    }
    const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(trimmed);
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const value = match[2].trim();
    if (!ROBOTS_DIRECTIVES.has(directive) || CONTROL.test(value)) continue;
    if ((directive === 'allow' || directive === 'disallow') && value && !value.startsWith('/')) {
      continue;
    }
    if (!isPublic && directive === 'allow' && value === '/') continue;
    lines.push(`${match[1]}: ${value}`);
    if (lines.length >= 200) break;
  }
  let text = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  if (!text.trim()) return coreText;
  if (!isPublic && !/^disallow:\s*\/\s*$/im.test(text)) {
    text = `${text}\nUser-agent: *\nDisallow: /\n`;
  }
  return text;
}

export interface OembedProviderLike {
  name: string;
  hosts: string[];
  endpoint: string;
}

/**
 * oembed.providers: intersect with the hard provider allowlist by exact
 * name + endpoint. Plugin-invented providers, hosts, or endpoints are
 * discarded and the core entry is used; a valid empty list disables
 * known-provider resolution. Invalid shape keeps the core list.
 */
export function intersectOembedProviders<T extends OembedProviderLike>(
  core: T[],
  result: unknown,
): T[] {
  const raw = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.providers)
      ? result.providers
      : null;
  if (!raw) return [...core];
  const wanted = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      wanted.add(item.trim().toLowerCase());
    } else if (isRecord(item) && typeof item.name === 'string') {
      const endpoint = typeof item.endpoint === 'string' ? item.endpoint.trim() : '';
      wanted.add(`${item.name.trim().toLowerCase()}|${endpoint}`);
    }
  }
  return core.filter(
    (provider) =>
      wanted.has(provider.name.toLowerCase()) ||
      wanted.has(`${provider.name.toLowerCase()}|${provider.endpoint}`),
  );
}

const OEMBED_DATA_FIELDS = [
  'version',
  'type',
  'provider_name',
  'provider_url',
  'title',
  'author_name',
  'author_url',
  'width',
  'height',
  'cache_age',
  'thumbnail_url',
  'thumbnail_width',
  'thumbnail_height',
] as const;

/**
 * oembed.data: re-picked against the core field allowlist. `version`,
 * `type`, and the core embed `html` are pinned — plugin-supplied html
 * or script fields are stripped, never served — URLs must be http(s),
 * dimensions are clamped, and unknown fields are dropped.
 */
export function sanitizeOembedData(
  core: Record<string, unknown>,
  result: unknown,
): Record<string, unknown> {
  const candidate = isRecord(result)
    ? isRecord(result.data)
      ? result.data
      : result
    : null;
  const out: Record<string, unknown> = {};
  for (const field of OEMBED_DATA_FIELDS) {
    if (!(field in core) && !(candidate && field in candidate)) continue;
    const coreValue = core[field];
    const value = candidate?.[field];
    if (field === 'version' || field === 'type') {
      out[field] = coreValue;
    } else if (field.endsWith('_url')) {
      const safe = typeof value === 'string' ? safeHttpOrRelativeUrl(value) : null;
      if (safe) out[field] = safe;
      else if (coreValue !== undefined) out[field] = coreValue;
    } else if (field === 'width' || field === 'height' || field.startsWith('thumbnail_')) {
      const parsed = typeof value === 'number' ? Math.trunc(value) : NaN;
      out[field] =
        Number.isFinite(parsed) && parsed > 0
          ? Math.min(2000, parsed)
          : coreValue;
    } else if (field === 'cache_age') {
      const parsed = typeof value === 'number' ? Math.trunc(value) : NaN;
      out[field] =
        Number.isFinite(parsed) && parsed >= 0 ? Math.min(86_400, parsed) : coreValue;
    } else {
      out[field] =
        typeof value === 'string' ? value.trim().slice(0, 500) : coreValue;
    }
  }
  if (typeof core.html === 'string') out.html = core.html;
  return out;
}

/**
 * embed.html: sanitized AFTER the filter with the existing kses
 * allowlist, so script/iframe/event-handler markup a plugin returns
 * never reaches the response. An empty sanitized result keeps core.
 */
export function sanitizeEmbedHtml(result: unknown, fallbackHtml: string): string {
  const raw =
    typeof result === 'string'
      ? result
      : isRecord(result)
        ? result.html
        : undefined;
  if (typeof raw !== 'string') return kses(fallbackHtml);
  const cleaned = kses(raw.slice(0, 10_000));
  return cleaned.trim() ? cleaned : kses(fallbackHtml);
}

/** date_link: relative archive path only. */
export function validateDateLink(result: unknown, fallback: string): string {
  return safeRelativePath(result, fallback);
}
