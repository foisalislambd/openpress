import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import AdmZip from 'adm-zip';
import { buildSync, type Plugin } from 'esbuild';
import { execFileSync } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { tmpdir } from 'os';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, join, resolve, sep } from 'path';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { currentSiteId } from '../sites/site-context';
import { ADMIN_FIELD_TYPES, type ThemeSetting } from './admin-fields';
import { mergeThemeManifest } from './theme-merge';
import {
  sanitizeStyleVariations,
  sanitizeThemeDesign,
  type StyleVariation,
  type ThemeDesign,
} from '../themes/design';
import {
  hashPackageFiles,
  SIGNATURE_FILE,
  verifyPackageHash,
  type PackageSignature,
} from './package-signature';
import {
  sanitizeThemeHtml,
  sanitizeThemeTokens,
  themeCssError,
  validateThemeTokens,
} from './theme-html-sanitize';

export {
  escapeHtml,
  isSafeThemeUrl,
  isValidThemeToken,
  sanitizeThemeHtml,
  themeCssError,
  themeTemplateHasActiveContent,
  validateThemeTokens,
} from './theme-html-sanitize';

export type { ThemeSetting } from './admin-fields';

export interface ThemeManifestFile {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  // runtime-v1: design-token theme (theme.json + style.css)
  // template-v1: HTML templates with escaped {{values}}, allowlist-sanitized
  //   on the server and again in the web renderer. No code execution.
  // react-v1: full-code React theme, i.e. trusted admin code. Install, build
  //   and bundle serving all require the code-theme policy to be enabled
  //   (OPENPRESS_CODE_THEMES; see codeThemesEnabled).
  engine: 'runtime-v1' | 'template-v1' | 'react-v1';
  tokens?: Record<string, string>;
  entry?: string;
  /** npm packages a react-v1 theme imports. Installed only when THEME_INSTALL_DEPS=true. */
  dependencies?: Record<string, string>;
  templates?: string[];
  /** Another installed theme id. Missing templates are read from the parent. */
  parent?: string;
  templateParts?: string[];
  menuLocations?: { id: string; label: string }[];
  widgetAreas?: string[];
  /**
   * Customizer fields: the AdminField contract (see admin-fields.ts), plus
   * legacy `string`/`boolean` types that render as text/checkbox.
   */
  settings?: ThemeSetting[];
  patterns?: { name: string; title: string; blocks?: unknown[] }[];
  styles?: { block: string; name: string; label: string }[];
  design?: ThemeDesign;
  variations?: StyleVariation[];
}

export const THEMES_STORE_DIR = resolve(process.cwd(), 'themes-store');
const ID_RE = /^[a-z0-9][a-z0-9-_]{0,40}$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const MANIFEST_MAX_BYTES = 256_000;
const TEMPLATE_MAX_BYTES = 1_000_000;
const BUNDLE_MAX_BYTES = 5_000_000;

/** Ids that must never be an installed theme (built-in theme, routes, core). */
export const RESERVED_THEME_IDS = new Set([
  'admin', 'api', 'core', 'default', 'installed', 'openpress', 'system',
  'themes', 'upload', 'www',
]);

/**
 * Same policy as the web code-theme loader (apps/web/src/lib/code-theme-policy.ts):
 * OPENPRESS_CODE_THEMES=1/true enables; anything else (including unset, in
 * every environment) disables. The API applies it at install/build
 * and bundle-serving time so a react-v1 theme cannot be planted while the
 * operator believes code themes are off.
 */
export function codeThemesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.OPENPRESS_CODE_THEMES;
  return flag === '1' || flag === 'true';
}

/* --- Manifest validation -------------------------------------------------- */

const MANIFEST_KEYS = new Set([
  'author', 'dependencies', 'description', 'design', 'engine', 'entry', 'id',
  'menuLocations', 'name', 'parent', 'patterns', 'settings', 'styles',
  'templateParts', 'templates', 'tokens', 'variations', 'version', 'widgetAreas',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCleanString(value: unknown, max: number, min = 0): value is string {
  return (
    typeof value === 'string' &&
    value.length >= min &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function stringList(value: unknown, maxItems: number, pattern: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((item) => typeof item === 'string' && pattern.test(item)) &&
    new Set(value).size === value.length
  );
}

/** Strict relative entry path for a react-v1 theme. */
export function isValidThemeEntryPath(entry: unknown): entry is string {
  if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200) return false;
  if (entry.includes('\\') || entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) return false;
  const segments = entry.split('/');
  if (segments.length > 8) return false;
  if (!segments.every((segment) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment))) return false;
  return /\.(?:js|jsx|ts|tsx|mjs)$/.test(entry);
}

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9-_.]*\/)?[a-z0-9][a-z0-9-_.]*$/;
const PACKAGE_VERSION_RE = /^[\^~]?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Dependencies must be plain registry packages pinned to a semver version or
 * ^/~ range. No file:/git:/http:/npm:/workspace: specifiers, no `*`/`latest`,
 * and react/react-dom are provided by the host, never installed.
 */
export function plainPackages(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 20) return false;
  return entries.every(
    ([name, version]) =>
      PACKAGE_NAME_RE.test(name) &&
      name !== 'react' &&
      name !== 'react-dom' &&
      typeof version === 'string' &&
      PACKAGE_VERSION_RE.test(version),
  );
}

const THEME_SETTING_KEYS = new Set([
  'key', 'type', 'label', 'default', 'options', 'min', 'max', 'step', 'placeholder', 'help',
]);
const THEME_SETTING_TYPES = new Set<string>([...ADMIN_FIELD_TYPES, 'string', 'boolean']);
/** Key shape themeMods persistence accepts (settings.service sanitizeThemeMods). */
const THEME_SETTING_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/;

/**
 * One customizer setting: the AdminField contract the customizer renderer
 * already implements, validated allowlist-style. Legacy `string`/`boolean`
 * types stay accepted (render as text/checkbox). Every string is capped;
 * `default` may carry newlines for textarea/code fields.
 */
export function themeSettingError(setting: unknown): string | null {
  const invalid = 'Each setting needs a key and optional AdminField type, label, default, options, min, max, step, placeholder and help';
  if (!isPlainObject(setting)) return invalid;
  if (Object.keys(setting).some((key) => !THEME_SETTING_KEYS.has(key))) return invalid;
  if (typeof setting.key !== 'string' || !THEME_SETTING_KEY_RE.test(setting.key)) return invalid;
  if (setting.type !== undefined && !THEME_SETTING_TYPES.has(setting.type as string)) return invalid;
  if (setting.label !== undefined && !isCleanString(setting.label, 120)) return invalid;
  if (setting.placeholder !== undefined && !isCleanString(setting.placeholder, 200)) return invalid;
  if (setting.help !== undefined && !isCleanString(setting.help, 500)) return invalid;
  for (const bound of ['min', 'max', 'step'] as const) {
    const value = setting[bound];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) return invalid;
  }
  if (
    typeof setting.min === 'number' &&
    typeof setting.max === 'number' &&
    setting.min > setting.max
  ) {
    return 'Setting min must not exceed max';
  }
  if (setting.options !== undefined) {
    if (!Array.isArray(setting.options) || setting.options.length > 100) return invalid;
    for (const option of setting.options) {
      if (typeof option === 'string') {
        if (!isCleanString(option, 200)) return invalid;
      } else if (
        !isPlainObject(option) ||
        Object.keys(option).some((key) => key !== 'value' && key !== 'label') ||
        !isCleanString(option.value, 200) ||
        !isCleanString(option.label, 120)
      ) {
        return invalid;
      }
    }
  }
  if (setting.default !== undefined) {
    const value = setting.default;
    const ok =
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' &&
        value.length <= 5000 &&
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value));
    if (!ok) return invalid;
  }
  return null;
}

