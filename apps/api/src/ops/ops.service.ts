import { Injectable, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { existsSync, readdirSync, readFileSync, statfsSync } from 'fs';
import { join, resolve } from 'path';
import { CapabilitiesService } from '../auth/capabilities.service';
import { extractSessionToken, validateSessionToken } from '../auth/session-token';
import { DbService } from '../db/db.service';
import { compareVersions } from '../extensions/package-signature';
import { OPENPRESS_VERSION } from '../extensions/plugin-manifest';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import {
  autoUpdateVetoed,
  suppressDroppedUpdates,
  validateCoreUpdate,
} from '../hooks/h4c-hooks';
import { resolveMaintenanceFilter } from '../settings/settings-hooks';
import { SettingsService } from '../settings/settings.service';
import { currentSiteId } from '../sites/site-context';
import { BACKUP_DIR } from './backup.service';

const PLUGINS_DIR = resolve(process.cwd(), 'plugins');
const THEMES_DIR = resolve(process.cwd(), 'themes-store');
const UPLOAD_DIR = resolve(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads');
export const DEFAULT_UPDATE_FEED =
  'https://api.github.com/repos/foisalislambd/openpress/releases/latest';
const UPDATE_CACHE_KEY = 'updateCheckCache';
const UPDATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export interface MaintenanceState {
  enabled: boolean;
  message: string;
  retryAfterSeconds: number;
}

export interface HealthCheck {
  id: string;
  label: string;
  status: 'good' | 'recommended' | 'critical';
  detail: string;
}

interface CatalogEntry {
  id: string;
  version: string;
  kind?: string;
  downloadUrl?: string;
}

@Injectable()
export class OpsService {
  constructor(
    private db: DbService,
    private jwt: JwtService,
    private caps: CapabilitiesService,
    private settings: SettingsService,
    // Optional so manual construction in tests/scripts still works;
    // Nest injects the global HooksService in the real app.
    @Optional() private hooks: HooksService = NOOP_HOOKS,
  ) {}

  async setMaintenance(
    dto: { enabled: boolean; message?: string; retryAfterSeconds?: number },
    actorId: string,
  ) {
    await this.settings.updateMany(
      {
        maintenanceMode: dto.enabled,
        ...(dto.message !== undefined ? { maintenanceMessage: dto.message } : {}),
        ...(dto.retryAfterSeconds !== undefined
          ? { maintenanceRetryAfter: dto.retryAfterSeconds }
          : {}),
      },
      actorId,
    );
    return this.maintenance();
  }

  /** Delete this site's transients (plugin + core cache entries). */
  async flushCache() {
    const rows = await this.db.query<{ count: string }>(
      'WITH deleted AS (DELETE FROM transients WHERE "siteId" = $1 RETURNING 1) SELECT count(*)::text AS count FROM deleted',
      [currentSiteId()],
    );
    return { flushed: true, transientsDeleted: Number(rows[0]?.count ?? 0) };
  }

  async backupSettings() {
    return {
      schedule: (await this.setting<string>('backupSchedule')) ?? 'off',
      retention: Number(await this.setting<number>('backupRetention')) || 5,
    };
  }

  async setBackupSettings(dto: { schedule?: string; retention?: number }, actorId: string) {
    await this.settings.updateMany(
      {
        ...(dto.schedule !== undefined ? { backupSchedule: dto.schedule } : {}),
        ...(dto.retention !== undefined ? { backupRetention: dto.retention } : {}),
      },
      actorId,
    );
    return {
      schedule: (await this.setting<string>('backupSchedule')) ?? 'off',
      retention: Number(await this.setting<number>('backupRetention')) || 5,
    };
  }

  async setUpdateSettings(
    dto: {
      autoUpdateCore?: boolean;
      autoUpdatePlugins?: boolean;
      autoUpdateThemes?: boolean;
      feedUrl?: string;
    },
    actorId: string,
  ) {
    await this.settings.updateMany(
      {
        ...(dto.autoUpdateCore !== undefined ? { autoUpdateCore: dto.autoUpdateCore } : {}),
        ...(dto.autoUpdatePlugins !== undefined ? { autoUpdatePlugins: dto.autoUpdatePlugins } : {}),
        ...(dto.autoUpdateThemes !== undefined ? { autoUpdateThemes: dto.autoUpdateThemes } : {}),
        ...(dto.feedUrl !== undefined ? { updateFeedUrl: dto.feedUrl } : {}),
      },
      actorId,
    );
    return this.updates(false);
  }

  private async setting<T>(key: string): Promise<T | undefined> {
    const row = await this.db.one<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return row?.value;
  }

  async maintenance(): Promise<MaintenanceState> {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM settings
       WHERE key IN ('maintenanceMode', 'maintenanceMessage', 'maintenanceRetryAfter')`,
    );
    const map = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const coreEnabled = map.maintenanceMode === true;
    const coreMessage =
      typeof map.maintenanceMessage === 'string' && map.maintenanceMessage.trim()
        ? map.maintenanceMessage.slice(0, 500)
        : 'We are doing a little maintenance. Please check back soon.';
    // maintenance.active filter, deny-safe: a plugin may turn
    // maintenance on or change the message, but can never turn off
    // maintenance an admin enabled (see resolveMaintenanceFilter).
    const filtered = resolveMaintenanceFilter(
      coreEnabled,
      coreMessage,
      await this.hooks.applyFilters('maintenance.active', {
        active: coreEnabled,
        message: coreMessage,
      }),
    );
    return {
      enabled: filtered.active,
      message: filtered.message,
      retryAfterSeconds: Math.min(86400, Math.max(60, Number(map.maintenanceRetryAfter) || 3600)),
    };
  }

  /** Admins (manage_options) always bypass maintenance mode. */
  async maintenanceBypass(req: {
    headers: Record<string, string | string[] | undefined>;
    header?: (name: string) => string | undefined;
  }): Promise<boolean> {
    const token = extractSessionToken(req);
    const claims = await validateSessionToken({ jwt: this.jwt, db: this.db }, token ?? '');
    if (!claims) return false;
    return this.caps.allows(claims.sub, 'manage_options');
  }

  private installedExtensions(dir: string, manifestName: string) {
    const found: { id: string; version: string; name: string }[] = [];
    if (!existsSync(dir)) return found;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        const manifest = JSON.parse(readFileSync(join(dir, entry.name, manifestName), 'utf8')) as {
          id?: string;
          version?: string;
          name?: string;
        };
        if (manifest.id && manifest.version) {
          found.push({ id: manifest.id, version: manifest.version, name: manifest.name ?? manifest.id });
        }
      } catch {
        // Broken extension dirs are reported by the health check, not here.
      }
    }
    return found;
  }

  private async catalog(): Promise<CatalogEntry[]> {
    const value = await this.setting<unknown>('packageCatalog');
    const manual = Array.isArray(value)
      ? value.filter(
          (item): item is CatalogEntry =>
            Boolean(item) && typeof item === 'object' && 'id' in item && 'version' in item,
        )
      : [];
    // Directory registry feed (P9): cached packages join the update
    // catalog; a hand-maintained packageCatalog entry wins on conflict.
    const cache = await this.setting<{
      feed?: { packages?: { id: string; kind: string; version: string; downloadUrl: string }[] };
    }>('registryCache');
    const fromRegistry = (cache?.feed?.packages ?? []).map((pkg) => ({
      id: pkg.id,
      kind: pkg.kind,
      version: pkg.version,
      downloadUrl: pkg.downloadUrl,
    }));
    const seen = new Set(manual.map((entry) => `${entry.kind ?? ''}:${entry.id}`));
    return [
      ...manual,
      ...fromRegistry.filter((entry) => !seen.has(`${entry.kind}:${entry.id}`)),
    ];
  }

  private extensionUpdates(installed: { id: string; version: string; name: string }[], catalog: CatalogEntry[], kind: string) {
    return installed.map((item) => {
      const remote = catalog.find(
        (entry) => entry.id === item.id && (entry.kind === undefined || entry.kind === kind),
      );
      const available =
        remote && compareVersions(item.version, remote.version) < 0
          ? { version: remote.version, downloadUrl: remote.downloadUrl ?? null }
          : null;
      return { ...item, available, checkedAgainstCatalog: Boolean(remote) };
    });
  }

  /**
   * Real update check. Core: the configured release feed (GitHub
   * releases by default), cached 12h in settings, offline-safe (a failed
   * fetch returns the last cached answer plus the error, never a fake
   * "latest"). Plugins/themes: the packageCatalog setting that the
   * stage/review install flow already trusts. Applying a core update is
   * notify-only by design (deploy = pull image + migrate); plugin/theme
   * updates go through the existing stage-review flow so a human sees
   * permissions/signature before anything is installed — the auto-update
   * toggles are stored preferences that surface availability, they never
   * silently install code.
   */
  async updates(force = false) {
    const feedUrl =
      process.env.OPENPRESS_UPDATE_FEED ||
      (await this.setting<string>('updateFeedUrl')) ||
      DEFAULT_UPDATE_FEED;
    const cached = await this.setting<{
      checkedAt: string;
      latestVersion: string | null;
      releaseUrl: string | null;
      error?: string;
    }>(UPDATE_CACHE_KEY);
    let core = cached ?? null;
    const stale = !cached || Date.now() - Date.parse(cached.checkedAt) > UPDATE_CACHE_TTL_MS;
    if (force || stale) {
      try {
        const response = await fetch(feedUrl, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': `openpress/${OPENPRESS_VERSION}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(`Update feed answered HTTP ${response.status}`);
        const body = (await response.json()) as { tag_name?: string; html_url?: string; version?: string };
        const latest = String(body.tag_name ?? body.version ?? '').replace(/^v/, '');
        if (!/^\d+\.\d+\.\d+/.test(latest)) throw new Error('Update feed did not contain a version');
        core = { checkedAt: new Date().toISOString(), latestVersion: latest, releaseUrl: body.html_url ?? null };
      } catch (error) {
        core = {
          checkedAt: new Date().toISOString(),
          latestVersion: cached?.latestVersion ?? null,
          releaseUrl: cached?.releaseUrl ?? null,
          error: error instanceof Error ? error.message : 'Update check failed',
        };
      }
      await this.db.query(
        `INSERT INTO settings (key, value, autoload, "updatedAt")
         VALUES ($1, $2::jsonb, false, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
        [UPDATE_CACHE_KEY, JSON.stringify(core)],
      );
    }
    const catalog = await this.catalog();
    const toggles = {
      autoUpdateCore: (await this.setting<boolean>('autoUpdateCore')) === true,
      autoUpdatePlugins: (await this.setting<boolean>('autoUpdatePlugins')) === true,
      autoUpdateThemes: (await this.setting<boolean>('autoUpdateThemes')) === true,
    };
    const coreNotice = {
      currentVersion: OPENPRESS_VERSION,
      latestVersion: core?.latestVersion ?? null,
      updateAvailable: Boolean(
        core?.latestVersion && compareVersions(OPENPRESS_VERSION, core.latestVersion) < 0,
      ),
      releaseUrl: core?.releaseUrl ?? null,
      checkedAt: core?.checkedAt ?? null,
      error: core?.error ?? null,
      applyMode: 'notify-only' as const,
      note: 'Core updates are applied by deploying the new release (pull + migrate); OpenPress never overwrites its own code in place.',
    };
    // updates.core may only suppress or downgrade the notice; it can
    // never invent a newer version than the feed reported.
    const filteredCore = validateCoreUpdate(
      await this.hooks.applyFilters('updates.core', structuredClone(coreNotice), {
        update: structuredClone(coreNotice),
      }),
      coreNotice,
    );
    // updates.plugins / updates.themes are subset-only notice filters:
    // dropped entries keep their row, lose their `available` notice.
    const filterNotices = async (
      hook: 'updates.plugins' | 'updates.themes',
      entries: ReturnType<OpsService['extensionUpdates']>,
    ) => {
      const notices = entries.filter((entry) => entry.available);
      const filtered = await this.hooks.applyFilters(hook, structuredClone(notices), {
        updates: structuredClone(notices),
      });
      return suppressDroppedUpdates(filtered, entries);
    };
    const plugins = await filterNotices(
      'updates.plugins',
      this.extensionUpdates(this.installedExtensions(PLUGINS_DIR, 'plugin.json'), catalog, 'plugin'),
    );
    const themes = await filterNotices(
      'updates.themes',
      this.extensionUpdates(this.installedExtensions(THEMES_DIR, 'theme.json'), catalog, 'theme'),
    );
    // Auto-update evaluation. OpenPress never silently installs code
    // (core is deploy-applied, extensions go through stage/review), so
    // an enabled toggle produces notify-only results; the
    // updates.before_auto filter may veto an item outright, and
    // updates.auto_complete reports the outcome of the evaluation.
    const candidates: { kind: string; id: string; fromVersion: string; toVersion: string }[] = [];
    if (toggles.autoUpdateCore && filteredCore.updateAvailable && filteredCore.latestVersion) {
      candidates.push({
        kind: 'core',
        id: 'openpress',
        fromVersion: OPENPRESS_VERSION,
        toVersion: filteredCore.latestVersion,
      });
    }
    if (toggles.autoUpdatePlugins) {
      for (const entry of plugins) {
        if (entry.available) {
          candidates.push({
            kind: 'plugin',
            id: entry.id,
            fromVersion: entry.version,
            toVersion: entry.available.version,
          });
        }
      }
    }
    if (toggles.autoUpdateThemes) {
      for (const entry of themes) {
        if (entry.available) {
          candidates.push({
            kind: 'theme',
            id: entry.id,
            fromVersion: entry.version,
            toVersion: entry.available.version,
          });
        }
      }
    }
    const results: ((typeof candidates)[number] & { status: 'vetoed' | 'notify-only' })[] = [];
    for (const item of candidates) {
      const verdict = await this.hooks.applyFilters('updates.before_auto', true, { item });
      results.push({ ...item, status: autoUpdateVetoed(verdict) ? 'vetoed' : 'notify-only' });
    }
    if (toggles.autoUpdateCore || toggles.autoUpdatePlugins || toggles.autoUpdateThemes) {
      await this.hooks.doAction('updates.auto_complete', { results });
    }
    return {
      core: filteredCore,
      plugins,
      themes,
      catalogConfigured: catalog.length > 0,
      toggles,
      autoUpdate: { results },
    };
  }

  async healthChecks(): Promise<{ status: 'good' | 'recommended' | 'critical'; checks: HealthCheck[] }> {
    const checks: HealthCheck[] = [];
    const add = (id: string, label: string, status: HealthCheck['status'], detail: string) =>
      checks.push({ id, label, status, detail });

    try {
      const row = await this.db.one<{ ok: number; version: string }>(
        `SELECT 1 AS ok, current_setting('server_version') AS version`,
      );
      add('database', 'Database', row?.ok === 1 ? 'good' : 'critical', `PostgreSQL ${row?.version ?? 'unknown'} responded.`);
    } catch (error) {
      add('database', 'Database', 'critical', `Database query failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }

    const nodeMajor = Number(process.versions.node.split('.')[0]);
    add(
      'runtime',
      'Runtime versions',
      nodeMajor >= 20 ? 'good' : 'recommended',
      `Node ${process.versions.node}, OpenPress ${OPENPRESS_VERSION}.`,
    );

    for (const [id, label, dir] of [
      ['disk-uploads', 'Uploads disk space', UPLOAD_DIR],
      ['disk-backups', 'Backups disk space', BACKUP_DIR],
    ] as const) {
      try {
        const stats = statfsSync(existsSync(dir) ? dir : process.cwd());
        const freeGb = (stats.bavail * stats.bsize) / 1024 ** 3;
        add(id, label, freeGb < 0.5 ? 'critical' : freeGb < 2 ? 'recommended' : 'good',
          `${freeGb.toFixed(1)} GB free${existsSync(dir) ? '' : ' (directory not created yet)'}.`);
      } catch {
        add(id, label, 'recommended', 'Could not read filesystem statistics.');
      }
    }

    try {
      const overdue = await this.db.one<{ count: string }>(
        `SELECT count(*) AS count FROM cron_events
         WHERE "nextRunAt" < now() - interval '15 minutes'
           AND ("lockedUntil" IS NULL OR "lockedUntil" < now())`,
      );
      const count = Number(overdue?.count ?? 0);
      add('cron', 'Scheduled events', count > 0 ? 'recommended' : 'good',
        count > 0 ? `${count} event(s) are overdue; is the worker running?` : 'No overdue scheduled events.');
    } catch {
      add('cron', 'Scheduled events', 'recommended', 'Cron table could not be read.');
    }

    add(
      'mail',
      'Email (SMTP)',
      process.env.SMTP_HOST ? 'good' : 'recommended',
      process.env.SMTP_HOST
        ? `SMTP host configured (${process.env.SMTP_HOST}).`
        : 'SMTP_HOST is not set; mail is queued locally and password resets will not be delivered.',
    );

    const origin = process.env.WEB_ORIGIN || process.env.API_PUBLIC_URL || '';
    add(
      'https',
      'HTTPS',
      origin.startsWith('https://') ? 'good' : 'recommended',
      origin
        ? `Public origin is ${origin}.`
        : 'WEB_ORIGIN/API_PUBLIC_URL not set; set them so links and cookies use the real origin.',
    );

    const brokenPlugins = this.brokenExtensions(PLUGINS_DIR, 'plugin.json');
    const brokenThemes = this.brokenExtensions(THEMES_DIR, 'theme.json');
    add(
      'extensions',
      'Plugins & themes',
      brokenPlugins.length + brokenThemes.length > 0 ? 'recommended' : 'good',
      brokenPlugins.length + brokenThemes.length > 0
        ? `Unreadable manifests: ${[...brokenPlugins, ...brokenThemes].join(', ')}.`
        : `${this.installedExtensions(PLUGINS_DIR, 'plugin.json').length} plugin(s), ${this.installedExtensions(THEMES_DIR, 'theme.json').length} theme(s) installed, manifests readable.`,
    );

    try {
      const last = await this.db.one<{ createdAt: Date }>(
        'SELECT "createdAt" FROM backups ORDER BY "createdAt" DESC LIMIT 1',
      );
      const ageDays = last ? (Date.now() - new Date(last.createdAt).getTime()) / 86400000 : Infinity;
      add('backup', 'Backups', ageDays <= 7 ? 'good' : 'recommended',
        last ? `Last stored backup ${ageDays < 1 ? 'today' : `${Math.floor(ageDays)} day(s) ago`}.` : 'No stored backup yet. Create one under Tools → Backup.');
    } catch {
      add('backup', 'Backups', 'recommended', 'Backup table missing; run migrations.');
    }

    const maintenance = await this.maintenance();
    add('maintenance', 'Maintenance mode', maintenance.enabled ? 'recommended' : 'good',
      maintenance.enabled ? 'Maintenance mode is ON; visitors see the maintenance page.' : 'Site is live.');

    const updateCache = await this.setting<{ latestVersion?: string | null; error?: string }>(UPDATE_CACHE_KEY);
    add(
      'updates',
      'Updates',
      updateCache?.error ? 'recommended' : 'good',
      updateCache?.error
        ? `Last update check failed: ${updateCache.error}`
        : updateCache?.latestVersion
          ? compareVersions(OPENPRESS_VERSION, updateCache.latestVersion) < 0
            ? `OpenPress ${updateCache.latestVersion} is available (you run ${OPENPRESS_VERSION}).`
            : `OpenPress ${OPENPRESS_VERSION} is current as of the last check.`
          : 'No update check has run yet; open Dashboard → Updates.',
    );

    add(
      'rest',
      'REST API',
      'good',
      'This check ran through the API itself; public REST reachability follows the same process.',
    );
    add(
      'debug',
      'Debug mode',
      process.env.NODE_ENV === 'production' ? 'good' : 'recommended',
      `NODE_ENV=${process.env.NODE_ENV ?? 'unset'}.`,
    );

    const status = checks.some((check) => check.status === 'critical')
      ? 'critical'
      : checks.some((check) => check.status === 'recommended')
        ? 'recommended'
        : 'good';
    return { status, checks };
  }

  private brokenExtensions(dir: string, manifestName: string): string[] {
    if (!existsSync(dir)) return [];
    const broken: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        JSON.parse(readFileSync(join(dir, entry.name, manifestName), 'utf8'));
      } catch {
        broken.push(entry.name);
      }
    }
    return broken;
  }

  /** Redacted debug info for support copy/paste: names and counts, no secrets. */
  async debugInfo() {
    const counts: Record<string, number> = {};
    for (const table of ['users', 'contents', 'comments', 'media', 'sites', 'cron_events', 'backups']) {
      try {
        const row = await this.db.one<{ count: string }>(`SELECT count(*) AS count FROM "${table}"`);
        counts[table] = Number(row?.count ?? 0);
      } catch {
        counts[table] = -1;
      }
    }
    const settingsRows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM settings WHERE key IN
       ('siteTitle','activeTheme','siteLanguage','timezone','blogPublic','maintenanceMode','backupSchedule')`,
    );
    const envPresent = [
      'DATABASE_URL', 'REDIS_URL', 'SMTP_HOST', 'WEB_ORIGIN', 'API_PUBLIC_URL',
      'OPENPRESS_UPDATE_FEED', 'BACKUP_DIR', 'UPLOAD_DIR', 'OPENPRESS_CODE_THEMES',
    ].filter((name) => Boolean(process.env[name]));
    const info = {
      openpressVersion: OPENPRESS_VERSION,
      nodeVersion: process.versions.node,
      platform: `${process.platform}/${process.arch}`,
      nodeEnv: process.env.NODE_ENV ?? 'unset',
      counts,
      settings: Object.fromEntries(settingsRows.map((row) => [row.key, row.value])),
      plugins: this.installedExtensions(PLUGINS_DIR, 'plugin.json'),
      themes: this.installedExtensions(THEMES_DIR, 'theme.json'),
      envPresent,
      generatedAt: new Date().toISOString(),
    };
    const text = [
      `OpenPress ${info.openpressVersion} (Node ${info.nodeVersion}, ${info.platform}, NODE_ENV=${info.nodeEnv})`,
      `Counts: ${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(', ')}`,
      `Settings: ${JSON.stringify(info.settings)}`,
      `Plugins: ${info.plugins.map((plugin) => `${plugin.id}@${plugin.version}`).join(', ') || 'none'}`,
      `Themes: ${info.themes.map((theme) => `${theme.id}@${theme.version}`).join(', ') || 'none'}`,
      `Env present (names only): ${envPresent.join(', ') || 'none'}`,
    ].join('\n');
    return { info, text };
  }
}
