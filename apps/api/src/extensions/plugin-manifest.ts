import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

/** Fallback kept in sync by `pnpm release:bump`. VERSION.md wins when it is on disk. */
const FALLBACK_OPENPRESS_VERSION = '1.3.1';

function readDeclaredVersion() {
  const candidates = [
    join(__dirname, '../../../../VERSION.md'),
    join(__dirname, '../../../VERSION.md'),
    join(process.cwd(), 'VERSION.md'),
    join(process.cwd(), '../../VERSION.md'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const labeled = /^Version:\s*(\S+)\s*$/m.exec(text);
    if (labeled) return labeled[1];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('<!--') || trimmed.startsWith('#')) continue;
      if (/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) return trimmed;
    }
  }
  return null;
}

export const OPENPRESS_VERSION = readDeclaredVersion() ?? FALLBACK_OPENPRESS_VERSION;

/**
 * Declared in plugin.json and enforced by the parent process before any
 * plugin RPC or registration is honoured (see plugin-calls.ts). Ordinary
 * hooks are available without a permission; sensitive hooks (mail, auth,
 * assistant, public-content rewriting) need the explicit permissions below,
 * and `authenticate` / `user_has_cap` are never available to plugins.
 */
export const PLUGIN_PERMISSIONS = [
  'content:read',
  /** Drafts, private/password content, and non-public metadata. Without it content:read is published+public only. */
  'content:read_private',
  'content:write',
  /** Update/meta/terms on content the plugin did not create. Without it writes are own-content only. */
  'content:write_others',
  'storage',
  'network:request',
  'email:send',
  'settings',
  'admin_menu',
  'rest',
  'assets',
  'widgets',
  'shortcodes',
  'blocks',
  /** Plugin-scoped collections. Not raw SQL. */
  'data',
  'cron',
  'users:read',
  'users:write',
  'comments',
  /** Guest email addresses in comments.list. Without it they are redacted. */
  'comments:read_private',
  /** Filter the wp_mail payload (recipients/subject/body) before sending. */
  'hooks:mail',
  /** Filter assistant.complete input (prompt + context). */
  'hooks:assistant',
  'media',
  'modeling',
  'i18n',
  /** Add fields to the public GraphQL schema. Resolvers run in the sandbox. */
  'graphql',
  /** Accepted so older manifests still parse. The sandbox does not expose raw SQL. */
  'database',
  'themes',
  'extensions',
  'sites',
  'privacy',
  'import',
  'export',
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  main: string;
  /** Semver range against OpenPress core, e.g. ">=0.1.0" or "^0.1.0". */
  requires?: { openpress?: string };
  permissions?: PluginPermission[];
  /** Other plugin ids that must be active first. */
  dependencies?: string[];
  /** Hosts ctx.http.fetch may call when network:request is declared. */
  allowedHosts?: string[];
  /**
   * Ports ctx.http.fetch may use. Default is 80 for http and 443 for https;
   * when declared, only these ports are allowed (shown at install review).
   */
  allowedPorts?: number[];
  /** When true, deleting the plugin also deletes its collections, migrations, and storage. */
  removeData?: boolean;
}

const ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

/** Ids a plugin may never claim: they namespace core cron hooks, storage, and settings. */
export const RESERVED_PLUGIN_IDS = new Set(['openpress', 'core', 'system', 'admin', 'default']);

export function isReservedPluginId(id: string) {
  return RESERVED_PLUGIN_IDS.has(id);
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/** Public suffixes where a wildcard would cover unrelated registrants. */
const BROAD_WILDCARD_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'com.br',
  'com.cn', 'com.tw', 'co.jp', 'co.kr', 'co.in', 'com.mx', 'com.sg', 'com.hk',
]);

/**
 * An allowedHosts entry is an exact hostname or `*.example.com` (at least two
 * labels after the wildcard, and not a public suffix). Bare `*`, `*.com`,
 * and single-label internal names are rejected: the review screen must show
 * a bounded set of hosts.
 */