/** Returns an error message, or null when the manifest is valid. */
export function validateThemeManifest(manifest: unknown): string | null {
  if (!isPlainObject(manifest)) return 'theme.json must be an object';
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_KEYS.has(key)) return `theme.json cannot contain "${key}"`;
  }
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id)) {
    return 'theme.json must contain a lowercase alphanumeric "id"';
  }
  if (RESERVED_THEME_IDS.has(manifest.id)) return `Theme id "${manifest.id}" is reserved`;
  if (!isCleanString(manifest.name, 80, 1) || !manifest.name.trim()) {
    return 'theme.json must contain a "name" of at most 80 characters';
  }
  if (
    typeof manifest.version !== 'string' ||
    manifest.version.length > 32 ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version)
  ) {
    return 'theme.json "version" must be a semantic version such as 1.0.0';
  }
  if (manifest.description !== undefined && !isCleanString(manifest.description, 500)) {
    return 'theme.json "description" must be a string of at most 500 characters';
  }
  if (manifest.author !== undefined && !isCleanString(manifest.author, 80)) {
    return 'theme.json "author" must be a string of at most 80 characters';
  }
  if (manifest.engine !== 'runtime-v1' && manifest.engine !== 'template-v1' && manifest.engine !== 'react-v1') {
    return 'theme.json "engine" must be "runtime-v1", "template-v1", or "react-v1"';
  }
  if (manifest.parent !== undefined) {
    if (typeof manifest.parent !== 'string' || !ID_RE.test(manifest.parent) || RESERVED_THEME_IDS.has(manifest.parent)) {
      return 'parent must be an installed theme id';
    }
    if (manifest.parent === manifest.id) return 'A theme cannot be its own parent';
  }
  if (manifest.templates !== undefined && !stringList(manifest.templates, 50, NAME_RE)) {
    return 'Template names must be unique lowercase names';
  }
  if (manifest.templateParts !== undefined && !stringList(manifest.templateParts, 50, NAME_RE)) {
    return 'Template part names must be unique lowercase names';
  }
  if (manifest.widgetAreas !== undefined && !stringList(manifest.widgetAreas, 12, ID_RE)) {
    return 'Widget areas must be unique lowercase ids';
  }
  if (manifest.menuLocations !== undefined) {
    if (!Array.isArray(manifest.menuLocations) || manifest.menuLocations.length > 12) {
      return 'menuLocations must be an array of at most 12 locations';
    }
    const locationIds = new Set<string>();
    for (const location of manifest.menuLocations) {
      if (isPlainObject(location) && typeof location.id === 'string') {
        if (locationIds.has(location.id)) return 'Menu location ids must be unique';
        locationIds.add(location.id);
      }
      if (
        !isPlainObject(location) ||
        Object.keys(location).some((key) => key !== 'id' && key !== 'label') ||
        typeof location.id !== 'string' ||
        !ID_RE.test(location.id) ||
        !isCleanString(location.label, 80, 1)
      ) {
        return 'Each menu location needs an id and a label';
      }
    }
  }
  if (manifest.settings !== undefined) {
    if (!Array.isArray(manifest.settings) || manifest.settings.length > 40) {
      return 'settings must be an array of at most 40 entries';
    }
    const settingKeys = new Set<string>();
    for (const setting of manifest.settings) {
      if (isPlainObject(setting) && typeof setting.key === 'string') {
        if (settingKeys.has(setting.key)) return 'Setting keys must be unique';
        settingKeys.add(setting.key);
      }
      const error = themeSettingError(setting);
      if (error) return error;
    }
  }
  if (manifest.patterns !== undefined) {
    if (!Array.isArray(manifest.patterns) || manifest.patterns.length > 40) {
      return 'patterns must be an array of at most 40 entries';
    }
    for (const pattern of manifest.patterns) {
      if (
        !isPlainObject(pattern) ||
        Object.keys(pattern).some((key) => !['name', 'title', 'blocks'].includes(key)) ||
        typeof pattern.name !== 'string' ||
        !/^[a-z0-9][a-z0-9/-]{0,80}$/.test(pattern.name) ||
        pattern.name.includes('//') ||
        pattern.name.endsWith('/') ||
        !isCleanString(pattern.title, 120, 1) ||
        (pattern.blocks !== undefined && !Array.isArray(pattern.blocks))
      ) {
        return 'Each pattern needs a name, a title and optional blocks';
      }
    }
    if (JSON.stringify(manifest.patterns).length > MANIFEST_MAX_BYTES) return 'patterns are too large';
  }
  if (manifest.styles !== undefined) {
    if (!Array.isArray(manifest.styles) || manifest.styles.length > 40) {
      return 'styles must be an array of at most 40 entries';
    }
    for (const style of manifest.styles) {
      if (
        !isPlainObject(style) ||
        Object.keys(style).some((key) => !['block', 'name', 'label'].includes(key)) ||
        typeof style.block !== 'string' ||
        !/^[a-z0-9][a-z0-9/-]{0,80}$/.test(style.block) ||
        typeof style.name !== 'string' ||
        !ID_RE.test(style.name) ||
        !isCleanString(style.label, 80, 1)
      ) {
        return 'Each style needs a block, a name and a label';
      }
    }
  }
  // Design/variations are allowlist-sanitized when served (themes/design.ts);
  // install only checks shape and size so a bad value drops, not breaks.
  if (manifest.design !== undefined) {
    if (!isPlainObject(manifest.design)) return 'design must be an object';
    if (JSON.stringify(manifest.design).length > MANIFEST_MAX_BYTES) return 'design is too large';
  }
  if (manifest.variations !== undefined) {
    if (!Array.isArray(manifest.variations) || manifest.variations.length > 12) {
      return 'variations must be an array of at most 12 entries';
    }
    if (JSON.stringify(manifest.variations).length > MANIFEST_MAX_BYTES) return 'variations are too large';
  }
  if (manifest.engine === 'runtime-v1' && manifest.tokens === undefined) {
    return 'runtime-v1 themes need a "tokens" object in theme.json';
  }
  if (manifest.tokens !== undefined) {
    const error = validateThemeTokens(manifest.tokens);
    if (error) return error;
  }
  if (manifest.engine !== 'react-v1') {
    if (manifest.entry !== undefined || manifest.dependencies !== undefined) {
      return 'Only react-v1 themes may declare "entry" or "dependencies"';
    }
  } else {
    if (manifest.entry !== undefined && !isValidThemeEntryPath(manifest.entry)) {
      return 'Invalid "entry" path';
    }
    if (manifest.dependencies !== undefined && !plainPackages(manifest.dependencies)) {
      return 'dependencies must map registry package names to pinned versions';
    }
  }
  return null;
}

