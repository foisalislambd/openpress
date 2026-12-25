import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CoreRegistry } from '../core/core-registry';
import { bumpPublicCacheVersion } from '../core/public-cache';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { HooksService } from '../hooks/hooks.service';
import { MenusService } from '../menus/menus.service';
import { WidgetsService } from '../widgets/widgets.service';
import { normalizeOptionValue, OptionDefinition, validateOptionValue } from './option-defs';
import { themeFileError } from '../themes/theme-files';
import { sanitizeCss } from '../cms/publishing';
import { sanitizeThemeColor, sanitizeThemeFont } from '../blocks/block-styles';
import { CapabilitiesService } from '../auth/capabilities.service';
import { AuditService } from '../platform/audit.service';
import { isSafeIdentityUrl } from '../ops/backup-format';
import { currentSiteId, PRIMARY_SITE_ID } from '../sites/site-context';
import { sanitizeGlobalStyles } from '../themes/design';
import { isPostFormat } from '../content/post-formats';
import { normalizePermalinkBase } from './permalink-bases';
import { normalizeGraceDays, normalizeRequiredRoles } from '../auth/two-factor-policy';

export const DEFAULT_SETTINGS: Record<string, unknown> = {
  siteTitle: 'OpenPress Site',
  siteDescription: 'A modern site powered by OpenPress',
  activeTheme: 'default',
  homepageType: 'latest-posts',
  homepageId: null,
  // Reading: page that lists latest posts when homepage is static.
  postsPageId: null,
  postsPerPage: 10,
  feedItems: 20,
  feedFullText: false,
  siteUrl: '',
  homeUrl: '',
  allowRegistration: false,
  adminEmail: '',
  timezone: 'UTC',
  dateFormat: 'F j, Y',
  timeFormat: 'g:i a',
  weekStartsOn: '1',
  siteLanguage: 'en',
  allowComments: true,
  commentModeration: true,
  commentRegistration: false,
  thumbnailSize: 150,
  mediumSize: 300,
  largeSize: 1024,
  // Media sizes depth: per-size height (0 = proportional) + crop flags.
  // thumbnailSize/mediumSize/largeSize stay the width keys existing
  // installs already store; the pipeline reads all of them together.
  thumbnailHeight: 150,
  mediumHeight: 0,
  largeHeight: 0,
  thumbnailCrop: true,
  mediumCrop: false,
  largeCrop: false,
  permalinkStructure: '/%postname%/',
  // Permalink category/tag bases ('' = built-in category/tag).
  categoryBase: '',
  tagBase: '',
  blogPublic: true,
  defaultOgImage: '',
  twitterSite: '',
  additionalCss: '',
  themeMods: {},
  // Design system: chosen style variation + owner global-styles overrides.
  globalStyles: {},
  commentNotify: true,
  // Discussion depth (WP Settings > Discussion equivalents, own system).
  commentRequireNameEmail: false,
  commentCloseAfterDays: 0,
  commentMaxDepth: 5,
  commentPageSize: 0,
  commentOrder: 'asc',
  commentModerationWords: '',
  commentDisallowedWords: '',
  commentAvatars: true,
  commentAvatarStyle: 'initials',
  commentAvatarMaxRating: 'g',
  registrationEmailVerification: false,
  languages: ['en'],
  privacyPageId: null,
  defaultCategoryId: null,
  // Writing: default post format for new posts.
  defaultPostFormat: 'standard',
  defaultRole: 'SUBSCRIBER',
  // Enforced 2FA policy: roles that must enroll + grace window (days).
  require2faRoles: [] as string[],
  require2faGraceDays: 7,
  menus: [],
  menuLocations: { primary: 'Primary', footer: '' },
  widgets: { sidebar: [], footer: [] },
  // Ops parity: maintenance mode, site identity, backup schedule,
  // update checks. Internal-leaning keys are stripped from getPublic.
  maintenanceMode: false,
  maintenanceMessage: '',
  maintenanceRetryAfter: 3600,
  siteLogo: '',
  siteIcon: '',
  headerImage: '',
  backgroundImage: '',
  backupSchedule: 'off',
  backupRetention: 5,
  updateFeedUrl: '',
  autoUpdateCore: false,
  autoUpdatePlugins: false,
  autoUpdateThemes: false,
  // P10: privacy, email, recovery, debug. SMTP/debug/recovery keys are
  // private (stripped from getPublic); the SMTP password itself lives
  // encrypted under an internal key, never in this registry.
  cookieConsentEnabled: false,
  cookieConsentText: '',
  retentionCommentDays: 0,
  retentionTrashDays: 30,
  retentionLogDays: 90,
  mailFromName: '',
  mailFromAddress: '',
  smtpHost: '',
  smtpPort: 587,
  smtpUser: '',
  smtpSecure: false,
  debugMode: false,
  recoverySafeMode: false,
};