export function isAllowedHostPattern(host: unknown): host is string {
  if (typeof host !== 'string' || host.length < 1 || host.length > 253) return false;
  const value = host.toLowerCase();
  if (value !== host || /[\s\\/@:?#[\]_]/.test(value)) return false;
  const wildcard = value.startsWith('*.');
  const bare = wildcard ? value.slice(2) : value;
  if (bare.includes('*')) return false;
  if (bare === 'localhost') return !wildcard;
  const labels = bare.split('.');
  if (labels.length < 2) return false;
  if (wildcard && (labels.length < 2 || BROAD_WILDCARD_SUFFIXES.has(bare))) return false;
  return labels.every(
    (label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
  );
}

export function parseVersion(version: string) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
}

function cmp(a: readonly number[], b: readonly number[]) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** Supports *, exact x.y.z, >=x.y.z, and ^x.y.z. Missing range is compatible. */
export function versionSatisfies(range: string | undefined, version = OPENPRESS_VERSION) {
  if (!range || range.trim() === '' || range.trim() === '*') return true;
  const current = parseVersion(version);
  if (!current) return false;
  const trimmed = range.trim();
  if (trimmed.startsWith('^')) {
    const base = parseVersion(trimmed.slice(1));
    if (!base) return false;
    const nextMajor = [base[0] + 1, 0, 0] as const;
    return cmp(current, base) >= 0 && cmp(current, nextMajor) < 0;
  }
  if (trimmed.startsWith('>=')) {
    const base = parseVersion(trimmed.slice(2));
    return Boolean(base) && cmp(current, base!) >= 0;
  }
  const exact = parseVersion(trimmed);
  return Boolean(exact) && cmp(current, exact!) === 0;
}

export function validatePluginManifest(manifest: PluginManifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('plugin.json must contain a JSON object');
  }
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id)) {
    throw new Error('plugin.json must contain a lowercase alphanumeric "id"');
  }
  if (isReservedPluginId(manifest.id)) {
    throw new Error(`Plugin id "${manifest.id}" is reserved`);
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 120) {
    throw new Error('plugin.json "name" must be a string of at most 120 characters');
  }
  if (typeof manifest.version !== 'string' || manifest.version.length > 64 || !SEMVER_RE.test(manifest.version)) {
    throw new Error('plugin.json "version" must be a semver string such as "1.2.3"');
  }
  if (manifest.description != null && (typeof manifest.description !== 'string' || manifest.description.length > 500)) {
    throw new Error('plugin.json "description" must be a string of at most 500 characters');
  }
  if (manifest.author != null && (typeof manifest.author !== 'string' || manifest.author.length > 120)) {
    throw new Error('plugin.json "author" must be a string of at most 120 characters');
  }
  if (typeof manifest.main !== 'string' || !manifest.main || manifest.main.length > 240) {
    throw new Error('plugin.json must contain a "main" path');
  }
  const mainSegments = manifest.main.split('/');
  if (
    manifest.main.startsWith('/') ||
    manifest.main.includes('\\') ||
    manifest.main.includes('\0') ||
    mainSegments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    mainSegments.includes('node_modules') ||
    manifest.main === 'plugin.json' ||
    manifest.main === 'openpress-signature.json' ||
    !/\.(?:js|cjs)$/.test(manifest.main)
  ) {
    throw new Error('Invalid "main" path');
  }
  const permissions = manifest.permissions ?? [];
  if (!Array.isArray(permissions) || permissions.length > PLUGIN_PERMISSIONS.length) {
    throw new Error('permissions must be an array');
  }
  for (const permission of permissions) {
    if (typeof permission !== 'string' || !PLUGIN_PERMISSIONS.includes(permission)) {
      throw new Error(`Unknown plugin permission "${permission}"`);
    }
  }
  const hosts = manifest.allowedHosts ?? [];
  if (!Array.isArray(hosts) || hosts.length > 50) throw new Error('allowedHosts must be an array of at most 50 hosts');
  for (const host of hosts) {
    if (!isAllowedHostPattern(host)) {
      throw new Error(
        `Invalid allowed host "${host}": use an exact hostname or a bounded wildcard such as "*.example.com"`,
      );
    }
  }
  const ports = manifest.allowedPorts ?? [];
  if (!Array.isArray(ports) || ports.length > 10) throw new Error('allowedPorts must be an array of at most 10 ports');
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid allowed port "${port}"`);
    }
  }
  const dependencies = manifest.dependencies ?? [];
  if (!Array.isArray(dependencies) || dependencies.length > 20) {
    throw new Error('dependencies must be an array of at most 20 plugin ids');
  }
  for (const dependency of dependencies) {
    if (typeof dependency !== 'string' || !ID_RE.test(dependency) || dependency === manifest.id) {
      throw new Error(`Invalid plugin dependency "${dependency}"`);
    }
  }
  if (manifest.requires != null && (typeof manifest.requires !== 'object' || Array.isArray(manifest.requires))) {
    throw new Error('requires must be an object');
  }
  const required = manifest.requires?.openpress;
  if (required != null && (typeof required !== 'string' || required.length > 64)) {
    throw new Error('requires.openpress must be a short version range string');
  }
  if (manifest.removeData != null && typeof manifest.removeData !== 'boolean') {
    throw new Error('removeData must be a boolean');
  }
  if (required && !versionSatisfies(required)) {
    throw new Error(
      `Plugin requires OpenPress ${required}, this core is ${OPENPRESS_VERSION}`,
    );
  }
}
