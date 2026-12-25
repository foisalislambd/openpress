import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CoreRegistry } from '../core/core-registry';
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

export const DEFAULT_SETTINGS: Record<string, unknown> = {
  siteTitle: 'OpenPress Site',
  siteDescription: 'A modern site powered by OpenPress',
  activeTheme: 'default',
  homepageType: 'latest-posts',
  homepageId: null,
  postsPerPage: 10,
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
  permalinkStructure: '/%postname%/',
  blogPublic: true,
  defaultOgImage: '',
  twitterSite: '',
  additionalCss: '',
  themeMods: {},
  commentNotify: true,
  languages: ['en'],
  privacyPageId: null,
  defaultCategoryId: null,
  defaultRole: 'SUBSCRIBER',
  menus: [],
  menuLocations: { primary: 'Primary', footer: '' },
  widgets: { sidebar: [], footer: [] },
};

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
    const { adminEmail: _adminEmail, ...publicSettings } = all;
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
    if (key === 'defaultRole') await this.assertDefaultRole(value);
    const stored = normalizeOptionValue(def, value);
    await this.write(key, stored, def.autoload);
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
  if (['thumbnailSize', 'mediumSize', 'largeSize'].includes(key)) return 'media';
  if (['allowComments', 'commentModeration', 'commentRegistration', 'commentNotify'].includes(key)) return 'discussion';
  if (['permalinkStructure'].includes(key)) return 'permalinks';
  if (['blogPublic', 'defaultOgImage', 'twitterSite'].includes(key)) return 'seo';
  if (['homepageType', 'homepageId', 'postsPerPage'].includes(key)) return 'reading';
  if (['languages', 'siteLanguage'].includes(key)) return 'languages';
  if (['menus', 'menuLocations', 'widgets', 'activeTheme', 'themeMods', 'additionalCss'].includes(key)) return 'appearance';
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
