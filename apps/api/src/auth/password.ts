import { createHash } from 'node:crypto';
import * as bcrypt from 'bcryptjs';

/**
 * Password hashing that does not silently truncate at bcrypt's
 * 72-byte input limit. Passwords within the limit hash exactly as
 * before, so existing hashes keep verifying. Longer passwords are
 * pre-hashed with SHA-256 first; verification accepts both forms so a
 * legacy truncated hash still matches once and can be upgraded.
 */
const BCRYPT_MAX_BYTES = 72;

function preHash(password: string): string {
  return createHash('sha256').update(password, 'utf8').digest('base64');
}

export function passwordNeedsPreHash(password: string): boolean {
  return Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_BYTES;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(passwordNeedsPreHash(password) ? preHash(password) : password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!passwordNeedsPreHash(password)) return bcrypt.compare(password, hash);
  if (await bcrypt.compare(preHash(password), hash)) return true;
  // Legacy hash of a long password: bcrypt truncated it, so the raw
  // comparison still succeeds. Callers rehash on success.
  return bcrypt.compare(password, hash);
}

/** True when a successful verification used the legacy truncated form. */
export async function verifyPasswordUpgradable(
  password: string,
  hash: string,
): Promise<{ ok: boolean; upgrade: boolean }> {
  if (!passwordNeedsPreHash(password)) {
    return { ok: await bcrypt.compare(password, hash), upgrade: false };
  }
  if (await bcrypt.compare(preHash(password), hash)) return { ok: true, upgrade: false };
  const legacy = await bcrypt.compare(password, hash);
  return { ok: legacy, upgrade: legacy };
}

/** Password-reset tokens are stored only as this hash. */
export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
