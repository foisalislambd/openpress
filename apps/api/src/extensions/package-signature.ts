import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'crypto';

export interface PackageFile {
  path: string;
  data: Buffer;
}

export interface PackageSignature {
  version: 1;
  algorithm: 'ed25519';
  keyId: string;
  hash: string;
  signature: string;
}

const SIG_NAME = 'openpress-signature.json';

/**
 * Stable hash of every file except the signature itself. The canonical form
 * is length-prefixed (file count, then per file: path byte length, path,
 * content byte length, content sha256 hex) so filenames containing newlines
 * or backslashes cannot make two different file sets hash alike. Note: this
 * changed the hash format; packages signed with the old line-joined form
 * verify as invalid and must be re-signed.
 */
export function hashPackageFiles(files: PackageFile[]) {
  const entries = files
    .filter((file) => file.path !== SIG_NAME && file.path.length > 0)
    .map((file) => ({
      path: file.path.replace(/\\/g, '/').replace(/^\/+/, ''),
      size: file.data.length,
      hex: createHash('sha256').update(file.data).digest('hex'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  const prefix = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value >>> 0, 0);
    return buffer;
  };
  hash.update(prefix(entries.length));
  for (const entry of entries) {
    const pathBytes = Buffer.from(entry.path, 'utf8');
    hash.update(prefix(pathBytes.length));
    hash.update(pathBytes);
    hash.update(prefix(entry.size));
    hash.update(entry.hex, 'utf8');
  }
  return hash.digest('hex');
}

export function createSigningKey(name = 'openpress') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { name, publicPem, privatePem, keyId: keyIdOf(publicPem) };
}

export function keyIdOf(publicPem: string) {
  return createHash('sha256').update(publicPem).digest('hex').slice(0, 16);
}

export function signPackageHash(privatePem: string, hash: string): PackageSignature {
  const key = createPrivateKey(privatePem);
  const signature = sign(null, Buffer.from(hash), key).toString('base64');
  const publicPem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
  return { version: 1, algorithm: 'ed25519', keyId: keyIdOf(publicPem), hash, signature };
}

/** Returns false (never throws) for malformed keys, signatures, or shapes. */
export function verifyPackageHash(publicPem: string, hash: string, signature: PackageSignature) {
  try {
    if (!signature || typeof signature !== 'object') return false;
    if (signature.version !== 1 || signature.algorithm !== 'ed25519') return false;
    if (typeof signature.hash !== 'string' || signature.hash !== hash) return false;
    if (typeof signature.keyId !== 'string' || signature.keyId !== keyIdOf(publicPem)) return false;
    if (typeof signature.signature !== 'string' || signature.signature.length > 512) return false;
    const raw = Buffer.from(signature.signature, 'base64');
    // An Ed25519 signature is exactly 64 bytes; reject anything else up front.
    if (raw.length !== 64) return false;
    return verify(null, Buffer.from(hash), createPublicKey(publicPem), raw);
  } catch {
    return false;
  }
}

/**
 * Semver comparison including prerelease precedence (1.0.0-beta < 1.0.0,
 * numeric identifiers compare numerically and sort before alphanumeric).
 * Build metadata is ignored. Unparseable input compares as 0.0.0.
 */
export function compareVersions(left: string, right: string) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function parseSemver(value: string) {
  const text = String(value ?? '').trim().split('+')[0];
  const dash = text.indexOf('-');
  const corePart = dash === -1 ? text : text.slice(0, dash);
  const prereleasePart = dash === -1 ? '' : text.slice(dash + 1);
  const core = corePart.split('.').map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  });
  while (core.length < 3) core.push(0);
  return {
    core: core.slice(0, 3),
    prerelease: prereleasePart ? prereleasePart.split('.').filter(Boolean) : [],
  };
}

export const SIGNATURE_FILE = SIG_NAME;
