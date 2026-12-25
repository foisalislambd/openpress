// Conversions between a UTC ISO timestamp (as stored by the API) and the
// local wall-clock string a `datetime-local` input expects/produces
// (`YYYY-MM-DDTHH:mm`). The input value is interpreted in the browser's
// local timezone, so both directions go through `Date` local-time handling
// instead of slicing/reinterpreting the UTC string.

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** UTC ISO string -> local `datetime-local` value. Empty/invalid -> ''. */
export function utcIsoToDatetimeLocal(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Local `datetime-local` value -> UTC ISO string. Empty/invalid -> null. */
export function datetimeLocalToUtcIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/.exec(trimmed);
  if (!match) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  // Reject overflow values (e.g. Feb 30) and nonexistent local times
  // (DST gaps) that `Date` would silently roll over to a different time.
  const [, year, month, day, hours, minutes, seconds] = match;
  if (
    date.getFullYear() !== Number(year) ||
    date.getMonth() + 1 !== Number(month) ||
    date.getDate() !== Number(day) ||
    date.getHours() !== Number(hours) ||
    date.getMinutes() !== Number(minutes) ||
    date.getSeconds() !== Number(seconds ?? 0)
  ) {
    return null;
  }
  return date.toISOString();
}
