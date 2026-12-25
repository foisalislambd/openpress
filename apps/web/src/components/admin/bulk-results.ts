// Per-item results for bulk admin actions (plugins bulk endpoint, theme
// bulk delete loop). Pure helpers, unit-tested in web-helpers.spec.mjs.

export interface BulkItemResult {
  id: string;
  ok: boolean;
  message?: string;
}

/**
 * Normalize a bulk endpoint response into per-item results. Accepts a bare
 * array or `{ results }` / `{ items }`, with items shaped
 * `{ id, ok|success|status, error|message }`. Ids the server did not report
 * on are surfaced as failures instead of being silently dropped.
 */
export function normalizeBulkResults(payload: unknown, requestedIds: string[]): BulkItemResult[] {
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? ((payload as { results?: unknown }).results as unknown[]) ??
        ((payload as { items?: unknown }).items as unknown[]) ??
        []
      : [];
  const byId = new Map<string, BulkItemResult>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const id = String(item.id ?? item.pluginId ?? item.themeId ?? '');
    if (!id) continue;
    const ok =
      item.ok === true ||
      item.success === true ||
      item.status === 'ok' ||
      item.status === 'success' ||
      (item.ok === undefined && item.success === undefined && !item.error);
    const message =
      typeof item.error === 'string'
        ? item.error
        : typeof item.message === 'string'
          ? item.message
          : undefined;
    byId.set(id, { id, ok: ok && !item.error, message });
  }
  return requestedIds.map(
    (id) => byId.get(id) ?? { id, ok: false, message: 'No result reported by the server' },
  );
}

/** One-line summary plus a line per failure, for the admin notice. */
export function describeBulkResults(
  actionLabel: string,
  results: BulkItemResult[],
  nameFor: (id: string) => string = (id) => id,
): { kind: 'success' | 'warning' | 'error'; lines: string[] } {
  const succeeded = results.filter((result) => result.ok);
  const failed = results.filter((result) => !result.ok);
  const lines = [
    `${actionLabel}: ${succeeded.length} of ${results.length} succeeded.`,
    ...failed.map(
      (result) => `${nameFor(result.id)}: ${result.message || 'failed'}`,
    ),
  ];
  return {
    kind: failed.length === 0 ? 'success' : succeeded.length === 0 ? 'error' : 'warning',
    lines,
  };
}