/** Settings keys the unauthenticated endpoint must never expose. */
const PRIVATE_KEYS = [
  'adminEmail',
  'require2faRoles',
  'require2faGraceDays',
  'backupSchedule',
  'backupRetention',
  'updateFeedUrl',
  'autoUpdateCore',
  'autoUpdatePlugins',
  'autoUpdateThemes',
  'smtpHost',
  'smtpPort',
  'smtpUser',
  'smtpSecure',
  'debugMode',
  'recoverySafeMode',
];

// Only these keys can be written via the public settings API. Internal keys
// (e.g. enabledPlugins) are managed by their own services and never exposed.
const PUBLIC_KEYS = Object.keys(DEFAULT_SETTINGS);

@Injectable()
export class SettingsService {
  constructor(
    private db: DbService,
    private hooks: HooksService,
    private registry: CoreRegistry,
    private menus: MenusService,
    private widgets: WidgetsService,
    private caps: CapabilitiesService,
    private audit: AuditService,
  ) {}

  definitions(): OptionDefinition[] {
    const core = Object.entries(DEFAULT_SETTINGS).map(([key, defaultValue]) => ({
      key,
      group: groupFor(key),
      type: typeFor(defaultValue),
      autoload: key !== 'additionalCss',
      label: key,
      public: true,
      defaultValue,
      source: 'core',
    }));
    return [...core, ...this.registry.optionsFor()];
  }

