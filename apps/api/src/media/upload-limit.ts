/**
 * Upload-size limit resolution (WP-parity P9 residual).
 *
 * The network admin sets `uploadLimitMb` (global settings row, 1-512 MB,
 * default 25). A site may store its own `uploadLimitMb` in site_options;
 * the site value can only lower the network ceiling, never raise it, so a
 * subsite admin cannot exceed what the network admin allowed. The media
 * pipeline enforces the effective limit for the current site on every
 * upload (including avatars, which go through MediaService.create).
 */

export const DEFAULT_UPLOAD_LIMIT_MB = 25;
export const MAX_UPLOAD_LIMIT_MB = 512;

function clampMb(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(MAX_UPLOAD_LIMIT_MB, Math.max(1, Math.floor(parsed)));
}

export function resolveUploadLimitMb(input: {
  network?: unknown;
  site?: unknown;
}): number {
  const network = clampMb(input.network) ?? DEFAULT_UPLOAD_LIMIT_MB;
  const site = clampMb(input.site);
  return site === null ? network : Math.min(network, site);
}

export function uploadLimitBytes(limitMb: number): number {
  return limitMb * 1024 * 1024;
}

/** Clear, user-facing rejection naming the limit that was exceeded. */
export function uploadTooLargeMessage(sizeBytes: number, limitMb: number): string {
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
  // A plugin may lower the limit below 1 MB (upload_size_limit filter),
  // so the effective limit can be fractional.
  const limit =
    limitMb < 1 ? `${Math.max(1, Math.round(limitMb * 1024))} KB` : `${Number(limitMb.toFixed(2))} MB`;
  return `File is ${sizeMb} MB, which exceeds the ${limit} upload limit for this site`;
}
