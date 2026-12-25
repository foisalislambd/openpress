import { createHash } from 'crypto';
import { compareVersions } from './package-signature';

/**
 * OpenPress package registry feed (directory), format v1.
 *
 * A registry is a single JSON document an operator can host anywhere
 * (static file, GitHub repo, own server). There is no default official
 * registry yet: `registryUrl` starts empty and the admin browse screen
 * explains how to point it at a feed. Example document:
 *
 * {
 *   "format": "openpress-registry",
 *   "version": 1,
 *   "name": "Community registry",
 *   "packages": [
 *     {
 *       "kind": "plugin",                  // or "theme"
 *       "id": "seo",
 *       "name": "SEO",
 *       "version": "1.2.0",
 *       "description": "…",
 *       "author": "…",
 *       "homepage": "https://…",
 *       "tags": ["seo"],
 *       "downloadUrl": "https://…/seo-1.2.0.zip",
 *       "sha256": "<hex sha256 of the zip bytes>",
 *       "signature": "signed" | "unsigned",   // informational; the real
 *                                             // check is the package's own
 *                                             // openpress-signature.json
 *       "permissions": ["content:read"],      // plugins: shown pre-install
 *       "screenshots": ["https://…/shot.png"],
 *       "requires": { "openpress": ">=1.1.0" }
 *     }
 *   ]
 * }
 *
 * The feed is untrusted input: every field is validated and capped here,
 * downloads go through the SSRF-safe outbound client, the zip hash must
 * match before staging, and install still passes the stage→review→commit
 * flow (permissions + signature status shown to a human).
 */

export type RegistryKind = 'plugin' | 'theme';

export interface RegistryPackage {
  kind: RegistryKind;
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string | null;
  tags: string[];
  downloadUrl: string;
  sha256: string | null;
  signature: 'signed' | 'unsigned' | 'unknown';
  permissions: string[];
  screenshots: string[];
  requires: Record<string, string>;
}

export interface RegistryFeed {
  name: string;
  packages: RegistryPackage[];
}

const ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_PACKAGES = 2000;

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function httpsUrl(value: unknown): string | null {
  const raw = text(value, 2048);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    // Downloads and screenshots must be https; a registry that points at
    // http or a private address is refused before any fetch happens.
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function stringList(value: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const entry = text(item, maxLen);
    if (entry && !out.includes(entry)) out.push(entry);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function parseRegistryFeed(raw: unknown): RegistryFeed {
  if (!raw || typeof raw !== 'object') throw new Error('Registry feed is not a JSON object');
  const doc = raw as Record<string, unknown>;
  if (doc.format !== 'openpress-registry') {
    throw new Error('Registry feed format must be "openpress-registry"');
  }
  if (doc.version !== 1) throw new Error('Unsupported registry feed version');
  if (!Array.isArray(doc.packages)) throw new Error('Registry feed has no packages list');
  const packages: RegistryPackage[] = [];
  const seen = new Set<string>();
  for (const entry of doc.packages.slice(0, MAX_PACKAGES)) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const kind = item.kind === 'theme' ? 'theme' : item.kind === 'plugin' ? 'plugin' : null;
    const id = text(item.id, 64).toLowerCase();
    const version = text(item.version, 40);
    const downloadUrl = httpsUrl(item.downloadUrl);
    if (!kind || !ID_RE.test(id) || !VERSION_RE.test(version) || !downloadUrl) continue;
    const key = `${kind}:${id}`;
    // Keep the newest entry when a feed lists a package twice.
    const existing = packages.findIndex((pkg) => `${pkg.kind}:${pkg.id}` === key);
    const sha = text(item.sha256, 64).toLowerCase();
    const requiresRaw =
      item.requires && typeof item.requires === 'object'
        ? (item.requires as Record<string, unknown>)
        : {};
    const pkg: RegistryPackage = {
      kind,
      id,
      name: text(item.name, 120) || id,
      version,
      description: text(item.description, 1000),
      author: text(item.author, 120),
      homepage: httpsUrl(item.homepage),
      tags: stringList(item.tags, 12, 40),
      downloadUrl,
      sha256: SHA256_RE.test(sha) ? sha : null,
      signature:
        item.signature === 'signed' ? 'signed' : item.signature === 'unsigned' ? 'unsigned' : 'unknown',
      permissions: stringList(item.permissions, 40, 64),
      screenshots: stringList(item.screenshots, 6, 2048).filter(
        (shot) => httpsUrl(shot) !== null,
      ),
      requires: Object.fromEntries(
        Object.entries(requiresRaw)
          .filter(([k, v]) => /^[a-z0-9-_]{1,40}$/.test(k) && typeof v === 'string')
          .slice(0, 8)
          .map(([k, v]) => [k, String(v).slice(0, 40)]),
      ),
    };
    if (existing >= 0) {
      if (compareVersions(packages[existing].version, version) < 0) packages[existing] = pkg;
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    packages.push(pkg);
  }
  return { name: text(doc.name, 120) || 'Package registry', packages };
}

export function filterRegistry(
  feed: RegistryFeed,
  query: { kind?: string; q?: string; tag?: string },
): RegistryPackage[] {
  const q = (query.q ?? '').trim().toLowerCase().slice(0, 80);
  const tag = (query.tag ?? '').trim().toLowerCase().slice(0, 40);
  return feed.packages
    .filter((pkg) => !query.kind || pkg.kind === query.kind)
    .filter((pkg) => !tag || pkg.tags.some((entry) => entry.toLowerCase() === tag))
    .filter(
      (pkg) =>
        !q ||
        pkg.id.includes(q) ||
        pkg.name.toLowerCase().includes(q) ||
        pkg.description.toLowerCase().includes(q) ||
        pkg.author.toLowerCase().includes(q) ||
        pkg.tags.some((entry) => entry.toLowerCase().includes(q)),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** True when the registry entry is newer than the installed version. */
export function registryUpdateAvailable(
  installedVersion: string | null | undefined,
  pkg: RegistryPackage,
): boolean {
  if (!installedVersion) return false;
  return compareVersions(installedVersion, pkg.version) < 0;
}
