// List endpoints are moving to server-side pagination. The expected shape
// is the shared Paginated<T>: { items, total, page, perPage, totalPages }
// (packages/shared). Older API builds return a bare array instead; every
// caller normalizes through here so either shape renders instead of
// crashing on `.filter`/`.length` of an object (or vice versa).

export interface NormalizedPage<T> {
  items: T[];
  /** Total rows across all pages; for a bare array this is its length. */
  total: number;
  totalPages: number;
  /** True when the API returned the paginated object shape. */
  serverPaged: boolean;
  /**
   * Optional per-group counts the API may attach (users list: role ->
   * count, e.g. { ADMIN: 2, EDITOR: 5 }). Absent on older API builds.
   */
  counts?: Record<string, number>;
}

function normalizeCounts(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
      counts[key] = Math.floor(count);
    }
  }
  return Object.keys(counts).length ? counts : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteCount(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

export function normalizePage<T>(data: unknown, perPage: number): NormalizedPage<T> {
  if (Array.isArray(data)) {
    return {
      items: data as T[],
      total: data.length,
      totalPages: Math.max(1, Math.ceil(data.length / Math.max(1, perPage))),
      serverPaged: false,
    };
  }
  if (isRecord(data) && Array.isArray(data.items)) {
    const items = data.items as T[];
    const total = finiteCount(data.total, items.length);
    const size = Math.max(1, finiteCount(data.perPage, perPage) || perPage);
    return {
      items,
      total,
      totalPages: Math.max(1, finiteCount(data.totalPages, Math.ceil(total / size))),
      serverPaged: true,
      counts: normalizeCounts(data.counts),
    };
  }
  // Unknown shape: render an empty list rather than crash the screen.
  return { items: [], total: 0, totalPages: 1, serverPaged: false };
}

/** Items only, for callers that do not page (selects, lookups, widgets). */
export function listItems<T>(data: unknown): T[] {
  return normalizePage<T>(data, Number.MAX_SAFE_INTEGER).items;
}