  async getAll() {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      'SELECT key, value FROM settings WHERE key = ANY($1::text[])',
      [PUBLIC_KEYS],
    );
    const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    let all: Record<string, unknown> = { ...DEFAULT_SETTINGS, ...stored };
    // Per-site theme assignment (network admin): a subsite's activeTheme /
    // themeMods live in site_options and overlay the network defaults.
    if (currentSiteId() !== PRIMARY_SITE_ID) {
      const siteRows = await this.db
        .query<{ key: string; value: unknown }>(
          `SELECT key, value FROM site_options
           WHERE "siteId" = $1 AND key = ANY($2::text[])`,
          [currentSiteId(), ['activeTheme', 'themeMods', 'siteTitle', 'siteDescription']],
        )
        .catch(() => [] as { key: string; value: unknown }[]);
      for (const row of siteRows) all[row.key] = row.value;
    }
    all = await this.menus.overlay(all);
    all = await this.widgets.overlay(all);
    return all;
  }

  /**
   * Settings as the public site may see them. Internal callers use
   * getAll; the unauthenticated endpoint must not expose adminEmail.
   */
  async getPublic() {
    const all = await this.getAll();
    const {
      adminEmail: _adminEmail,
      // Word lists are moderation secrets: publishing them would hand
      // spammers the exact strings to avoid.
      commentModerationWords: _moderationWords,
      commentDisallowedWords: _disallowedWords,
      ...publicSettings
    } = all;
    for (const key of PRIVATE_KEYS) delete publicSettings[key];
    return publicSettings;
  }

  async setRegistered(key: string, value: unknown, actorId?: string) {
    // Core settings are global: a subsite manage_options holder must
    // not rewrite them for every site. Internal callers omit actorId.
    if (actorId) await this.caps.assertGlobalSurface(actorId);
    const def = this.definitions().find((item) => item.key === key);
    if (!def) throw new NotFoundException('Setting is not registered');
    const error = validateOptionValue(def, value);
    if (error) throw new BadRequestException(error);
    // Same depth checks as updateMany (formats, bases, 2FA policy...).
    const checked: Record<string, unknown> = { [key]: value };
    await this.validate(checked);
    if (key === 'defaultRole') await this.assertDefaultRole(value);
    let stored = normalizeOptionValue(def, checked[key]);
    if (key === 'categoryBase' || key === 'tagBase') {
      stored = normalizePermalinkBase(stored) ?? stored;
    }
    await this.write(key, stored, def.autoload);
    bumpPublicCacheVersion();
    if (actorId) await this.audit.record('settings.updated', { keys: [key] }, actorId);
    return { key, value: stored };
  }

  async updateMany(values: Record<string, unknown>, actorId?: string) {
    if (actorId) await this.caps.assertGlobalSurface(actorId);
    const entries = Object.entries(values).filter(([key]) =>
      PUBLIC_KEYS.includes(key),
    );
    if (entries.length === 0) {
      throw new BadRequestException('No valid setting keys provided');
    }
    const payload = Object.fromEntries(entries);
    if (typeof payload.additionalCss === 'string') payload.additionalCss = sanitizeCss(payload.additionalCss);
    if (payload.themeMods && typeof payload.themeMods === 'object' && !Array.isArray(payload.themeMods)) {
      payload.themeMods = sanitizeThemeMods(payload.themeMods as Record<string, unknown>);
    }
    if ('globalStyles' in payload) {
      payload.globalStyles = sanitizeGlobalStyles(payload.globalStyles);
    }
    for (const key of ['categoryBase', 'tagBase'] as const) {
      if (key in payload) payload[key] = normalizePermalinkBase(payload[key]) ?? payload[key];
    }
    await this.validate(payload);
    await this.db.tx(async (sql) => {
      for (const [key] of entries) {
        const value = payload[key];
        const def = this.definitions().find((item) => item.key === key);
        await sql.query(
          `INSERT INTO settings (key, value, autoload, "updatedAt")
           VALUES ($1, $2::jsonb, $3, now())
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, autoload = EXCLUDED.autoload, "updatedAt" = now()`,
          [key, JSON.stringify(value), def?.autoload !== false],
        );
      }
    });
    await this.projectStructured(payload);
    bumpPublicCacheVersion();
    if (actorId) {
      await this.audit.record(
        'settings.updated',
        { keys: entries.map(([key]) => key) },
        actorId,
      );
    }
    const all = await this.getAll();
    await this.hooks.doAction('settings.updated', all);
    return all;
  }

  private async validate(values: Record<string, unknown>) {
    for (const [key, value] of Object.entries(values)) {
      const def = this.definitions().find((item) => item.key === key);
      if (!def) continue;
      const error = validateOptionValue(def, value);
      if (error) throw new BadRequestException(error);
    }
    if (
      'homepageType' in values &&
      !['latest-posts', 'static-page'].includes(String(values.homepageType))
    ) {
      throw new BadRequestException('Invalid homepageType');
    }
    if ('defaultRole' in values) await this.assertDefaultRole(values.defaultRole);
    if (
      'backupSchedule' in values &&
      !['off', 'daily', 'weekly'].includes(String(values.backupSchedule))
    ) {
      throw new BadRequestException('backupSchedule must be off, daily or weekly');
    }
    if (
      'backupRetention' in values &&
      (!Number.isInteger(values.backupRetention) ||
        Number(values.backupRetention) < 1 ||
        Number(values.backupRetention) > 100)
    ) {
      throw new BadRequestException('backupRetention must be between 1 and 100');
    }
    if (
      'maintenanceRetryAfter' in values &&
      (!Number.isInteger(values.maintenanceRetryAfter) ||
        Number(values.maintenanceRetryAfter) < 60 ||
        Number(values.maintenanceRetryAfter) > 86400)
    ) {
      throw new BadRequestException('maintenanceRetryAfter must be between 60 and 86400 seconds');
    }
    for (const key of ['siteLogo', 'siteIcon', 'headerImage', 'backgroundImage', 'updateFeedUrl']) {
      if (key in values && !isSafeIdentityUrl(values[key])) {
        throw new BadRequestException(`${key} must be an http(s) URL or a same-site path`);
      }
    }
    if ('defaultPostFormat' in values && !isPostFormat(values.defaultPostFormat)) {
      throw new BadRequestException('defaultPostFormat is not a known post format');
    }
    if ('postsPageId' in values && values.postsPageId !== null && typeof values.postsPageId !== 'string') {
      throw new BadRequestException('postsPageId must be a page id or null');
    }
    if (
      'homepageId' in values &&
      'postsPageId' in values &&
      values.homepageId &&
      values.homepageId === values.postsPageId
    ) {
      throw new BadRequestException('Homepage and posts page must be different pages');
    }
    for (const key of ['categoryBase', 'tagBase'] as const) {
      if (key in values && normalizePermalinkBase(values[key]) === null) {
        throw new BadRequestException(`${key} must be a single lowercase slug segment and not a reserved path`);
      }
    }
    const nextCategoryBase = normalizePermalinkBase(
      'categoryBase' in values ? values.categoryBase : undefined,
    );
    const nextTagBase = normalizePermalinkBase('tagBase' in values ? values.tagBase : undefined);
    if (
      (nextCategoryBase && nextCategoryBase === 'tag') ||
      (nextTagBase && nextTagBase === 'category') ||
      (nextCategoryBase && nextTagBase && nextCategoryBase === nextTagBase)
    ) {
      throw new BadRequestException('Category and tag bases must be different and not claim each other');
    }
    for (const key of ['thumbnailHeight', 'mediumHeight', 'largeHeight'] as const) {
      if (
        key in values &&
        (!Number.isInteger(values[key]) || Number(values[key]) < 0 || Number(values[key]) > 4096)
      ) {
        throw new BadRequestException(`${key} must be between 0 and 4096`);
      }
    }
    if ('require2faRoles' in values) {
      if (!Array.isArray(values.require2faRoles)) {
        throw new BadRequestException('require2faRoles must be a list of role slugs');
      }
      values.require2faRoles = normalizeRequiredRoles(values.require2faRoles);
    }
    if ('require2faGraceDays' in values) {
      values.require2faGraceDays = normalizeGraceDays(values.require2faGraceDays);
    }
    if (
      'adminEmail' in values &&
      typeof values.adminEmail === 'string' &&
      values.adminEmail.trim() &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.adminEmail.trim())
    ) {
      throw new BadRequestException('adminEmail must be a valid email address');
    }
  }

  /** The registration default must be a real role and never ADMIN. */
  private async assertDefaultRole(value: unknown) {
    const slug = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(slug) || slug === 'ADMIN') {
      throw new BadRequestException('defaultRole must be a non-administrator role slug');
    }
    try {
      const row = await this.db.one<{ slug: string }>('SELECT slug FROM roles WHERE slug = $1', [slug]);
      if (!row && !['EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'].includes(slug)) {
        throw new BadRequestException('defaultRole must be an existing role');
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      if (!isUndefinedTable(error)) throw error;
      if (!['EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'].includes(slug)) {
        throw new BadRequestException('defaultRole must be an existing role');
      }
    }
  }

  private async projectStructured(values: Record<string, unknown>) {
    try {
      if ('menus' in values || 'menuLocations' in values) {
        await this.menus.importSettings(values.menus, values.menuLocations);
      }
      if ('widgets' in values) await this.widgets.importSettings(values.widgets);
    } catch (error) {
      if (!isUndefinedTable(error)) throw error;
    }
  }

  private async write(key: string, value: unknown, autoload: boolean) {
    await this.db.query(
      `INSERT INTO settings (key, value, autoload, "updatedAt")
       VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, autoload = EXCLUDED.autoload, "updatedAt" = now()`,
      [key, JSON.stringify(value), autoload],
    );
  }

  async themeFiles() {
    const row = await this.db.one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['themeFiles']);
    const value = row?.value && typeof row.value === 'object' ? (row.value as Record<string, string>) : {};
    return {
      'style.css': typeof value['style.css'] === 'string' ? value['style.css'] : '',
      'theme.json': typeof value['theme.json'] === 'string' ? value['theme.json'] : '{\n  "colors": {},\n  "fonts": {},\n  "layout": {}\n}\n',
    };
  }

  async saveThemeFile(name: string, source: string, actorId?: string) {
    // Theme files are global, like core settings.
    if (actorId) await this.caps.assertGlobalSurface(actorId);
    const error = themeFileError(name, source);
    if (error) throw new BadRequestException(error);
    const current = await this.themeFiles();
    const next = { ...current, [name]: source };
    await this.write('themeFiles', next, true);
    if (actorId) await this.audit.record('settings.theme_file_updated', { name }, actorId);
    return next;
  }
}

