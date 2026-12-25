import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AsyncLocalStorage } from 'async_hooks';
import { CoreRegistry } from '../core/core-registry';
import { bumpPublicCacheVersion } from '../core/public-cache';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { HooksService } from '../hooks/hooks.service';
import { validLocaleTag } from '../hooks/h4c-hooks';
import { MenusService } from '../menus/menus.service';
import { WidgetsService } from '../widgets/widgets.service';
import { CHANGESET_KEYS } from './changeset-policy';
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
import {
  cloneSettingValue,
  interpretBeforeUpdate,
  isSecretSettingKey,
  isValidSettingValue,
  joinHookUrl,
  PRIVATE_SETTING_KEYS,
  REDACTED_SETTING_VALUE,
  resolveHookUrl,
  unwrapSettingHookResult,
} from './settings-hooks';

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
const PRIVATE_KEYS: readonly string[] = PRIVATE_SETTING_KEYS;

/**
 * Re-entrancy guard for the settings read/write filters: a plugin
 * handler that itself reads or writes settings must not recurse into
 * the same filter pipeline (nested calls see core values). Scoped to
 * the async context, so concurrent requests still filter normally.
 */
const settingsHookContext = new AsyncLocalStorage<{ reading?: boolean; writing?: boolean }>();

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
    const overlaid = new Set<string>();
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
      for (const row of siteRows) {
        all[row.key] = row.value;
        overlaid.add(row.key);
      }
    }
    all = await this.menus.overlay(all);
    all = await this.widgets.overlay(all);
    return this.applyReadFilters(all, stored, overlaid);
  }

  /**
   * settings.default + settings.value filters over a resolved settings
   * map. Secret-looking keys (backup redaction list + private keys,
   * see settings-hooks) never pass through either filter. A key with
   * no stored row first goes through settings.default (its core
   * default), then every non-secret key goes through settings.value.
   * Results are kind/size validated; invalid results keep core.
   */
  private async applyReadFilters(
    all: Record<string, unknown>,
    stored: Record<string, unknown>,
    overlaid: Set<string>,
  ): Promise<Record<string, unknown>> {
    if (settingsHookContext.getStore()?.reading) return all;
    return settingsHookContext.run({ ...settingsHookContext.getStore(), reading: true }, async () => {
      const next = { ...all };
      for (const key of Object.keys(next)) {
        if (isSecretSettingKey(key)) continue;
        let value = next[key];
        const isDefaulted =
          key in DEFAULT_SETTINGS &&
          !(key in stored) &&
          !overlaid.has(key) &&
          !['menus', 'menuLocations', 'widgets'].includes(key);
        if (isDefaulted) {
          const result = await this.hooks.applyFilters('settings.default', {
            key,
            value: cloneSettingValue(value),
          });
          const candidate = unwrapSettingHookResult(result, key).value;
          if (isValidSettingValue(key, value, candidate)) value = candidate;
        }
        const result = await this.hooks.applyFilters('settings.value', {
          key,
          value: cloneSettingValue(value),
        });
        const candidate = unwrapSettingHookResult(result, key).value;
        if (isValidSettingValue(key, value, candidate)) value = candidate;
        next[key] = value;
      }
      return next;
    });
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
    return this.applySiteInfoFilters(publicSettings);
  }

  /**
   * siteinfo / siteinfo_url / home_url / site_url / admin_url filters
   * over the public settings map (the public endpoint is where the
   * site title/tagline/URLs are actually served). String results are
   * length-capped; URL results must be http(s) or relative, else the
   * core URL stands. Adds the derived `adminUrl` field.
   */
  private async applySiteInfoFilters(
    publicSettings: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const next = { ...publicSettings };
    const infoFields: [string, string][] = [
      ['name', 'siteTitle'],
      ['description', 'siteDescription'],
      ['language', 'siteLanguage'],
    ];
    for (const [infoKey, field] of infoFields) {
      const core = typeof next[field] === 'string' ? (next[field] as string) : '';
      const result = await this.hooks.applyFilters('siteinfo', { value: core, key: infoKey });
      const candidate =
        result !== null && typeof result === 'object' && 'value' in (result as object)
          ? (result as { value: unknown }).value
          : result;
      if (typeof candidate === 'string' && candidate.length <= 500) next[field] = candidate;
    }
    const siteBase = typeof next.siteUrl === 'string' ? next.siteUrl : '';
    const homeBase =
      typeof next.homeUrl === 'string' && next.homeUrl ? next.homeUrl : siteBase;
    const urlFields: [string, string, string][] = [
      // [siteinfo_url key, settings field, core url]
      ['wpurl', 'siteUrl', siteBase],
      ['url', 'homeUrl', homeBase],
    ];
    for (const [infoKey, field, core] of urlFields) {
      const result = await this.hooks.applyFilters('siteinfo_url', { url: core, key: infoKey });
      next[field] = resolveHookUrl(core, result);
    }
    next.homeUrl = resolveHookUrl(
      String(next.homeUrl ?? ''),
      await this.hooks.applyFilters('home_url', { url: String(next.homeUrl ?? ''), path: '' }),
    );
    next.siteUrl = resolveHookUrl(
      String(next.siteUrl ?? ''),
      await this.hooks.applyFilters('site_url', { url: String(next.siteUrl ?? ''), path: '' }),
    );
    const adminCore = joinHookUrl(String(next.siteUrl || next.homeUrl || ''), '/admin');
    next.adminUrl = resolveHookUrl(
      adminCore,
      await this.hooks.applyFilters('admin_url', { url: adminCore, path: '' }),
    );
    return next;
  }

  /** home_url filter over the configured home URL plus a path. */
  async homeUrl(path = ''): Promise<string> {
    const all = await this.getAll();
    const base =
      typeof all.homeUrl === 'string' && all.homeUrl
        ? all.homeUrl
        : typeof all.siteUrl === 'string'
          ? all.siteUrl
          : '';
    const core = joinHookUrl(base, path);
    return resolveHookUrl(core, await this.hooks.applyFilters('home_url', { url: core, path }));
  }

  /** site_url filter over the configured site URL plus a path. */
  async siteUrl(path = ''): Promise<string> {
    const all = await this.getAll();
    const core = joinHookUrl(typeof all.siteUrl === 'string' ? all.siteUrl : '', path);
    return resolveHookUrl(core, await this.hooks.applyFilters('site_url', { url: core, path }));
  }

  /** admin_url filter over the admin URL plus a path. */
  async adminUrl(path = ''): Promise<string> {
    const all = await this.getAll();
    const base =
      typeof all.siteUrl === 'string' && all.siteUrl
        ? all.siteUrl
        : typeof all.homeUrl === 'string'
          ? all.homeUrl
          : '';
    const core = joinHookUrl(joinHookUrl(base, '/admin'), path);
    return resolveHookUrl(core, await this.hooks.applyFilters('admin_url', { url: core, path }));
  }

  /**
   * settings.before_update filter for one key. Payload is
   * `{ key, value, oldValue }`; returning `false` vetoes the write,
   * any other result is the proposed replacement (the `{ key, value }`
   * payload form can set a boolean to false). For secret-looking keys
   * the payload values are redacted, a veto is still honoured by key,
   * and a returned replacement is always ignored so a plugin can
   * never overwrite a stored secret. Invalid replacements fall back
   * to the submitted value, which then goes through the normal
   * sanitizers/validation.
   */
  private async applyBeforeUpdate(
    key: string,
    value: unknown,
    oldValue: unknown,
  ): Promise<{ vetoed: boolean; value: unknown }> {
    if (settingsHookContext.getStore()?.writing) return { vetoed: false, value };
    const secret = isSecretSettingKey(key);
    const result = await settingsHookContext.run(
      { ...settingsHookContext.getStore(), writing: true },
      () =>
        this.hooks.applyFilters('settings.before_update', {
          key,
          value: secret ? REDACTED_SETTING_VALUE : cloneSettingValue(value),
          oldValue: secret ? REDACTED_SETTING_VALUE : cloneSettingValue(oldValue),
        }),
    );
    const interpreted = interpretBeforeUpdate(result, key);
    if (interpreted.vetoed) return { vetoed: true, value };
    if (secret) return { vetoed: false, value };
    return {
      vetoed: false,
      value: isValidSettingValue(key, value, interpreted.value) ? interpreted.value : value,
    };
  }

  private async storedValue(key: string): Promise<unknown> {
    const row = await this.db
      .one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', [key])
      .catch(() => null);
    return row ? row.value : undefined;
  }

  async setRegistered(key: string, value: unknown, actorId?: string) {
    // Core settings are global: a subsite manage_options holder must
    // not rewrite them for every site. Internal callers omit actorId.
    if (actorId) await this.caps.assertGlobalSurface(actorId);
    const def = this.definitions().find((item) => item.key === key);
    if (!def) throw new NotFoundException('Setting is not registered');
    const oldValue = (await this.storedValue(key)) ?? def.defaultValue;
    const filtered = await this.applyBeforeUpdate(key, value, oldValue);
    if (filtered.vetoed) return { key, value: oldValue, vetoed: true };
    value = filtered.value;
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
    const oldThemeId =
      key === 'activeTheme' ? String((await this.getAll()).activeTheme ?? 'default') : null;
    await this.write(key, stored, def.autoload);
    bumpPublicCacheVersion();
    if (actorId) await this.audit.record('settings.updated', { keys: [key] }, actorId);
    if (oldThemeId !== null && typeof stored === 'string' && stored !== oldThemeId) {
      await this.hooks.doAction('theme.switched', {
        oldThemeId,
        newThemeId: stored,
        siteId: currentSiteId(),
      });
    }
    if (key === 'siteLanguage' && typeof stored === 'string') {
      const locale = validLocaleTag(stored);
      if (locale && locale !== validLocaleTag(oldValue)) {
        await this.hooks.doAction('locale.switched', { locale });
      }
    }
    return { key, value: stored };
  }

  async updateMany(values: Record<string, unknown>, actorId?: string) {
    if (actorId) await this.caps.assertGlobalSurface(actorId);
    let entries = Object.entries(values).filter(([key]) =>
      PUBLIC_KEYS.includes(key),
    );
    if (entries.length === 0) {
      throw new BadRequestException('No valid setting keys provided');
    }
    const payload = Object.fromEntries(entries);
    // settings.before_update per key, before sanitizers/validation so
    // a plugin replacement is checked exactly like a submitted value.
    // A vetoed key is dropped; if every key is vetoed nothing is
    // written and the current settings are returned unchanged.
    const oldRows = await this.db
      .query<{ key: string; value: unknown }>(
        'SELECT key, value FROM settings WHERE key = ANY($1::text[])',
        [entries.map(([key]) => key)],
      )
      .catch(() => [] as { key: string; value: unknown }[]);
    const oldValues = Object.fromEntries(oldRows.map((row) => [row.key, row.value]));
    const kept: [string, unknown][] = [];
    for (const [key, value] of entries) {
      const oldValue = key in oldValues ? oldValues[key] : DEFAULT_SETTINGS[key];
      const filtered = await this.applyBeforeUpdate(key, value, oldValue);
      if (filtered.vetoed) {
        delete payload[key];
        continue;
      }
      payload[key] = filtered.value;
      kept.push([key, filtered.value]);
    }
    entries = kept;
    if (entries.length === 0) return this.getAll();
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
    const oldThemeId =
      'activeTheme' in payload
        ? String((await this.getAll()).activeTheme ?? 'default')
        : null;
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
    // customize_save_after equivalent for the direct customizer publish
    // path (actor present). Changeset publish/scheduled apply calls
    // updateMany without an actor and emits customizer.saved itself in
    // ChangesetsService.apply, so each save fires exactly once.
    // Keys only, no values.
    const changedKeys = entries
      .map(([key]) => key)
      .filter((key) => (CHANGESET_KEYS as readonly string[]).includes(key));
    if (actorId && changedKeys.length) {
      await this.hooks.doAction('customizer.saved', {
        siteId: currentSiteId(),
        changedKeys,
      });
    }
    if (
      oldThemeId !== null &&
      typeof payload.activeTheme === 'string' &&
      payload.activeTheme !== oldThemeId
    ) {
      await this.hooks.doAction('theme.switched', {
        oldThemeId,
        newThemeId: payload.activeTheme,
        siteId: currentSiteId(),
      });
    }
    if (typeof payload.siteLanguage === 'string') {
      const locale = validLocaleTag(payload.siteLanguage);
      const previous =
        'siteLanguage' in oldValues ? oldValues.siteLanguage : DEFAULT_SETTINGS.siteLanguage;
      if (locale && locale !== validLocaleTag(previous)) {
        await this.hooks.doAction('locale.switched', { locale });
      }
    }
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
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(key)) continue;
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
    // 5000 aligns with textarea/code customizer fields (AdminField contract).
    if (typeof value === 'string') next[key] = value.slice(0, 5000);
    else if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
    else if (typeof value === 'boolean') next[key] = value;
  }
  return next;
}
