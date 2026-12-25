/**
 * Customizer changesets: a saved bundle of customizer settings that can
 * publish immediately or at a scheduled time (cron applies it).
 * Only customizer keys may ride in a changeset — a changeset must never
 * become a back door for arbitrary settings writes at cron time, when
 * no actor is present to re-check.
 */
export const CHANGESET_KEYS = [
  'siteTitle',
  'siteDescription',
  'siteLogo',
  'siteIcon',
  'headerImage',
  'backgroundImage',
  'themeMods',
  'globalStyles',
  'additionalCss',
] as const;

export type ChangesetStatus = 'draft' | 'scheduled' | 'applied' | 'cancelled';

export function sanitizeChangesetChanges(
  value: unknown,
): { ok: true; changes: Record<string, unknown> } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Changes must be an object of customizer settings' };
  }
  const record = value as Record<string, unknown>;
  const changes: Record<string, unknown> = {};
  for (const key of CHANGESET_KEYS) {
    if (key in record) changes[key] = record[key];
  }
  if (!Object.keys(changes).length) {
    return { ok: false, error: 'No customizer changes to save' };
  }
  if (JSON.stringify(changes).length > 100_000) {
    return { ok: false, error: 'Changeset is too large' };
  }
  return { ok: true, changes };
}

/** A schedule must be a real future time within a year. */
export function validateScheduleTime(
  value: unknown,
  now = Date.now(),
): { ok: true; at: Date } | { ok: false; error: string } {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, error: 'scheduledAt is required' };
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return { ok: false, error: 'scheduledAt is not a valid time' };
  if (at.getTime() <= now) return { ok: false, error: 'scheduledAt must be in the future' };
  if (at.getTime() > now + 366 * 24 * 60 * 60 * 1000) {
    return { ok: false, error: 'scheduledAt is too far in the future' };
  }
  return { ok: true, at };
}
