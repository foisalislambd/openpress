// Author/date archive link helpers for bylines. Pure and dependency-free.

/** /author/<slug> when a usable slug is present, else undefined. */
export function authorHref(author: { slug?: string | null } | null | undefined): string | undefined {
  const slug = typeof author?.slug === 'string' ? author.slug.trim() : '';
  return slug ? `/author/${encodeURIComponent(slug)}` : undefined;
}

/**
 * /date/YYYY/MM/DD for a publish timestamp, using the site timezone so the
 * archive day matches the displayed byline date. Undefined for bad dates.
 */
export function dateArchiveHref(
  date: string | null | undefined,
  timeZone?: string,
): string | undefined {
  if (!date) return undefined;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: timeZone || 'UTC',
    }).formatToParts(parsed);
    const get = (type: string) => parts.find((part) => part.type === type)?.value;
    const year = get('year');
    const month = get('month');
    const day = get('day');
    if (!year || !month || !day) return undefined;
    return `/date/${year}/${month}/${day}`;
  } catch {
    return undefined;
  }
}

/**
 * Page-number window for comment pagination: first, last and the current
 * page's neighbours, with '…' gaps. E.g. page 5 of 9 -> [1, '…', 4, 5, 6, '…', 9].
 */
export function pageWindow(page: number, totalPages: number): (number | '…')[] {
  if (totalPages <= 7) {
    return Array.from({ length: Math.max(0, totalPages) }, (_, i) => i + 1);
  }
  const wanted = [1, page - 1, page, page + 1, totalPages]
    .filter((value, index, list) => value >= 1 && value <= totalPages && list.indexOf(value) === index)
    .sort((a, b) => a - b);
  const window: (number | '…')[] = [];
  for (const value of wanted) {
    const last = window[window.length - 1];
    if (typeof last === 'number' && value - last > 1) window.push('…');
    window.push(value);
  }
  return window;
}
