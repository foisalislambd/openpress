// Pure helpers for the public author/date archives, comment pagination and
// speculation rules. Dependency-free so node:test can import them directly.

export interface DateArchive {
  year: number;
  month?: number;
  day?: number;
  /** Canonical path, e.g. /date/2020/05/14 */
  path: string;
  /** Query params for the public content list (zero-padded month/day). */
  params: { year: string; month?: string; day?: string };
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function daysInMonth(year: number, month: number): number {
  // Day 0 of the next month is the last day of this one (leap years included).
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Validate /date/[...parts] segments: [year], [year, month] or
 * [year, month, day]. Returns null for anything else (caller 404s).
 * Month/day may be given unpadded; the canonical path is zero-padded.
 */
export function parseDateArchive(parts: string[] | undefined): DateArchive | null {
  if (!parts || parts.length < 1 || parts.length > 3) return null;
  const [yearPart, monthPart, dayPart] = parts;
  if (!/^\d{4}$/.test(yearPart)) return null;
  const year = Number(yearPart);
  if (year < 1900 || year > 2100) return null;

  let month: number | undefined;
  if (monthPart !== undefined) {
    if (!/^\d{1,2}$/.test(monthPart)) return null;
    month = Number(monthPart);
    if (month < 1 || month > 12) return null;
  }

  let day: number | undefined;
  if (dayPart !== undefined) {
    if (month === undefined || !/^\d{1,2}$/.test(dayPart)) return null;
    day = Number(dayPart);
    if (day < 1 || day > daysInMonth(year, month)) return null;
  }

  const segments = [String(year)];
  const params: DateArchive['params'] = { year: String(year) };
  if (month !== undefined) {
    segments.push(pad(month));
    params.month = pad(month);
  }
  if (day !== undefined) {
    segments.push(pad(day));
    params.day = pad(day);
  }
  return { year, month, day, path: `/date/${segments.join('/')}`, params };
}

/** Human title for a date archive, e.g. "May 14, 2020" / "May 2020" / "2020". */
export function dateArchiveTitle(archive: DateArchive, locale?: string): string {
  if (archive.month === undefined) return String(archive.year);
  let monthName = MONTH_NAMES[archive.month - 1];
  if (locale) {
    try {
      monthName = new Intl.DateTimeFormat(locale, {
        month: 'long',
        timeZone: 'UTC',
      }).format(new Date(Date.UTC(archive.year, archive.month - 1, 1)));
    } catch {
      // Unknown locale: keep the English month name.
    }
  }
  return archive.day === undefined
    ? `${monthName} ${archive.year}`
    : `${monthName} ${archive.day}, ${archive.year}`;
}

/** Parent period path for breadcrumb links, or null at the year level. */
export function dateArchiveParent(archive: DateArchive): string | null {
  if (archive.day !== undefined && archive.month !== undefined) {
    return `/date/${archive.year}/${pad(archive.month)}`;
  }
  if (archive.month !== undefined) return `/date/${archive.year}`;
  return null;
}

/** Parse a 1-based page query param; anything invalid is page 1. */
export function parsePageParam(value: string | undefined): number {
  const page = Math.floor(Number(value));
  return Number.isFinite(page) && page >= 1 ? Math.min(page, 1000) : 1;
}

/**
 * Public comment page size: the discussion setting when set (> 0), else 20.
 * The API default (commentPageSize 0) means "no pagination"; the public
 * list still paginates at 20 so long threads stay navigable.
 */
export function commentPageSize(settings: Record<string, unknown>): number {
  const size = Math.floor(Number(settings.commentPageSize));
  return Number.isFinite(size) && size > 0 ? Math.min(size, 200) : 20;
}

/**
 * Speculation rules for public pages: prefetch same-origin links at
 * moderate eagerness (hover/pointerdown proximity), never admin, API or
 * logout URLs, and never download links.
 */
export function speculationRules(): Record<string, unknown> {
  return {
    prefetch: [
      {
        where: {
          and: [
            { href_matches: '/*' },
            {
              not: {
                href_matches: [
                  '/admin',
                  '/admin/*',
                  '/api',
                  '/api/*',
                  '/logout',
                  '/logout/*',
                  '/*logout*',
                ],
              },
            },
            { not: { selector_matches: 'a[download]' } },
          ],
        },
        eagerness: 'moderate',
      },
    ],
  };
}