function typeFor(value: unknown): OptionDefinition['type'] {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (value === null || typeof value === 'object') return 'json';
  return 'string';
}

function groupFor(key: string) {
  if (key.startsWith('thumbnail') || key.startsWith('medium') || key.startsWith('large')) return 'media';
  if (['defaultCategoryId', 'defaultPostFormat'].includes(key)) return 'writing';
  if (['require2faRoles', 'require2faGraceDays'].includes(key)) return 'security';
  if (key.startsWith('comment') || key === 'allowComments') return 'discussion';
  if (['permalinkStructure', 'categoryBase', 'tagBase'].includes(key)) return 'permalinks';
  if (['blogPublic', 'defaultOgImage', 'twitterSite'].includes(key)) return 'seo';
  if (['homepageType', 'homepageId', 'postsPageId', 'postsPerPage', 'feedItems', 'feedFullText'].includes(key)) return 'reading';
  if (['languages', 'siteLanguage'].includes(key)) return 'languages';
  if (['menus', 'menuLocations', 'widgets', 'activeTheme', 'themeMods', 'globalStyles', 'additionalCss'].includes(key)) return 'appearance';
  return 'general';
}

function sanitizeThemeMods(mods: Record<string, unknown>) {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mods).slice(0, 40)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
    if (key === 'accent' || key === 'background') {
      const color = sanitizeThemeColor(value);
      if (color) next[key] = color;
      continue;
    }
    if (key === 'font') {
      const font = sanitizeThemeFont(value);
      if (font) next[key] = font;
      continue;
    }
    if (typeof value === 'string') next[key] = value.slice(0, 500);
    else if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
    else if (typeof value === 'boolean') next[key] = value;
  }
  return next;
}