/* --- Zip validation ------------------------------------------------------- */

export interface ThemeZipEntryMeta {
  entryName: string;
  isDirectory: boolean;
  size: number;
  compressedSize: number;
  /** External attributes; the unix mode lives in the high 16 bits. */
  attr?: number;
}

export const THEME_ZIP_LIMITS = {
  maxEntries: 2000,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxRatio: 100,
  maxPathLength: 512,
  maxDepth: 12,
} as const;

const ALLOWED_EXTENSIONS = new Set([
  'avif', 'cjs', 'css', 'gif', 'htm', 'html', 'ico', 'jpeg', 'jpg', 'js',
  'json', 'jsx', 'md', 'mjs', 'otf', 'png', 'svg', 'ts', 'tsx', 'ttf', 'txt',
  'webp', 'woff', 'woff2',
]);
const FORBIDDEN_BASENAMES = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'yarn.lock', 'pnpmfile.cjs', 'pnpmfile.js',
]);

/**
 * Pre-extraction zip checks: duplicate entries (the reviewed manifest must be
 * the installed one), zip-bomb caps, path safety, symlink/special-file
 * rejection, and a file-type allowlist. Returns an error message or null.
 */
export function validateThemeZipEntries(entries: ThemeZipEntryMeta[]): string | null {
  if (!Array.isArray(entries) || entries.length === 0) return 'Zip is empty';
  if (entries.length > THEME_ZIP_LIMITS.maxEntries) return 'Zip contains too many files';
  const seen = new Set<string>();
  const files = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    const name = entry.entryName;
    if (typeof name !== 'string' || name.length === 0 || name.length > THEME_ZIP_LIMITS.maxPathLength) {
      return 'Zip contains an invalid file path';
    }
    if (name.includes('\\') || /[\u0000-\u001f\u007f]/.test(name) || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
      return `Zip contains an unsafe path: ${name}`;
    }
    const segments = name.split('/');
    if (entry.isDirectory && segments[segments.length - 1] === '') segments.pop();
    if (segments.length === 0 || segments.length > THEME_ZIP_LIMITS.maxDepth) {
      return `Zip contains an unsafe path: ${name}`;
    }
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.startsWith('.') || segment.length > 255)) {
      return `Zip contains an unsafe path: ${name}`;
    }
    const normalized = segments.join('/').normalize('NFC').toLowerCase();
    if (seen.has(normalized)) return `Zip contains a duplicate entry: ${name}`;
    seen.add(normalized);
    if (!entry.isDirectory) files.add(normalized);
    const mode = ((entry.attr ?? 0) >>> 16) & 0o170000;
    if (mode !== 0 && mode !== 0o100000 && mode !== 0o040000) {
      return `Zip contains a link or special file: ${name}`;
    }
    if (!Number.isFinite(entry.size) || !Number.isFinite(entry.compressedSize) || entry.size < 0 || entry.compressedSize < 0) {
      return `Zip entry has invalid sizes: ${name}`;
    }
    if (!entry.isDirectory) {
      const base = segments[segments.length - 1].toLowerCase();
      if (FORBIDDEN_BASENAMES.has(base)) {
        return `Theme zips must not contain ${base}; declare dependencies in theme.json`;
      }
      const dot = base.lastIndexOf('.');
      const extension = dot > 0 ? base.slice(dot + 1) : '';
      if (!ALLOWED_EXTENSIONS.has(extension)) return `File type is not allowed in a theme: ${name}`;
      if (entry.size > THEME_ZIP_LIMITS.maxFileBytes) return `File is too large: ${name}`;
      if (entry.size > 0 && entry.compressedSize === 0) return `Zip entry has invalid sizes: ${name}`;
      if (entry.size > 1024 * 1024 && entry.size / entry.compressedSize > THEME_ZIP_LIMITS.maxRatio) {
        return `Zip entry expands too much: ${name}`;
      }
      total += entry.size;
      if (total > THEME_ZIP_LIMITS.maxTotalBytes) return 'Theme expands to more than 100 MB';
    }
  }
  // A file must not also be a directory prefix of another entry.
  for (const name of seen) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      if (files.has(parts.slice(0, i).join('/'))) return 'Zip contains conflicting file and directory entries';
    }
  }
  return null;
}

/* --- Service -------------------------------------------------------------- */

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

export interface ThemeActor {
  userId: string;
  siteId: string;
}

export type ThemeSignatureStatus = 'trusted' | 'unsigned' | 'invalid';

interface StagedTheme {
  /** Directory holding the extracted, reviewed theme tree. */
  dir: string;
  manifest: ThemeManifestFile;
  hash: string;
  signatureStatus: ThemeSignatureStatus;
  createdAt: number;
  /** Stage tokens are bound to the admin and site that staged them. */
  userId: string;
  siteId: string;
}

const THEME_STAGE_TTL_MS = 15 * 60 * 1000;
const MAX_STAGED_THEMES = 20;

@Injectable()
export class InstalledThemesService implements OnModuleInit {
  private installing = new Set<string>();
  private staged = new Map<string, StagedTheme>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly hooks: HooksService;

