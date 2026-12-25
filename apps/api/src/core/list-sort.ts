/**
 * Whitelisted list sorting shared by the content / media / users / comments
 * list endpoints.
 *
 * Callers pass the raw `orderby` / `order` query values plus a fixed map of
 * accepted keys (including aliases) to SQL column expressions. Raw input is
 * only ever used as a lookup key into that map — it is never interpolated
 * into SQL. Unknown keys or directions fall back to the caller's current
 * default sort instead of erroring, matching WordPress list behaviour.
 */

export type SortDirection = 'ASC' | 'DESC';

export interface ResolvedSort {
  /** Canonical key that was applied (the default key on fallback). */
  key: string;
  direction: SortDirection;
  /** Fixed SQL fragment: `<column expr> <ASC|DESC>`. Safe to interpolate. */
  sql: string;
  /** True when the caller supplied a recognised `orderby`. */
  explicit: boolean;
}

/** `asc` / `desc` in any case; anything else is not a direction. */
export function normalizeSortDirection(value: unknown): SortDirection | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim().toLowerCase();
  if (clean === 'asc' || clean === 'ascending') return 'ASC';
  if (clean === 'desc' || clean === 'descending') return 'DESC';
  return undefined;
}

/** First non-empty string among alias params (`orderby` vs `orderBy`). */
export function pickOrderby(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return undefined;
}

export function resolveListSort(
  input: { orderby?: unknown; order?: unknown },
  columns: Record<string, string>,
  defaults: { key: string; direction: SortDirection },
): ResolvedSort {
  const requested =
    typeof input.orderby === 'string' ? input.orderby.trim().toLowerCase() : '';
  const explicit = requested.length > 0 && Object.prototype.hasOwnProperty.call(columns, requested);
  const key = explicit ? requested : defaults.key;
  const direction = normalizeSortDirection(input.order) ?? defaults.direction;
  return { key, direction, sql: `${columns[key]} ${direction}`, explicit };
}
