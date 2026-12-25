const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Validates a plugin-bridge REST path and returns its normalized form, or
 * null. The frame runs sandboxed with an opaque origin; the parent executes
 * the call with admin credentials, so the path must stay inside the
 * plugin's own REST namespace no matter how it is encoded.
 *
 * Every segment is percent-decoded and rejected if it decodes to `.`/`..`,
 * contains `/`, `\\` or control characters, or is empty (which also kills
 * `//`). Surviving segments are re-encoded, so the string handed to fetch
 * can never be reinterpreted by the WHATWG URL parser into a different
 * path (the old `%2e%2e` escape). A query string is allowed but rebuilt
 * through URLSearchParams; fragments are rejected.
 */
export function normalizeBridgePath(path: unknown, pluginId?: string): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 2048) return null;
  if (path.includes('#') || path.includes('\\')) return null;
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : path.slice(queryIndex + 1);
  if (pathname.startsWith('//')) return null;
  const rawSegments = pathname.split('/').slice(1);
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const raw = rawSegments[i];
    if (raw === '') {
      // A single trailing slash is fine; empty segments elsewhere are not.
      if (i === rawSegments.length - 1 && (segments.length > 0 || pathname === '/')) continue;
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      /[\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return null;
    }
    segments.push(encodeURIComponent(decoded));
  }
  const normalized = segments.length === 0 ? '/' : `/${segments.join('/')}${pathname.endsWith('/') ? '/' : ''}`;
  if (pluginId !== undefined) {
    if (!pluginId || pluginId.includes('/') || pluginId.includes('\\')) return null;
    const prefix = `/api/plugins/${encodeURIComponent(pluginId)}/rest`;
    const resolved = new URL(`${prefix}${normalized}`, 'http://openpress.invalid');
    if (!resolved.pathname.startsWith(`${prefix}/`)) return null;
  }
  if (!query) return normalized;
  const params = new URLSearchParams(query);
  const rebuilt = params.toString();
  return rebuilt ? `${normalized}?${rebuilt}` : normalized;
}

export function readBridgeCall(data: unknown, pluginId?: string) {
  if (!data || typeof data !== 'object') return null;
  const record = data as { type?: unknown; id?: unknown; method?: unknown; path?: unknown; body?: unknown };
  if (record.type !== 'openpress:call') return null;
  const id = typeof record.id === 'string' ? record.id.slice(0, 40) : '';
  const method = typeof record.method === 'string' ? record.method.toUpperCase() : '';
  const path = normalizeBridgePath(record.path, pluginId);
  if (!id || !METHODS.has(method) || !path) return null;
  if (record.body !== undefined) {
    try {
      if (JSON.stringify(record.body).length > 1_000_000) return null;
    } catch {
      return null;
    }
  }
  return { id, method, path, body: record.body };
}

export function readBlockChange(data: unknown, keys: string[]) {
  if (!data || typeof data !== 'object') return null;
  const record = data as { type?: unknown; attributes?: unknown };
  if (record.type !== 'openpress:block-change' || !record.attributes || typeof record.attributes !== 'object') return null;
  const source = record.attributes as Record<string, unknown>;
  const next: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    if (!(key in source)) continue;
    const value = source[key];
    if (typeof value === 'string') next[key] = value.slice(0, 5000);
    else if (typeof value === 'boolean') next[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
  }
  return next;
}