  constructor(
    @Optional() private db?: DbService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  onModuleInit() {
    if (!existsSync(THEMES_STORE_DIR)) {
      mkdirSync(THEMES_STORE_DIR, { recursive: true });
    }
    this.sweepStaged();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweepStaged(), 5 * 60 * 1000);
      this.sweepTimer.unref?.();
    }
  }

  list(): (ThemeManifestFile & { updatedAt: number })[] {
    if (!existsSync(THEMES_STORE_DIR)) return [];
    const themes: (ThemeManifestFile & { updatedAt: number })[] = [];
    for (const dirent of readdirSync(THEMES_STORE_DIR, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
      try {
        themes.push(this.publicManifest(this.manifest(dirent.name)));
      } catch {
        // A broken or invalid theme directory is skipped, never served.
      }
    }
    return themes;
  }

  /** Per-site + network theme enable matrix (site_themes, migration 021). */
  async themeMatrix() {
    if (!this.db) return [];
    try {
      return await this.db.query<{ siteId: string; themeId: string; enabled: boolean }>(
        'SELECT "siteId", "themeId", enabled FROM site_themes',
      );
    } catch (error) {
      if (isUndefinedTable(error)) return [];
      throw error;
    }
  }

  /**
   * allowed_themes equivalent: plugins may only narrow the set of themes
   * allowed on a site (subset/reorder by intersection); they can never
   * allow a theme the network matrix has not enabled.
   */
  private async filterAllowedThemes(themeIds: string[], siteId: string): Promise<string[]> {
    const filtered = await this.hooks.applyFilters('themes.allowed', [...themeIds], {
      themeIds: [...themeIds],
      siteId,
    });
    if (!Array.isArray(filtered)) return themeIds;
    const allowed = new Set(themeIds);
    return [...new Set(filtered.filter((id): id is string => typeof id === 'string' && allowed.has(id)))];
  }

  async listWithMatrix() {
    const rows = await this.themeMatrix();
    const siteId = currentSiteId();
    const themes = this.list();
    const matrixAllowed = themes
      .filter(
        (theme) =>
          // No matrix rows at all = legacy install: every theme is allowed.
          rows.length === 0 ||
          rows.some(
            (row) =>
              row.themeId === theme.id && row.enabled && (row.siteId === '*' || row.siteId === siteId),
          ),
      )
      .map((theme) => theme.id);
    const allowedIds = new Set(await this.filterAllowedThemes(matrixAllowed, siteId));
    return themes.map((theme) => ({
      ...theme,
      networkEnabled: rows.some((row) => row.siteId === '*' && row.themeId === theme.id && row.enabled),
      siteEnabled: rows.some((row) => row.siteId === siteId && row.themeId === theme.id && row.enabled),
      allowedForSite: allowedIds.has(theme.id),
    }));
  }

  async setThemeEnabled(siteId: string, themeId: string, enabled: boolean) {
    if (!this.db) throw new BadRequestException('Database unavailable');
    this.manifest(themeId);
    await this.db.query(
      `INSERT INTO site_themes ("siteId", "themeId", enabled, "updatedAt")
       VALUES ($1, $2, $3, now())
       ON CONFLICT ("siteId", "themeId") DO UPDATE
       SET enabled = EXCLUDED.enabled, "updatedAt" = now()`,
      [siteId, themeId, enabled],
    );
    return { siteId, themeId, enabled };
  }

  /**
   * Assign a theme to a site (per-site activeTheme in site_options).
   * Once a network matrix exists, only network-enabled or site-enabled
   * themes may be assigned; 'default' is always allowed.
   */
  async assignThemeToSite(siteId: string, themeId: string) {
    if (!this.db) throw new BadRequestException('Database unavailable');
    const rows = await this.themeMatrix();
    // Matrix-allowed candidates ('default' is always a candidate), then
    // the themes.allowed filter may narrow the set further.
    const candidates =
      rows.length === 0
        ? ['default', ...this.list().map((theme) => theme.id)]
        : [
            'default',
            ...rows
              .filter((row) => row.enabled && (row.siteId === '*' || row.siteId === siteId))
              .map((row) => row.themeId),
          ];
    if (themeId !== 'default') {
      this.manifest(themeId);
      if (!candidates.includes(themeId)) {
        throw new BadRequestException(
          `Theme "${themeId}" is not enabled for this site by the network admin`,
        );
      }
    }
    const allowedIds = await this.filterAllowedThemes([...new Set(candidates)], siteId);
    if (!allowedIds.includes(themeId)) {
      throw new BadRequestException(`Theme "${themeId}" is not allowed for this site`);
    }
    const previous = await this.db
      .one<{ value: unknown }>(
        'SELECT value FROM site_options WHERE "siteId" = $1 AND key = $2',
        [siteId, 'activeTheme'],
      )
      .catch(() => null);
    let oldThemeId = typeof previous?.value === 'string' && previous.value ? previous.value : null;
    if (!oldThemeId) {
      const stored = await this.db
        .one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['activeTheme'])
        .catch(() => null);
      oldThemeId = typeof stored?.value === 'string' && stored.value ? stored.value : 'default';
    }
    await this.db.query(
      `INSERT INTO site_options ("siteId", key, value) VALUES ($1, 'activeTheme', $2::jsonb)
       ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value`,
      [siteId, JSON.stringify(themeId)],
    );
    if (themeId !== oldThemeId) {
      await this.hooks.doAction('theme.switched', {
        oldThemeId,
        newThemeId: themeId,
        siteId,
      });
    }
    return { siteId, activeTheme: themeId };
  }

  resolved(id: string): ThemeManifestFile & { updatedAt: number } {
    const child = this.manifest(id);
    if (!child.parent || child.parent === id) return this.publicManifest(child);
    try {
      const parent = this.manifest(child.parent);
      return this.publicManifest({ ...mergeThemeManifest(child, parent), updatedAt: child.updatedAt });
    } catch {
      return this.publicManifest(child);
    }
  }

  manifest(id: string): ThemeManifestFile & { updatedAt: number } {
    const dir = this.themeDir(id);
    const manifest = this.readManifest(dir, id);
    return { ...manifest, updatedAt: statSync(join(dir, 'theme.json')).mtimeMs };
  }

  /**
   * Stage a theme zip for review, mirroring the plugin stage flow: every
   * install validation runs (duplicate entries, zip-bomb caps, manifest/id
   * rules, file checks, signature), the extracted tree is kept server-side
   * under a single-use token bound to user+site, and nothing is installed,
   * activated, or overwritten. A react-v1 theme stages even when code themes
   * are disabled, but the response says so loudly (codeThemesEnabled +
   * warnings) and commit refuses until the operator enables them.
   */
  async stage(file: Express.Multer.File, actor?: ThemeActor) {
    this.sweepStaged();
    if (this.staged.size >= MAX_STAGED_THEMES) {
      throw new BadRequestException('Too many staged theme uploads; commit or wait for them to expire');
    }
    const { entries, rootPrefix, manifest } = this.parseThemeZip(file);
    const token = randomUUID();
    const dest = join(tmpdir(), 'openpress-theme-stage', token, 'theme');
    try {
      mkdirSync(dest, { recursive: true });
      this.extract(entries, rootPrefix, dest);
      // The manifest on disk must be exactly the one being reviewed.
      const onDisk = this.readManifest(dest, manifest.id);
      if (canonical(onDisk) !== canonical(manifest)) {
        throw new BadRequestException('Extracted theme.json does not match the reviewed manifest');
      }
      this.validateThemeFiles(dest, manifest);
      const hash = hashPackageFiles(this.packageFiles(dest));
      const signatureStatus = await this.signatureStatus(dest, hash);
      if (signatureStatus === 'invalid') {
        throw new BadRequestException('Package signature does not match a trusted key');
      }
      const codeTheme = manifest.engine === 'react-v1';
      const codeEnabled = codeThemesEnabled();
      const warnings: string[] = [];
      if (codeTheme) {
        warnings.push(
          'react-v1 is a code theme: it runs trusted admin code in visitors\u2019 browsers.',
        );
        if (!codeEnabled) {
          warnings.push(
            'Code themes are disabled on this server (OPENPRESS_CODE_THEMES is not set); ' +
              'this theme cannot be installed until an operator enables them.',
          );
        }
        const deps = manifest.dependencies ?? {};
        if (Object.keys(deps).length > 0 && process.env.THEME_INSTALL_DEPS !== 'true') {
          warnings.push(
            'Theme declares dependencies but THEME_INSTALL_DEPS is not enabled on this server; ' +
              'install will fail until an operator enables it.',
          );
        }
      }
      if (signatureStatus === 'unsigned') {
        warnings.push('Package is unsigned; no trusted key vouches for it.');
      }
      try {
        const existing = this.manifest(manifest.id);
        warnings.push(
          `Theme "${manifest.id}" v${existing.version} is already installed and will be replaced.`,
        );
      } catch {
        // Not installed (or unreadable): nothing to warn about.
      }
      const createdAt = Date.now();
      this.staged.set(token, {
        dir: dest,
        manifest,
        hash,
        signatureStatus,
        createdAt,
        userId: actor?.userId ?? '',
        siteId: actor?.siteId ?? currentSiteId(),
      });
      return {
        token,
        manifest,
        hash,
        signatureStatus,
        engine: manifest.engine,
        dependencies: manifest.dependencies ?? {},
        codeTheme,
        codeThemesEnabled: codeEnabled,
        warnings,
        expiresAt: new Date(createdAt + THEME_STAGE_TTL_MS).toISOString(),
      };
    } catch (err) {
      rmSync(join(dest, '..'), { recursive: true, force: true });
      throw err;
    }
  }

  /**
   * Install exactly the staged bytes: the token is single-use and bound to
   * the staging user+site, and the staged manifest, package hash, and
   * signature are all re-verified before anything touches the themes store.
   * Returns the installed manifest, same shape as the legacy upload.
   */
  async commit(token: string, actor?: ThemeActor): Promise<ThemeManifestFile> {
    this.sweepStaged();
    const staged = this.staged.get(token);
    if (!staged || !this.actorMatches(staged, actor)) {
      throw new NotFoundException('That install review expired. Upload the package again.');
    }
    // Single-use: consume the token before doing any work so concurrent
    // commits of the same token cannot race.
    this.staged.delete(token);
    try {
      const onDisk = this.readManifest(staged.dir, staged.manifest.id);
      if (canonical(onDisk) !== canonical(staged.manifest)) {
        throw new BadRequestException('Staged theme.json no longer matches the reviewed manifest');
      }
      const hash = hashPackageFiles(this.packageFiles(staged.dir));
      if (hash !== staged.hash) {
        throw new BadRequestException('Staged theme files changed after review; upload the package again');
      }
      const signatureStatus = await this.signatureStatus(staged.dir, hash);
      if (signatureStatus === 'invalid' || signatureStatus !== staged.signatureStatus) {
        throw new BadRequestException('Staged theme signature changed after review; upload the package again');
      }
      let fromVersion: string | null = null;
      try {
        fromVersion = this.manifest(staged.manifest.id).version;
      } catch {
        // Fresh install: no previous version.
      }
      const installed = this.installFromDir(staged.dir, staged.manifest);
      await this.hooks.doAction('extension.updated', {
        kind: 'theme',
        id: installed.id,
        fromVersion,
        toVersion: installed.version,
      });
      return installed;
    } finally {
      rmSync(join(staged.dir, '..'), { recursive: true, force: true });
    }
  }

  /** Discard a staged theme without installing it. */
  discard(token: string, actor?: ThemeActor): { discarded: true } {
    this.sweepStaged();
    const staged = this.staged.get(token);
    if (!staged || !this.actorMatches(staged, actor)) {
      throw new NotFoundException('That install review expired. Upload the package again.');
    }
    this.staged.delete(token);
    rmSync(join(staged.dir, '..'), { recursive: true, force: true });
    return { discarded: true };
  }

  /**
   * Legacy direct install, kept for back-compat. It now routes through the
   * same stage+commit path (all validations, signature check, hash
   * re-verification) with no review pause, so existing API clients keep
   * working. New clients should use stage/commit so an admin reviews the
   * manifest, engine, dependencies, and signature before anything installs.
   */
  async install(file: Express.Multer.File, actor?: ThemeActor): Promise<ThemeManifestFile> {
    const staged = await this.stage(file, actor);
    return this.commit(staged.token, actor);
  }

  private actorMatches(staged: StagedTheme, actor?: ThemeActor): boolean {
    if (!actor) return true;
    if (staged.userId && actor.userId !== staged.userId) return false;
    return actor.siteId === staged.siteId;
  }

  /** Delete expired staged uploads and orphaned stage dirs from restarts. */
  private sweepStaged() {
    const now = Date.now();
    for (const [token, staged] of this.staged) {
      if (now - staged.createdAt > THEME_STAGE_TTL_MS) {
        this.staged.delete(token);
        rmSync(join(staged.dir, '..'), { recursive: true, force: true });
      }
    }
    const root = join(tmpdir(), 'openpress-theme-stage');
    if (!existsSync(root)) return;
    const live = new Set([...this.staged.values()].map((staged) => resolve(join(staged.dir, '..'))));
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(root, entry.name);
        if (live.has(resolve(dir))) continue;
        // Orphans only: another process may be staging right now, so wait
        // well past the stage TTL before deleting unknown directories.
        if (now - statSync(dir).mtimeMs > 60 * 60 * 1000) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } catch {
      // Sweeping is best-effort housekeeping.
    }
  }

  private packageFiles(dir: string, prefix = '', depth = 0): { path: string; data: Buffer }[] {
    if (depth > THEME_ZIP_LIMITS.maxDepth) {
      throw new BadRequestException('Theme package is nested too deeply');
    }
    const files: { path: string; data: Buffer }[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new BadRequestException(`Theme package contains a symlink: ${relative}`);
      }
      if (entry.isDirectory()) files.push(...this.packageFiles(full, relative, depth + 1));
      else if (entry.isFile()) files.push({ path: relative, data: readFileSync(full) });
      if (files.length > THEME_ZIP_LIMITS.maxEntries) {
        throw new BadRequestException('Theme package has too many files');
      }
    }
    return files;
  }

  private async signatureStatus(dir: string, hash: string): Promise<ThemeSignatureStatus> {
    const file = join(dir, SIGNATURE_FILE);
    if (!existsSync(file)) return 'unsigned';
    let signature: PackageSignature;
    try {
      signature = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return 'invalid';
    }
    let keys: { publicKey: string }[] = [];
    if (this.db) {
      try {
        keys = await this.db.query<{ publicKey: string }>('SELECT "publicKey" FROM trusted_keys');
      } catch (error) {
        if (!isUndefinedTable(error)) throw error;
      }
    }
    return keys.some((key) => verifyPackageHash(key.publicKey, hash, signature))
      ? 'trusted'
      : 'invalid';
  }

  /**
   * Parse and validate an uploaded theme zip without extracting anything:
   * zip-bomb/duplicate/path caps on the central directory, exactly one
   * theme.json, manifest rules, and the bundle.js engine rule. The
   * code-theme policy is NOT enforced here; stage reports it as a warning
   * and commit/install enforces it.
   */
  private parseThemeZip(file: Express.Multer.File) {
    if (!file?.buffer && !file?.path) {
      throw new BadRequestException('No file uploaded');
    }
    let zip: AdmZip;
    try {
      zip = new AdmZip(file.buffer ?? file.path);
    } catch {
      throw new BadRequestException('Uploaded file is not a valid zip');
    }
    const entries = zip
      .getEntries()
      .filter((entry) => !entry.entryName.startsWith('__MACOSX/') && basename(entry.entryName) !== '.DS_Store');
    const zipError = validateThemeZipEntries(
      entries.map((entry) => ({
        entryName: entry.entryName,
        isDirectory: entry.isDirectory,
        size: entry.header.size,
        compressedSize: entry.header.compressedSize,
        attr: entry.header.attr,
      })),
    );
    if (zipError) throw new BadRequestException(zipError);

    const manifestEntries = entries.filter(
      (entry) => entry.entryName === 'theme.json' || /^[^/]+\/theme\.json$/.test(entry.entryName),
    );
    if (manifestEntries.length === 0) throw new BadRequestException('Zip does not contain theme.json');
    if (manifestEntries.length > 1) throw new BadRequestException('Zip contains more than one theme.json');
    const manifestEntry = manifestEntries[0];
    const rootPrefix = manifestEntry.entryName.slice(0, -'theme.json'.length);
    if (rootPrefix && entries.some((entry) => !entry.entryName.startsWith(rootPrefix))) {
      throw new BadRequestException('Zip contains files outside the theme folder');
    }
    if (manifestEntry.header.size > MANIFEST_MAX_BYTES) {
      throw new BadRequestException('theme.json is too large');
    }
    let manifest: ThemeManifestFile;
    try {
      manifest = JSON.parse(manifestEntry.getData().toString('utf8')) as ThemeManifestFile;
    } catch {
      throw new BadRequestException('theme.json is not valid JSON');
    }
    const manifestError = validateThemeManifest(manifest);
    if (manifestError) throw new BadRequestException(manifestError);
    if (
      manifest.engine !== 'react-v1' &&
      entries.some((entry) => entry.entryName === `${rootPrefix}bundle.js`)
    ) {
      throw new BadRequestException('Only react-v1 themes may contain bundle.js, and it is built on install');
    }
    return { entries, rootPrefix, manifest };
  }

  /**
   * Install an already-extracted, already-validated theme tree: copy it into
   * a private staging area (deps/bundling never mutate the reviewed tree),
   * build react-v1 bundles there, then rename-swap into the store with the
   * previous theme kept until the new one is in place.
   */
  private installFromDir(sourceDir: string, manifest: ThemeManifestFile): ThemeManifestFile {
    if (manifest.engine === 'react-v1' && !codeThemesEnabled()) {
      throw new BadRequestException(
        'react-v1 code themes are disabled on this server; set OPENPRESS_CODE_THEMES=1 to allow them',
      );
    }
    if (this.installing.has(manifest.id)) {
      throw new BadRequestException(`Theme "${manifest.id}" is already being installed`);
    }
    mkdirSync(THEMES_STORE_DIR, { recursive: true });
    const staging = join(THEMES_STORE_DIR, `.staging-${manifest.id}-${randomBytes(6).toString('hex')}`);
    const stagedTheme = join(staging, 'theme');
    this.installing.add(manifest.id);
    try {
      mkdirSync(staging, { recursive: true });
      cpSync(sourceDir, stagedTheme, { recursive: true });
      const onDisk = this.readManifest(stagedTheme, manifest.id);
      if (canonical(onDisk) !== canonical(manifest)) {
        throw new BadRequestException('Extracted theme.json does not match the validated manifest');
      }
      this.validateThemeFiles(stagedTheme, manifest);
      if (manifest.engine === 'react-v1') {
        this.installThemeDeps(staging, stagedTheme, manifest);
        this.bundleReactTheme(staging, stagedTheme, manifest);
        const bundle = join(stagedTheme, 'bundle.js');
        if (!existsSync(bundle) || statSync(bundle).size > BUNDLE_MAX_BYTES) {
          throw new BadRequestException('Theme bundle is missing or too large');
        }
        // Dependencies are bundled in; the installed tree keeps no node_modules.
        rmSync(join(stagedTheme, 'node_modules'), { recursive: true, force: true });
        rmSync(join(stagedTheme, 'pnpm-lock.yaml'), { force: true });
        rmSync(join(stagedTheme, 'package.json'), { force: true });
      }
      this.swapIntoPlace(stagedTheme, manifest.id);
      return manifest;
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new BadRequestException(`Theme install failed: ${message.slice(0, 500)}`);
    } finally {
      this.installing.delete(manifest.id);
      rmSync(staging, { recursive: true, force: true });
    }
  }

  /** Bulk delete with per-item results; active/parent protections apply per item. */
  async bulkRemove(action: unknown, ids: unknown) {
    if (action !== 'delete') {
      throw new BadRequestException('Bulk theme action must be delete');
    }
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
      throw new BadRequestException('Bulk ids must be a list of 1 to 100 theme ids');
    }
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const id of [...new Set(ids.map((item) => String(item)))]) {
      try {
        await this.remove(id);
        results.push({ id, ok: true });
      } catch (error) {
        results.push({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { action: 'delete', results };
  }

  async remove(id: string): Promise<{ id: string }> {
    try {
      this.manifest(id);
    } catch (err) {
      // A theme whose manifest no longer validates can still be removed;
      // only a missing theme is an error.
      if (err instanceof NotFoundException) throw err;
    }
    if (this.db) {
      let active: unknown;
      try {
        const row = await this.db.one<{ value: unknown }>(
          'SELECT value FROM settings WHERE key = $1',
          ['activeTheme'],
        );
        active = row?.value;
      } catch {
        throw new BadRequestException('Could not verify the active theme; theme was not removed');
      }
      if (active === id) throw new BadRequestException('Cannot remove the active theme');
    }
    for (const dirent of readdirSync(THEMES_STORE_DIR, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name === id || dirent.name.startsWith('.')) continue;
      try {
        if (this.manifest(dirent.name).parent === id) {
          throw new BadRequestException(`Theme "${dirent.name}" uses this theme as its parent`);
        }
      } catch (err) {
        if (err instanceof BadRequestException && err.message.includes('parent')) throw err;
      }
    }
    const dir = this.themeDir(id);
    rmSync(dir, { recursive: true, force: true });
    return { id };
  }

  customCss(id: string): string {
    const dir = this.themeDir(id);
    this.manifest(id);
    const css = this.safeRead(dir, 'style.css', 512_000);
    if (css === null || themeCssError(css)) return '';
    return css;
  }

  /**
   * Serve a template-v1 template: a site-editor DB override for the
   * current site wins over the theme file (and its parent chain), so
   * public routes render the edited template with no renderer change.
   */
  async readTemplate(id: string, name: string) {
    if (!NAME_RE.test(name)) throw new BadRequestException('Invalid template name');
    // Template hierarchy (WP {$type}_template_hierarchy, as the single
    // template.hierarchy filter with {templates, type}): candidates are
    // tried in order, site-editor override before theme file per
    // candidate. Plugins may reorder/add/remove candidate names; names
    // are validated and capped. '404', parts and custom templates have
    // no core fallback, so a missing 404 still 404s to the built-in page.
    const fallbacks: Record<string, string[]> = {
      'front-page': ['front-page', 'home', 'index'],
      home: ['home', 'index'],
      category: ['category', 'archive', 'index'],
      tag: ['tag', 'archive', 'index'],
      author: ['author', 'archive', 'index'],
      date: ['date', 'archive', 'index'],
      search: ['search', 'archive', 'index'],
      archive: ['archive', 'index'],
      single: ['single', 'index'],
      page: ['page', 'single', 'index'],
    };
    let candidates = fallbacks[name] ?? [name];
    const filtered = await this.hooks.applyFilters('template.hierarchy', [...candidates], {
      type: name,
      themeId: id,
    });
    if (Array.isArray(filtered)) {
      const valid = [
        ...new Set(
          filtered.filter((item): item is string => typeof item === 'string' && NAME_RE.test(item)),
        ),
      ].slice(0, 12);
      if (valid.length) candidates = valid;
    }
    if (name === '404') {
      // WP 404_template: choose the template that renders the 404 page.
      const chosen = await this.hooks.applyFilters('template.404', candidates[0], { themeId: id });
      if (typeof chosen === 'string' && NAME_RE.test(chosen)) {
        candidates = [chosen, ...candidates.slice(1)];
      }
    }
    for (const candidate of candidates) {
      const override = await this.templateOverrideHtml(id, candidate);
      if (override != null) {
        await this.emitTemplatePartHooks(id, name);
        return { name, html: override, overridden: true, resolvedTemplate: candidate };
      }
      const html = this.lookupTemplate(id, candidate, 0);
      if (html != null) {
        await this.emitTemplatePartHooks(id, name);
        return { name, html: sanitizeThemeHtml(html), overridden: false, resolvedTemplate: candidate };
      }
    }
    await this.hooks.doAction('template.not_found', {
      template: name,
      themeId: id,
      path: `templates/${name}.html`,
    });
    throw new NotFoundException('Template not found');
  }

  /** get_header/get_footer/get_sidebar + get_template_part equivalents. */
  private async emitTemplatePartHooks(themeId: string, name: string) {
    const trio = ['header', 'footer', 'sidebar'];
    let declaredParts: string[] = [];
    try {
      declaredParts = this.manifest(themeId).templateParts ?? [];
    } catch {
      // Broken manifest: trio names still count as parts.
    }
    if (trio.includes(name)) {
      await this.hooks.doAction(`theme.${name}`, { themeId, template: name });
    }
    if (trio.includes(name) || declaredParts.includes(name)) {
      await this.hooks.doAction('theme.template_part', { slug: name, name: null, themeId });
    }
  }

  /** Raw theme-file template (no override), for the site editor original. */
  readThemeTemplateFile(id: string, name: string): string {
    if (!NAME_RE.test(name)) throw new BadRequestException('Invalid template name');
    const html = this.lookupTemplate(id, name, 0);
    if (html == null) throw new NotFoundException('Template not found');
    return sanitizeThemeHtml(html);
  }

  private async templateOverrideHtml(id: string, name: string): Promise<string | null> {
    if (!this.db) return null;
    try {
      const row = await this.db.one<{ html: string | null }>(
        `SELECT html FROM template_overrides
         WHERE "siteId" = $1 AND "themeId" = $2 AND format = 'html' AND name = $3
         ORDER BY kind ASC LIMIT 1`,
        [currentSiteId(), id, name],
      );
      return row?.html ? sanitizeThemeHtml(row.html) : null;
    } catch (error) {
      if (isUndefinedTable(error)) return null;
      throw error;
    }
  }

  bundle(id: string): string {
    const manifest = this.manifest(id);
    if (manifest.engine !== 'react-v1' || !codeThemesEnabled()) {
      throw new NotFoundException('This theme has no code bundle');
    }
    const bundle = this.safeRead(this.themeDir(id), 'bundle.js', BUNDLE_MAX_BYTES);
    if (bundle === null) throw new NotFoundException('Bundle missing');
    return bundle;
  }

  /* -- internals -- */

  /** Public projection: entry/dependencies of a code theme are never exposed. */
  private publicManifest(
    manifest: ThemeManifestFile & { updatedAt: number },
  ): ThemeManifestFile & { updatedAt: number } {
    const { entry: _entry, dependencies: _dependencies, ...rest } = manifest;
    return {
      ...rest,
      tokens: manifest.tokens ? sanitizeThemeTokens(manifest.tokens) : undefined,
      design: sanitizeThemeDesign((manifest as { design?: unknown }).design),
      variations: sanitizeStyleVariations((manifest as { variations?: unknown }).variations),
    };
  }

  /** Theme directory, refusing reserved ids and symlinked theme dirs. */
  private themeDir(id: string): string {
    if (typeof id !== 'string' || !ID_RE.test(id) || RESERVED_THEME_IDS.has(id)) {
      throw new NotFoundException('Theme not found');
    }
    const dir = join(THEMES_STORE_DIR, id);
    let stat;
    try {
      stat = lstatSync(dir);
    } catch {
      throw new NotFoundException('Theme not found');
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new NotFoundException('Theme not found');
    const real = realpathSync(dir);
    if (dirname(real) !== realpathSync(THEMES_STORE_DIR) || basename(real) !== id) {
      throw new NotFoundException('Theme not found');
    }
    return dir;
  }

  private readManifest(dir: string, expectedId: string): ThemeManifestFile {
    const raw = this.safeRead(dir, 'theme.json', MANIFEST_MAX_BYTES);
    if (raw === null) throw new NotFoundException('Theme not found');
    let manifest: ThemeManifestFile;
    try {
      manifest = JSON.parse(raw) as ThemeManifestFile;
    } catch {
      throw new BadRequestException('theme.json is not valid JSON');
    }
    const error = validateThemeManifest(manifest);
    if (error) throw new BadRequestException(error);
    if (manifest.id !== expectedId) {
      throw new BadRequestException('theme.json "id" does not match the theme directory');
    }
    return manifest;
  }

  /**
   * Read a file inside a theme directory. Symlinks, escapes and oversize
   * files read as missing; containment is checked on real paths with a
   * separator boundary, never on lexical prefixes alone.
   */
  private safeRead(dir: string, relative: string, maxBytes: number): string | null {
    const target = join(dir, relative);
    let stat;
    try {
      stat = lstatSync(target);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
    let realDir: string;
    let realTarget: string;
    try {
      realDir = realpathSync(dir);
      realTarget = realpathSync(target);
    } catch {
      return null;
    }
    if (!isInside(realTarget, realDir)) return null;
    return readFileSync(realTarget, 'utf8');
  }

  private extract(entries: AdmZip.IZipEntry[], rootPrefix: string, dest: string) {
    const destReal = realpathSync(dest);
    let total = 0;
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const relative = entry.entryName.slice(rootPrefix.length);
      const target = join(dest, relative);
      if (!isInside(resolve(target), resolve(dest))) {
        throw new BadRequestException(`Zip contains an unsafe path: ${entry.entryName}`);
      }
      let data: Buffer;
      try {
        data = entry.getData();
      } catch {
        throw new BadRequestException(`Could not extract ${entry.entryName}`);
      }
      // Header sizes were capped before extraction; the actual bytes are
      // checked again so a lying header cannot expand past the caps.
      if (data.length !== entry.header.size || data.length > THEME_ZIP_LIMITS.maxFileBytes) {
        throw new BadRequestException(`Zip entry size mismatch: ${entry.entryName}`);
      }
      total += data.length;
      if (total > THEME_ZIP_LIMITS.maxTotalBytes) {
        throw new BadRequestException('Theme expands to more than 100 MB');
      }
      mkdirSync(dirname(target), { recursive: true });
      if (!isInside(realpathSync(dirname(target)), destReal)) {
        throw new BadRequestException(`Zip contains an unsafe path: ${entry.entryName}`);
      }
      writeFileSync(target, data, { flag: 'wx' });
    }
  }

  private validateThemeFiles(dir: string, manifest: ThemeManifestFile) {
    const css = this.safeRead(dir, 'style.css', 512_000);
    if (css !== null) {
      const error = themeCssError(css);
      if (error) throw new BadRequestException(error);
    } else if (existsSync(join(dir, 'style.css'))) {
      throw new BadRequestException('style.css is too large or is not a regular file');
    }
    for (const name of manifest.templates ?? []) {
      if (
        this.safeRead(dir, `templates/${name}.html`, TEMPLATE_MAX_BYTES) === null &&
        this.safeRead(dir, `parts/${name}.html`, TEMPLATE_MAX_BYTES) === null
      ) {
        throw new BadRequestException(`Declared template "${name}" is missing or too large`);
      }
    }
    for (const name of manifest.templateParts ?? []) {
      if (this.safeRead(dir, `parts/${name}.html`, TEMPLATE_MAX_BYTES) === null) {
        throw new BadRequestException(`Declared template part "${name}" is missing or too large`);
      }
    }
    for (const sub of ['templates', 'parts']) {
      const subDir = join(dir, sub);
      if (!existsSync(subDir)) continue;
      if (lstatSync(subDir).isSymbolicLink() || !lstatSync(subDir).isDirectory()) {
        throw new BadRequestException(`${sub} must be a directory`);
      }
      for (const file of readdirSync(subDir)) {
        if (file.endsWith('.html') && this.safeRead(dir, `${sub}/${file}`, TEMPLATE_MAX_BYTES) === null) {
          throw new BadRequestException(`Template ${sub}/${file} is too large or is not a regular file`);
        }
      }
    }
  }

  /** Atomic-ish swap: previous theme is kept until the new one is in place. */
  private swapIntoPlace(stagedTheme: string, id: string) {
    const dest = join(THEMES_STORE_DIR, id);
    const backup = join(THEMES_STORE_DIR, `.backup-${id}-${randomBytes(6).toString('hex')}`);
    let backedUp = false;
    if (existsSync(dest) || this.pathExists(dest)) {
      renameSync(dest, backup);
      backedUp = true;
    }
    try {
      renameSync(stagedTheme, dest);
    } catch (err) {
      if (backedUp) renameSync(backup, dest);
      throw err;
    }
    if (backedUp) this.removePathSafely(backup);
  }

  private pathExists(path: string): boolean {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }

  private removePathSafely(path: string) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      rmSync(path, { force: true });
      return;
    }
    // Only ever delete a real directory directly inside the themes store.
    if (dirname(realpathSync(path)) !== realpathSync(THEMES_STORE_DIR)) {
      throw new BadRequestException('Refusing to delete a path outside the themes store');
    }
    rmSync(path, { recursive: true, force: true });
  }

  private lookupTemplate(id: string, name: string, depth: number): string | null {
    if (depth > 2) return null;
    let dir: string;
    let manifest: ThemeManifestFile;
    try {
      dir = this.themeDir(id);
      manifest = this.readManifest(dir, id);
    } catch {
      return null;
    }
    for (const relative of [`templates/${name}.html`, `parts/${name}.html`]) {
      const html = this.safeRead(dir, relative, TEMPLATE_MAX_BYTES);
      if (html !== null) return html;
    }
    if (!manifest.parent || manifest.parent === id) return null;
    return this.lookupTemplate(manifest.parent, name, depth + 1);
  }

  /**
   * Install declared dependencies. package.json is generated from the
   * validated manifest only (a zip-supplied package.json is rejected during
   * zip validation), scripts never run, the registry is pinned, and the
   * child process gets a scrubbed environment with HOME inside staging.
   */
  private installThemeDeps(staging: string, dir: string, manifest: ThemeManifestFile) {
    const deps = manifest.dependencies;
    if (!deps || Object.keys(deps).length === 0) return;
    if (process.env.THEME_INSTALL_DEPS !== 'true') {
      throw new BadRequestException(
        'Theme declares dependencies but THEME_INSTALL_DEPS is not enabled on this server',
      );
    }
    if (!plainPackages(deps)) throw new BadRequestException('Invalid theme dependencies');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: `openpress-theme-${manifest.id}`,
        version: '0.0.0',
        private: true,
        dependencies: deps,
      }),
      { flag: 'wx' },
    );
    const home = join(staging, 'home');
    const tmp = join(staging, 'tmp');
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    execFileSync(
      'pnpm',
      [
        'install',
        '--ignore-workspace',
        '--ignore-scripts',
        '--registry=https://registry.npmjs.org/',
        '--no-frozen-lockfile',
      ],
      {
        cwd: dir,
        stdio: 'pipe',
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          TMPDIR: tmp,
          CI: 'true',
          COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
          npm_config_registry: 'https://registry.npmjs.org/',
          npm_config_ignore_scripts: 'true',
        },
      },
    );
  }

  // Compile the theme's JSX/TSX source into one CommonJS bundle. React stays
  // external and is provided by the site. Imports may only resolve inside the
  // staged theme (dependencies inside its node_modules) or to react/react-dom,
  // so theme source cannot inline files from elsewhere on the host.
  private bundleReactTheme(staging: string, dir: string, manifest: ThemeManifestFile) {
    const entryRel = manifest.entry ?? 'index.jsx';
    if (!isValidThemeEntryPath(entryRel)) throw new BadRequestException('Invalid "entry" path');
    const entryFile = join(dir, entryRel);
    let stat;
    try {
      stat = lstatSync(entryFile);
    } catch {
      throw new BadRequestException(`Entry file "${entryRel}" not found`);
    }
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(realpathSync(entryFile), realpathSync(dir))) {
      throw new BadRequestException(`Entry file "${entryRel}" is not inside the theme`);
    }
    const themeReal = realpathSync(dir);
    const stagingReal = realpathSync(staging);
    const declared = new Set(Object.keys(manifest.dependencies ?? {}));
    const containment: Plugin = {
      name: 'openpress-theme-containment',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.kind === 'entry-point') return undefined;
          const spec = args.path;
          if (spec === 'react' || spec === 'react-dom' || spec === 'react/jsx-runtime') {
            return { path: spec, external: true };
          }
          if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
            return { errors: [{ text: `Theme cannot import Node builtin "${spec}"` }] };
          }
          if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
            const importerInDeps = args.importer.includes(`${sep}node_modules${sep}`);
            const root = importerInDeps ? stagingReal : themeReal;
            if (!isInside(resolve(args.resolveDir, spec), root)) {
              return { errors: [{ text: `Theme import "${spec}" resolves outside the theme directory` }] };
            }
            return undefined;
          }
          const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
          if (!declared.has(pkg)) {
            return { errors: [{ text: `Theme imports undeclared package "${pkg}"` }] };
          }
          return undefined;
        });
        build.onLoad({ filter: /.*/ }, (args) => {
          let real: string;
          try {
            real = realpathSync(args.path);
          } catch {
            return undefined;
          }
          if (!isInside(real, stagingReal)) {
            return { errors: [{ text: 'Theme import resolves outside the theme directory' }] };
          }
          return undefined;
        });
      },
    };
    buildSync({
      entryPoints: [entryFile],
      absWorkingDir: dir,
      bundle: true,
      format: 'cjs',
      platform: 'neutral',
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime', 'react-dom'],
      nodePaths: [join(dir, 'node_modules')],
      outfile: join(dir, 'bundle.js'),
      minify: false,
      target: 'es2020',
      logLevel: 'silent',
      plugins: [containment],
    });
  }
}

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console',
  'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain',
  'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'stream', 'string_decoder', 'sys', 'timers', 'tls',
  'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads',
  'zlib',
]);
