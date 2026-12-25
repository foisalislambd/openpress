import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import AdmZip from 'adm-zip';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { randomBytes, randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join, resolve, sep } from 'path';
import { composeIsolatedDocument, isPluginFilePath, isPluginPath, resolvePluginFile } from './isolated-app';
import { DbService } from '../db/db.service';
import { HooksService } from '../hooks/hooks.service';
import { suppressDroppedUpdates } from '../hooks/h4c-hooks';
import { ExtensionRegistry, normalizeBlockVariations } from './extension-registry';
import { hashPackageFiles, SIGNATURE_FILE, verifyPackageHash, compareVersions, PackageSignature } from './package-signature';
import {
  MAX_PLUGIN_HISTORY,
  MAX_PLUGIN_MANIFEST_BYTES,
  manifestsDeepEqual,
  normalizeZipEntryName,
  sortPluginHistoryNewestFirst,
  validatePluginZipEntries,
} from './plugin-package';
import { requestPublic } from '../security/outbound-url';
import { hostAllowed, PluginRegistration, SandboxHandle, startPluginSandbox } from './sandbox/plugin-sandbox';
import {
  isReservedPluginId,
  PluginManifest,
  validatePluginManifest,
} from './plugin-manifest';
import { activeDependents, bulkPluginOrder, BulkPluginAction, pluginActivationOrder } from './plugin-order';
import { normalizeAdminFields, validateAdminFieldValue } from './admin-fields';
import { CoreRegistry, optionType } from '../core/core-registry';
import { TransientsService } from '../sites/transients.service';
import { CronService } from '../cron/cron.service';
import {
  CORE_CAPABILITY_NAMES,
  PLUGIN_OWNER_META_KEY,
  assertPluginCallAllowed,
  clampPluginPriority,
  collectionFromRegistration,
  handlePluginCall,
  pluginAuthorId,
  pluginOwnsContent,
  pluginRegistrationPermission,
  rewritePatternError,
  sensitiveHookPermission,
  NOT_HANDLED,
} from './plugin-calls';
import { parseGraphqlField, parseGraphqlType } from './plugin-graphql';
import { kses } from '../html/kses';
import { isUndefinedTable } from '../db/errors';
import { currentSiteId } from '../sites/site-context';

export type { PluginManifest };
export {
  validatePluginZipEntries,
  manifestsDeepEqual,
  sortPluginHistoryNewestFirst,
} from './plugin-package';

interface LoadedPlugin {
  manifest: PluginManifest;
  dir: string;
  mustUse?: boolean;
  handle: SandboxHandle;
  lifecycle: { install?: string; deactivate?: string; uninstall?: string };
  migrations: { version: string; id: string }[];
  dispose: () => void;
}

interface StagedPlugin {
  dir: string;
  manifest: PluginManifest;
  hash: string;
  signatureStatus: 'trusted' | 'unsigned' | 'invalid';
  createdAt: number;
  /** Stage tokens are bound to the admin and site that staged them. */
  userId: string;
  siteId: string;
}

export interface PluginActor {
  userId: string;
  siteId: string;
}

const PLUGINS_DIR = resolve(process.cwd(), 'plugins');
const ENABLED_KEY = 'enabledPlugins';
const ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const STAGE_TTL_MS = 15 * 60 * 1000;
const MAX_STAGED = 20;
const MAX_STORAGE_VALUE_BYTES = 64 * 1024;
const MAX_TRANSIENT_VALUE_BYTES = 64 * 1024;

@Injectable()
export class PluginsService implements OnModuleInit {
  private readonly logger = new Logger('Plugins');
  private loaded = new Map<string, LoadedPlugin>();
  private errors = new Map<string, string>();
  private staged = new Map<string, StagedPlugin>();
  /** Per-plugin install/rollback/toggle mutex (single process). */
  private operations = new Set<string>();
  /** Sliding-window rate budgets keyed by plugin + bucket. */
  private rateWindows = new Map<string, number[]>();
  private sweepTimer: NodeJS.Timeout | null = null;
  /**
   * Cached site_plugins matrix for per-site hook dispatch. Refreshed on
   * every matrix write through this service and at most every 5s
   * otherwise (network-service writes that bypass this service are
   * picked up within that window). Dispatch itself is a Set lookup.
   */
  private siteMatrixCache: {
    at: number;
    network: Set<string>;
    bySite: Map<string, Set<string>>;
    legacy: Set<string>;
    hasRows: boolean;
  } | null = null;
  private siteMatrixInflight: Promise<void> | null = null;

  constructor(
    private db: DbService,
    private hooks: HooksService,
    private registry: ExtensionRegistry,
    private core: CoreRegistry,
    private transients: TransientsService,
    private cron: CronService,
  ) {
    // Per-site hook dispatch filtering (see HooksService.siteGate).
    if (typeof this.hooks.setPluginSiteResolver === 'function') {
      this.hooks.setPluginSiteResolver((pluginId, siteId) =>
        this.pluginEnabledForSite(pluginId, siteId),
      );
    }
  }

  /** Whether a plugin may receive hooks dispatched for a site. */
  async pluginEnabledForSite(pluginId: string, siteId: string): Promise<boolean> {
    if (this.isMustUse(pluginId)) return true;
    await this.refreshSiteMatrix();
    const matrix = this.siteMatrixCache;
    if (!matrix) return true;
    if (matrix.network.has(pluginId)) return true;
    if (matrix.bySite.get(siteId)?.has(pluginId)) return true;
    // Pre-migration installs: no matrix rows, legacy list = primary site.
    return !matrix.hasRows && siteId === 'site_main' && matrix.legacy.has(pluginId);
  }

  private async refreshSiteMatrix(): Promise<void> {
    if (this.siteMatrixCache && Date.now() - this.siteMatrixCache.at < 5_000) return;
    if (this.siteMatrixInflight) return this.siteMatrixInflight;
    this.siteMatrixInflight = (async () => {
      const rows = await this.sitePluginRows();
      const network = new Set<string>();
      const bySite = new Map<string, Set<string>>();
      for (const row of rows) {
        if (!row.enabled) continue;
        if (row.siteId === '*') network.add(row.pluginId);
        else {
          const set = bySite.get(row.siteId) ?? new Set<string>();
          set.add(row.pluginId);
          bySite.set(row.siteId, set);
        }
      }
      this.siteMatrixCache = {
        at: Date.now(),
        network,
        bySite,
        legacy: rows.length === 0 ? new Set(await this.legacyEnabledIds()) : new Set(),
        hasRows: rows.length > 0,
      };
    })().finally(() => {
      this.siteMatrixInflight = null;
    });
    return this.siteMatrixInflight;
  }

  private invalidateSiteMatrix() {
    this.siteMatrixCache = null;
  }

  async onModuleInit() {
    if (!existsSync(PLUGINS_DIR)) mkdirSync(PLUGINS_DIR, { recursive: true });
    this.sweepStaged();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweepStaged(), 5 * 60 * 1000);
      this.sweepTimer.unref?.();
    }
    // Must-use plugins (OPENPRESS_MUST_USE_DIR, ops-managed on disk) load
    // first and always; they are never toggleable from the admin/API.
    const mustUse = this.mustUseIds();
    const mustUseNodes = mustUse.map((id) => {
      let dependencies: string[] = [];
      try {
        dependencies = this.readManifest(this.pluginDir(id)).dependencies ?? [];
      } catch (error) {
        this.errors.set(id, error instanceof Error ? error.message : String(error));
      }
      return { id, dependencies, enabled: true };
    });
    const mustUsePlan = pluginActivationOrder([
      ...mustUseNodes,
      ...this.installedIds()
        .filter((id) => !mustUse.includes(id))
        .map((id) => ({ id, dependencies: [] as string[], enabled: true })),
    ]);
    for (const error of mustUsePlan.errors) {
      const id = error.split(' ')[0];
      if (mustUse.includes(id)) this.errors.set(id, error);
    }
    for (const id of mustUsePlan.order.filter((id) => mustUse.includes(id))) {
      try {
        await this.load(id);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.errors.set(id, message);
        this.logger.error(`Failed to load must-use plugin "${id}": ${message}`);
      }
    }
    // Recovery mode (P10): paused plugins and, in safe mode, every
    // non-must-use plugin are skipped at boot. Load failures are recorded
    // to extension_errors so the recovery screen/link can pause them.
    const paused = new Set(
      (
        await this.db
          .query<{ pluginId: string }>('SELECT "pluginId" FROM paused_plugins')
          .catch(() => [] as { pluginId: string }[])
      ).map((row) => row.pluginId),
    );
    const safeModeRow = await this.db
      .one<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'recoverySafeMode'`)
      .catch(() => null);
    const safeMode = safeModeRow?.value === true;
    if (safeMode) this.logger.warn('Recovery safe mode is ON: non-must-use plugins are not loaded');
    const enabled = new Set(
      (await this.enabledIds()).filter((id) => !safeMode && !paused.has(id)),
    );
    for (const id of paused) this.errors.set(id, 'Paused by recovery mode');
    const nodes = this.installedIds()
      .filter((id) => !mustUse.includes(id))
      .map((id) => {
        let dependencies: string[] = [];
        try {
          dependencies = this.readManifest(join(PLUGINS_DIR, id)).dependencies ?? [];
        } catch (error) {
          this.errors.set(id, error instanceof Error ? error.message : String(error));
        }
        return { id, dependencies, enabled: enabled.has(id) };
      });
    const plan = pluginActivationOrder(nodes);
    for (const error of plan.errors) this.logger.error(error);
    for (const id of plan.order) {
      try {
        await this.load(id);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.errors.set(id, message);
        this.logger.error(`Failed to load plugin "${id}": ${message}`);
        await this.db
          .query(
            `INSERT INTO extension_errors (id, "pluginId", message, context) VALUES ($1, $2, $3, 'load')`,
            [randomUUID(), id, message.slice(0, 2000)],
          )
          .catch(() => undefined);
      }
    }
    for (const error of plan.errors) {
      const id = error.split(' ')[0];
      if (id && !this.errors.has(id)) this.errors.set(id, error);
    }
    await this.hooks.doAction('plugins_loaded');
    await this.hooks.doAction('init');
  }

  async list() {
    const siteEnabled = await this.enabledForSite(currentSiteId());
    const networkEnabled = await this.networkEnabledIds();
    const mustUse = this.mustUseIds();
    const ids = [...mustUse, ...this.installedIds().filter((id) => !mustUse.includes(id))];
    return ids.map((id) => {
      const isMustUse = mustUse.includes(id);
      let manifest: PluginManifest;
      try {
        manifest = this.readManifest(this.pluginDir(id));
        this.validateManifest(manifest);
        if (manifest.id !== id) throw new Error(`Manifest id "${manifest.id}" does not match directory "${id}"`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          id,
          name: id,
          version: '',
          main: '',
          enabled: isMustUse || networkEnabled.includes(id) || siteEnabled.includes(id),
          networkEnabled: networkEnabled.includes(id),
          siteEnabled: siteEnabled.includes(id),
          loaded: false,
          mustUse: isMustUse,
          permissions: [],
          requires: {},
          allowedHosts: [],
          sandbox: true,
          canRollback: !isMustUse && this.historyNames(id).length > 0,
          error: message,
        };
      }
      return {
        ...manifest,
        id,
        enabled: isMustUse || networkEnabled.includes(id) || siteEnabled.includes(id),
        networkEnabled: networkEnabled.includes(id),
        siteEnabled: siteEnabled.includes(id),
        loaded: this.loaded.has(id),
        mustUse: isMustUse,
        permissions: manifest.permissions ?? [],
        requires: manifest.requires ?? {},
        allowedHosts: manifest.allowedHosts ?? [],
        sandbox: true,
        canRollback: !isMustUse && this.historyNames(id).length > 0,
        error: this.errors.get(id) ?? null,
      };
    });
  }

  hookReport() {
    const plugins = [...this.loaded.entries()].map(([id, plugin]) => {
      const registrations = plugin.handle.registrations
        .filter((item) => item.kind === 'action' || item.kind === 'filter')
        .map((item) => ({
          kind: item.kind,
          hook: item.event ?? '',
          priority: item.priority ?? 10,
        }));
      return {
        id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        loaded: true,
        sandbox: true,
        error: this.errors.get(id) ?? null,
        registrations,
      };
    });
    const failed = [...this.errors.entries()]
      .filter(([id]) => !this.loaded.has(id))
      .map(([id, error]) => ({
        id,
        name: id,
        version: '',
        loaded: false,
        sandbox: true,
        error,
        registrations: [] as { kind: string; hook: string; priority: number }[],
      }));
    return { plugins: [...plugins, ...failed] };
  }

  async stage(file: Express.Multer.File, actor?: PluginActor) {
    if (!file?.buffer && !file?.path) throw new BadRequestException('No file uploaded');
    this.sweepStaged();
    if (this.staged.size >= MAX_STAGED) {
      throw new BadRequestException('Too many staged plugin uploads; commit or wait for them to expire');
    }
    let zip: AdmZip;
    try {
      zip = new AdmZip(file.buffer ?? file.path);
    } catch {
      throw new BadRequestException('Uploaded file is not a readable zip');
    }
    // Zip-bomb / duplicate-entry / traversal checks run on the central
    // directory before a single byte is extracted.
    const zipError = validatePluginZipEntries(zip.getEntries());
    if (zipError) throw new BadRequestException(zipError);
    const { manifest, rootPrefix } = this.findManifestInZip(zip, 'plugin.json');
    this.validateManifest(manifest);
    this.assertNotMustUse(manifest.id, 'install');
    const token = randomUUID();
    const dest = join(tmpdir(), 'openpress-stage', token);
    try {
      this.extract(zip, rootPrefix, dest);
      // The manifest on disk must be exactly the one that will be reviewed:
      // re-read it after extraction and require deep equality.
      const onDisk = this.readManifest(dest);
      if (!manifestsDeepEqual(onDisk, manifest)) {
        throw new BadRequestException('Extracted plugin.json does not match the reviewed manifest');
      }
      if (!existsSync(join(dest, manifest.main))) {
        throw new BadRequestException(`Plugin main file "${manifest.main}" not found in zip`);
      }
      const files = this.packageFiles(dest);
      const hash = hashPackageFiles(files);
      const signatureStatus = await this.signatureStatus(dest, hash);
      if (signatureStatus === 'invalid') {
        throw new BadRequestException('Package signature does not match a trusted key');
      }
      this.staged.set(token, {
        dir: dest,
        manifest,
        hash,
        signatureStatus,
        createdAt: Date.now(),
        userId: actor?.userId ?? '',
        siteId: actor?.siteId ?? currentSiteId(),
      });
      return {
        token,
        manifest,
        hash,
        signatureStatus,
        permissions: manifest.permissions ?? [],
        allowedHosts: manifest.allowedHosts ?? [],
        allowedPorts: manifest.allowedPorts ?? [],
        requires: manifest.requires ?? {},
      };
    } catch (error) {
      rmSync(dest, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Atomic install/update: stage a verified copy beside the live plugin,
   * rename-swap it in, then load. Any failure restores the previous files
   * and enabled state (and reloads the previous version if it was enabled).
   * The stage token is bound to user+site and is single-use.
   */
  async commit(token: string, actor?: PluginActor) {
    this.sweepStaged();
    const staged = this.staged.get(token);
    if (!staged) {
      throw new NotFoundException('That install review expired. Upload the package again.');
    }
    if (
      (actor && staged.userId && actor.userId !== staged.userId) ||
      (actor && actor.siteId !== staged.siteId)
    ) {
      throw new NotFoundException('That install review expired. Upload the package again.');
    }
    // Single-use: consume the token before doing any work so concurrent
    // commits of the same token cannot race.
    this.staged.delete(token);
    const { manifest } = staged;
    this.assertNotMustUse(manifest.id, 'install');
    return this.withOperationLock(manifest.id, async () => {
      try {
        // Re-verify the staged tree at commit time (tamper / partial write).
        const onDisk = this.readManifest(staged.dir);
        if (!manifestsDeepEqual(onDisk, manifest)) {
          throw new BadRequestException('Staged plugin.json no longer matches the reviewed manifest');
        }
        const hash = hashPackageFiles(this.packageFiles(staged.dir));
        if (hash !== staged.hash) {
          throw new BadRequestException('Staged plugin files changed after review; upload the package again');
        }
        const dest = join(PLUGINS_DIR, manifest.id);
        const existed = existsSync(dest);
        const wasEnabled = existed ? (await this.enabledForSite(currentSiteId())).includes(manifest.id) : true;
        const previousVersion = existed ? this.safeManifestVersion(dest) : null;
        const incoming = join(PLUGINS_DIR, `.incoming-${manifest.id}-${randomUUID()}`);
        const backup = join(PLUGINS_DIR, `.backup-${manifest.id}-${randomUUID()}`);
        mkdirSync(PLUGINS_DIR, { recursive: true });
        cpSync(staged.dir, incoming, { recursive: true });
        // Preflight the exact tree that will go live.
        const incomingManifest = this.readManifest(incoming);
        if (!manifestsDeepEqual(incomingManifest, manifest) || !existsSync(join(incoming, manifest.main))) {
          rmSync(incoming, { recursive: true, force: true });
          throw new BadRequestException('Staged plugin failed preflight checks');
        }
        this.unload(manifest.id);
        let swapped = false;
        try {
          if (existed) renameSync(dest, backup);
          renameSync(incoming, dest);
          swapped = true;
          await this.setEnabled(manifest.id, wasEnabled);
          if (wasEnabled) await this.load(manifest.id);
        } catch (error) {
          // Restore previous files + enabled state, reload previous version.
          this.unload(manifest.id);
          rmSync(dest, { recursive: true, force: true });
          rmSync(incoming, { recursive: true, force: true });
          if (existed && existsSync(backup)) renameSync(backup, dest);
          await this.setEnabled(manifest.id, existed && wasEnabled).catch(() => undefined);
          if (existed && wasEnabled) {
            await this.load(manifest.id).catch((reloadError) => {
              this.errors.set(
                manifest.id,
                reloadError instanceof Error ? reloadError.message : String(reloadError),
              );
            });
          }
          const message = error instanceof Error ? error.message : String(error);
          this.errors.set(manifest.id, message);
          throw new BadRequestException(
            `Plugin "${manifest.id}" failed to load and the previous version was restored: ${message}`,
          );
        }
        void swapped;
        if (existed && existsSync(backup)) {
          const history = join(
            PLUGINS_DIR,
            '.history',
            manifest.id,
            `${previousVersion ?? '0.0.0'}-${Date.now()}`,
          );
          mkdirSync(join(history, '..'), { recursive: true });
          renameSync(backup, history);
          this.pruneHistory(manifest.id);
        }
        await this.rememberRelease(manifest, staged.hash, staged.signatureStatus).catch((error) =>
          this.logger.error(`Could not record plugin release: ${error}`),
        );
        this.errors.delete(manifest.id);
        await this.hooks.doAction('extension.updated', {
          kind: 'plugin',
          id: manifest.id,
          fromVersion: previousVersion,
          toVersion: manifest.version,
        });
        this.logger.log(`Installed plugin "${manifest.id}" v${manifest.version} (${staged.signatureStatus})`);
        return {
          ...manifest,
          enabled: wasEnabled,
          loaded: this.loaded.has(manifest.id),
          signatureStatus: staged.signatureStatus,
        };
      } finally {
        rmSync(staged.dir, { recursive: true, force: true });
      }
    });
  }

  /**
   * Roll back to the newest history entry (by timestamp, then semver).
   * The restored tree is hash-verified, the current tree is kept until the
   * restore loads, and the enabled state is respected.
   */
  async rollback(id: string) {
    this.assertNotMustUse(id, 'roll back');
    this.assertInstalled(id);
    return this.withOperationLock(id, async () => {
      const historyRoot = join(PLUGINS_DIR, '.history', id);
      const names = this.historyNames(id);
      const previous = names[0];
      if (!previous) throw new NotFoundException('No previous release to roll back to');
      const historyDir = join(historyRoot, previous);
      const restoredManifest = this.readManifest(historyDir);
      this.validateManifest(restoredManifest);
      if (restoredManifest.id !== id) {
        throw new BadRequestException('History entry manifest id does not match the plugin');
      }
      const hash = hashPackageFiles(this.packageFiles(historyDir));
      await this.assertRollbackHash(id, restoredManifest.version, historyDir, hash);
      const dest = join(PLUGINS_DIR, id);
      const wasEnabled = (await this.enabledForSite(currentSiteId())).includes(id);
      const currentVersion = this.safeManifestVersion(dest);
      const incoming = join(PLUGINS_DIR, `.incoming-${id}-${randomUUID()}`);
      const backup = join(PLUGINS_DIR, `.backup-${id}-${randomUUID()}`);
      cpSync(historyDir, incoming, { recursive: true });
      this.unload(id);
      try {
        renameSync(dest, backup);
        renameSync(incoming, dest);
        if (wasEnabled) await this.load(id);
      } catch (error) {
        this.unload(id);
        rmSync(dest, { recursive: true, force: true });
        rmSync(incoming, { recursive: true, force: true });
        if (existsSync(backup)) renameSync(backup, dest);
        if (wasEnabled) {
          await this.load(id).catch((reloadError) => {
            this.errors.set(id, reloadError instanceof Error ? reloadError.message : String(reloadError));
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new BadRequestException(`Rollback of "${id}" failed and the current version was kept: ${message}`);
      }
      // Success: the version we rolled away from becomes the newest history
      // entry, and the restored entry is consumed.
      const history = join(historyRoot, `${currentVersion ?? '0.0.0'}-${Date.now()}`);
      mkdirSync(historyRoot, { recursive: true });
      if (existsSync(backup)) renameSync(backup, history);
      rmSync(historyDir, { recursive: true, force: true });
      this.pruneHistory(id);
      const signatureStatus = await this.signatureStatus(dest, hash).catch(() => 'unsigned' as const);
      await this.rememberRelease(restoredManifest, hash, signatureStatus).catch((error) =>
        this.logger.error(`Could not record plugin rollback: ${error}`),
      );
      this.errors.delete(id);
      await this.hooks.doAction('extension.updated', {
        kind: 'plugin',
        id,
        fromVersion: currentVersion,
        toVersion: restoredManifest.version,
      });
      return {
        id,
        restored: previous,
        version: restoredManifest.version,
        enabled: wasEnabled,
        loaded: this.loaded.has(id),
      };
    });
  }

  private async assertRollbackHash(id: string, version: string, dir: string, hash: string) {
    // If a signature file is present it must verify against a trusted key.
    const status = await this.signatureStatus(dir, hash);
    if (status === 'invalid') {
      throw new BadRequestException('History entry signature does not match a trusted key');
    }
    // If releases were recorded for this version, the tree must match one.
    try {
      const rows = await this.db.query<{ sha256: string }>(
        'SELECT sha256 FROM plugin_releases WHERE "pluginId" = $1 AND version = $2',
        [id, version],
      );
      if (rows.length > 0 && !rows.some((row) => row.sha256 === hash)) {
        throw new BadRequestException('History entry hash does not match the recorded release');
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      if (!isUndefinedTable(error)) throw error;
    }
  }

  private historyNames(id: string) {
    const root = join(PLUGINS_DIR, '.history', id);
    if (!existsSync(root)) return [];
    return sortPluginHistoryNewestFirst(
      readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
  }

  private pruneHistory(id: string) {
    const names = this.historyNames(id);
    for (const name of names.slice(MAX_PLUGIN_HISTORY)) {
      rmSync(join(PLUGINS_DIR, '.history', id, name), { recursive: true, force: true });
    }
  }

  private safeManifestVersion(dir: string) {
    try {
      const version = this.readManifest(dir).version;
      return typeof version === 'string' && /^[0-9A-Za-z.+-]+$/.test(version) ? version : null;
    } catch {
      return null;
    }
  }

  private async withOperationLock<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.operations.has(id)) {
      throw new BadRequestException(`Another operation is already running for plugin "${id}"`);
    }
    this.operations.add(id);
    try {
      return await run();
    } finally {
      this.operations.delete(id);
    }
  }

  /** Delete expired staged uploads and orphaned stage dirs from restarts. */
  private sweepStaged() {
    const now = Date.now();
    for (const [token, staged] of this.staged) {
      if (now - staged.createdAt > STAGE_TTL_MS) {
        this.staged.delete(token);
        rmSync(staged.dir, { recursive: true, force: true });
      }
    }
    const root = join(tmpdir(), 'openpress-stage');
    if (!existsSync(root)) return;
    const live = new Set([...this.staged.values()].map((staged) => resolve(staged.dir)));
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

  async updates() {
    const catalog = await this.catalog();
    const installed = await this.list();
    const core = installed.map((plugin) => {
      const remote = catalog.find((item) => item.id === plugin.id);
      const available = remote && compareVersions(plugin.version, remote.version) < 0 ? remote : null;
      return { id: plugin.id, version: plugin.version, available };
    });
    // update_plugins equivalent, subset-only: a dropped entry keeps its
    // row but loses its update notice; plugins cannot invent updates.
    const notices = core.filter((entry) => entry.available);
    const filtered = await this.hooks.applyFilters('updates.plugins', structuredClone(notices), {
      updates: structuredClone(notices),
    });
    return suppressDroppedUpdates(filtered, core);
  }

  async toggle(id: string) {
    this.assertNotMustUse(id, 'activate or deactivate');
    this.assertInstalled(id);
    if ((await this.networkEnabledIds()).includes(id)) {
      throw new BadRequestException(
        `Plugin "${id}" is network-activated; only a network admin can deactivate it`,
      );
    }
    const enabled = await this.enabledForSite(currentSiteId());
    return this.setPluginEnabled(id, !enabled.includes(id));
  }

  /** Network-activate/deactivate: on for every site, subsites cannot opt out. */
  async setNetworkEnabled(id: string, enabled: boolean) {
    this.assertNotMustUse(id, 'activate or deactivate');
    this.assertInstalled(id);
    await this.writeSitePlugin('*', id, enabled);
    await this.syncLegacyEnabled();
    if (enabled && !this.loaded.has(id)) await this.load(id);
    if (!enabled && !(await this.enabledIds()).includes(id) && this.loaded.has(id)) {
      await this.shutdown(id, 'deactivate');
    }
    return { id, networkEnabled: enabled, loaded: this.loaded.has(id) };
  }

  /** Enable/disable for one specific site (network admin matrix). */
  async setSiteEnabled(siteId: string, id: string, enabled: boolean) {
    this.assertNotMustUse(id, 'activate or deactivate');
    this.assertInstalled(id);
    if (!enabled && (await this.networkEnabledIds()).includes(id)) {
      throw new BadRequestException(
        `Plugin "${id}" is network-activated and cannot be disabled per site`,
      );
    }
    await this.writeSitePlugin(siteId, id, enabled);
    await this.syncLegacyEnabled();
    if (enabled && !this.loaded.has(id)) await this.load(id);
    if (!enabled && !(await this.enabledIds()).includes(id) && this.loaded.has(id)) {
      await this.shutdown(id, 'deactivate');
    }
    return { id, siteId, siteEnabled: enabled, loaded: this.loaded.has(id) };
  }

  async activationMatrix() {
    const rows = await this.sitePluginRows();
    return rows;
  }

  /**
   * Bulk activate/deactivate/delete with per-item results. Items run
   * sequentially in dependency-safe order (dependents first when turning
   * off or deleting); one failure never rolls back the others.
   */
  async bulk(action: string, ids: unknown) {
    if (action !== 'activate' && action !== 'deactivate' && action !== 'delete') {
      throw new BadRequestException('Bulk action must be activate, deactivate, or delete');
    }
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
      throw new BadRequestException('Bulk ids must be a list of 1 to 100 plugin ids');
    }
    const wanted = [...new Set(ids.map((id) => String(id)))];
    const enabled = new Set(await this.enabledForSite(currentSiteId()));
    const nodes = this.pluginNodes(enabled);
    const ordered = bulkPluginOrder(action as BulkPluginAction, wanted, nodes);
    const results: { id: string; ok: boolean; enabled?: boolean; loaded?: boolean; error?: string }[] = [];
    for (const id of ordered) {
      try {
        if (action === 'delete') {
          await this.remove(id);
          results.push({ id, ok: true, enabled: false, loaded: false });
        } else {
          const result = await this.setPluginEnabled(id, action === 'activate');
          results.push({ id, ok: true, enabled: result.enabled, loaded: result.loaded });
        }
      } catch (error) {
        results.push({
          id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { action, results };
  }

  /** Dependency graph nodes for every known plugin (must-use = enabled). */
  private pluginNodes(enabled: Set<string>) {
    const mustUse = this.mustUseIds();
    const ids = [...mustUse, ...this.installedIds().filter((id) => !mustUse.includes(id))];
    return ids.map((pluginId) => {
      let dependencies: string[] = [];
      try {
        dependencies = this.readManifest(this.pluginDir(pluginId)).dependencies ?? [];
      } catch {
        dependencies = [];
      }
      return {
        id: pluginId,
        dependencies,
        enabled: mustUse.includes(pluginId) || enabled.has(pluginId),
      };
    });
  }

  private assertNoActiveDependents(id: string, enabled: Set<string>, verb: string) {
    const dependents = activeDependents(id, this.pluginNodes(enabled));
    if (dependents.length) {
      throw new BadRequestException(
        `Cannot ${verb} "${id}" while these active plugins depend on it: ${dependents.join(', ')}`,
      );
    }
  }

  private async setPluginEnabled(id: string, nowEnabled: boolean) {
    this.assertNotMustUse(id, 'activate or deactivate');
    this.assertInstalled(id);
    return this.withOperationLock(id, async () => {
      const enabled = await this.enabledForSite(currentSiteId());
      if (enabled.includes(id) === nowEnabled) {
        return { id, enabled: nowEnabled, loaded: this.loaded.has(id) };
      }
      if (!nowEnabled) this.assertNoActiveDependents(id, new Set(enabled), 'deactivate');
      const manifests = this.pluginNodes(new Set(enabled)).map((node) => ({
        ...node,
        enabled: node.id === id ? nowEnabled : node.enabled,
      }));
      const plan = pluginActivationOrder(manifests);
      const problem = plan.errors.find((error) => error.startsWith(`${id} `));
      if (problem) throw new BadRequestException(problem);
      if (nowEnabled) {
        try {
          if (!this.loaded.has(id)) await this.load(id);
        } catch (error) {
          await this.setEnabled(id, false).catch(() => undefined);
          throw error;
        }
        await this.setEnabled(id, true);
      } else {
        await this.setEnabled(id, false);
        // The process stays loaded while another site (or the network)
        // still has the plugin on; registrations are process-global, but
        // hook dispatch is filtered per site (HooksService.siteGate) and
        // bridge/registry data paths stay site-scoped.
        if (!(await this.enabledIds()).includes(id)) await this.shutdown(id, 'deactivate');
      }
      return { id, enabled: nowEnabled, loaded: this.loaded.has(id) };
    });
  }

  async remove(id: string) {
    this.assertNotMustUse(id, 'delete');
    this.assertInstalled(id);
    return this.withOperationLock(id, async () => {
      this.assertNoActiveDependents(id, new Set(await this.enabledIds()), 'delete');
      let manifest: PluginManifest | null = null;
      try {
        manifest = this.readManifest(join(PLUGINS_DIR, id));
      } catch {
        manifest = null;
      }
      if (this.loaded.has(id)) await this.shutdown(id, 'uninstall');
      else this.unload(id);
      if (manifest?.removeData) await this.purgePluginData(id);
      await this.setEnabled(id, false);
      await this.db.query('DELETE FROM site_plugins WHERE "pluginId" = $1', [id]).catch(() => undefined);
      this.invalidateSiteMatrix();
      await this.syncLegacyEnabled().catch(() => undefined);
      rmSync(join(PLUGINS_DIR, id), { recursive: true, force: true });
      rmSync(join(PLUGINS_DIR, '.history', id), { recursive: true, force: true });
      this.errors.delete(id);
      await this.hooks.doAction('plugin.uninstalled', { id });
      return { id };
    });
  }

  // ---- internals ----

  private async load(id: string) {
    if (this.loaded.has(id)) this.unload(id);
    if (!ID_RE.test(id) || isReservedPluginId(id)) throw new Error(`Plugin id "${id}" is reserved or invalid`);
    const dir = this.pluginDir(id);
    const manifest = this.readManifest(dir);
    this.validateManifest(manifest);
    // Identity is bound to the directory: a manifest claiming another id
    // would otherwise inherit that plugin's storage/settings/cron namespace.
    if (manifest.id !== id) {
      throw new Error(`Manifest id "${manifest.id}" does not match plugin directory "${id}"`);
    }
    this.registry.clear(id);
    const disposers: Array<() => void> = [];
    let handle: SandboxHandle;
    try {
      handle = await startPluginSandbox({
        dir,
        manifest,
        logger: this.logger,
        onCall: (method, args) => this.bridge(manifest, method, args),
      });
    } catch (error) {
      this.registry.clear(id);
      throw error;
    }
    const lifecycle: LoadedPlugin['lifecycle'] = {};
    const migrations: LoadedPlugin['migrations'] = [];
    const kindCounts = new Map<string, number>();
    for (const registration of handle.registrations) {
      const count = (kindCounts.get(registration.kind) ?? 0) + 1;
      kindCounts.set(registration.kind, count);
      if (count > 200) {
        this.logger.warn(
          `Plugin "${id}" exceeded the per-kind registration limit; dropping extra "${registration.kind}" registrations`,
        );
        continue;
      }
      if (registration.kind === 'lifecycle' && registration.event && registration.id) {
        if (registration.event === 'install' || registration.event === 'deactivate' || registration.event === 'uninstall') {
          lifecycle[registration.event] = registration.id;
        }
        continue;
      }
      if (registration.kind === 'migration' && registration.version && registration.id) {
        if (!manifest.permissions?.includes('data')) {
          this.logger.warn(`Plugin "${id}" registered a migration without the "data" permission; dropping it`);
          continue;
        }
        migrations.push({ version: registration.version, id: registration.id });
        continue;
      }
      try {
        const remove = this.bindRegistration(manifest, handle, registration);
        if (remove) disposers.push(remove);
      } catch (error) {
        // One invalid/colliding registration must not take the plugin down,
        // but it is dropped, never honoured.
        this.logger.warn(
          `Plugin "${id}" registration "${registration.kind}" dropped: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    const loaded: LoadedPlugin = {
      manifest,
      dir,
      mustUse: this.isMustUse(id),
      handle,
      lifecycle,
      migrations,
      dispose: () => {
        for (const dispose of disposers) dispose();
        handle.dispose();
        this.registry.clear(id);
        this.core.clear(id);
      },
    };
    this.loaded.set(id, loaded);
    try {
      await this.runInstall(loaded);
      await this.runMigrations(loaded);
    } catch (error) {
      loaded.dispose();
      this.loaded.delete(id);
      throw error;
    }
    this.errors.delete(id);
    await this.hooks.doAction('plugin.activated', { id, version: manifest.version });
    this.logger.log(`Plugin "${id}" activated in a sandbox`);
  }

  private async shutdown(id: string, event: 'deactivate' | 'uninstall') {
    const plugin = this.loaded.get(id);
    const hookId = plugin?.lifecycle[event];
    if (plugin && hookId) {
      try {
        await plugin.handle.invoke(hookId, []);
      } catch (error) {
        this.logger.error(`Plugin "${id}" ${event} failed: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (event === 'deactivate') await this.hooks.doAction('plugin.deactivated', { id });
    this.unload(id);
  }

  private async runInstall(plugin: LoadedPlugin) {
    let installed = false;
    try {
      const row = await this.db.one<{ installed: boolean }>(
        'SELECT installed FROM plugin_state WHERE "pluginId" = $1',
        [plugin.manifest.id],
      );
      installed = Boolean(row?.installed);
    } catch (error) {
      if (isUndefinedTable(error)) return;
      throw error;
    }
    if (installed) return;
    if (plugin.lifecycle.install) await plugin.handle.invoke(plugin.lifecycle.install, []);
    await this.db.query(
      `INSERT INTO plugin_state ("pluginId", installed, "installedVersion", "updatedAt")
       VALUES ($1, true, $2, now())
       ON CONFLICT ("pluginId") DO UPDATE SET installed = true, "installedVersion" = EXCLUDED."installedVersion", "updatedAt" = now()`,
      [plugin.manifest.id, plugin.manifest.version],
    );
  }

  private async runMigrations(plugin: LoadedPlugin) {
    if (plugin.migrations.length === 0) return;
    let applied = new Set<string>();
    try {
      const rows = await this.db.query<{ version: string }>(
        'SELECT version FROM plugin_migrations WHERE "pluginId" = $1',
        [plugin.manifest.id],
      );
      applied = new Set(rows.map((row) => row.version));
    } catch (error) {
      if (isUndefinedTable(error)) return;
      throw error;
    }
    const pending = [...plugin.migrations].sort((a, b) => compareVersions(a.version, b.version));
    for (const migration of pending) {
      if (applied.has(migration.version)) continue;
      await plugin.handle.invoke(migration.id, []);
      await this.db.query(
        `INSERT INTO plugin_migrations ("pluginId", version) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [plugin.manifest.id, migration.version],
      );
    }
  }

  private async purgePluginData(id: string) {
    const statements = [
      'DELETE FROM plugin_records WHERE "pluginId" = $1',
      'DELETE FROM plugin_migrations WHERE "pluginId" = $1',
      'DELETE FROM plugin_state WHERE "pluginId" = $1',
      'DELETE FROM plugin_storage WHERE "pluginId" = $1',
    ];
    for (const statement of statements) {
      try {
        await this.db.query(statement, [id]);
      } catch (error) {
        if (!isUndefinedTable(error)) throw error;
      }
    }
  }

  private unload(id: string) {
    const plugin = this.loaded.get(id);
    if (!plugin) {
      this.registry.clear(id);
      this.core.clear(id);
      return;
    }
    plugin.dispose();
    this.loaded.delete(id);
    this.logger.log(`Plugin "${id}" deactivated`);
  }

  /**
   * Bind one plugin registration in the parent. Every kind is mapped to a
   * manifest permission first; undeclared, unknown, sensitive-hook, or
   * colliding registrations are dropped and logged, never honoured. This is
   * the boundary for forged `ready` IPC as much as for honest ctx calls.
   */
  private bindRegistration(manifest: PluginManifest, handle: SandboxHandle, registration: PluginRegistration) {
    const pluginId = manifest.id;
    const permissions = new Set(manifest.permissions ?? []);
    const required = pluginRegistrationPermission(registration.kind);
    if (required === undefined) {
      this.logger.warn(`Plugin "${pluginId}" sent unknown registration kind "${registration.kind}"; dropping it`);
      return null;
    }
    if (required && !permissions.has(required)) {
      this.logger.warn(
        `Plugin "${pluginId}" registered "${registration.kind}" without the "${required}" permission; dropping it`,
      );
      return null;
    }
    if (registration.kind === 'action' && registration.event) {
      if (!this.hookRegistrationAllowed(manifest, registration.event)) return null;
      return this.hooks.addAction(
        registration.event,
        (...args) => handle.invoke(registration.id, args),
        clampPluginPriority(registration.priority ?? 10),
        { pluginId },
      );
    }
    if (registration.kind === 'filter' && registration.event) {
      if (!this.hookRegistrationAllowed(manifest, registration.event)) return null;
      return this.hooks.addFilter(
        registration.event,
        async (value, ...args) => {
          try {
            return await handle.invoke(registration.id, [value, ...args]);
          } catch (error) {
            // A broken plugin filter keeps the pre-filter value instead of
            // breaking the request path (core filters still propagate).
            this.logger.error(
              `Plugin "${pluginId}" filter "${registration.event}" failed: ${error instanceof Error ? error.message : error}`,
            );
            return value;
          }
        },
        clampPluginPriority(registration.priority ?? 10),
        { pluginId },
      );
    }
    if (registration.kind === 'page' && registration.slug && registration.title) {
      const screen = registration.screen === 'list' || registration.screen === 'content' || registration.screen === 'html' || registration.screen === 'app' ? registration.screen : 'form';
      if (screen === 'app' && (!registration.entry || !isPluginFilePath(`/${registration.entry.replace(/^\/+/, '')}`))) {
        this.logger.warn(`Plugin "${pluginId}" app page has an invalid entry path; dropping it`);
        return null;
      }
      this.registry.addPage({
        pluginId,
        slug: registration.slug,
        title: String(registration.title).slice(0, 120),
        menuTitle: String(registration.menuTitle || registration.title).slice(0, 120),
        screen,
        collection: registration.collection,
        postType: registration.postType,
        columns: (registration.columns ?? []).filter((column) => column.key && column.label).slice(0, 8),
        html: screen === 'html' ? kses(String(registration.html || '').slice(0, 20_000)) : undefined,
        entry: screen === 'app' ? registration.entry : undefined,
        fields: normalizeAdminFields(registration.fields),
      });
    }
    if (registration.kind === 'collection' && registration.schema) {
      this.registry.addCollection(pluginId, collectionFromRegistration(registration.schema));
    }
    if (registration.kind === 'metabox' && registration.widgetId && registration.title) {
      this.registry.addMetaBox({
        pluginId,
        id: registration.widgetId,
        title: String(registration.title).slice(0, 120),
        postTypes: (registration.postTypes ?? ['post']).filter((item) => /^[a-z0-9-]{1,40}$/.test(item)).slice(0, 12),
        fields: normalizeAdminFields(registration.fields),
      });
    }
    if (registration.kind === 'dashboard' && registration.widgetId && registration.title) {
      this.registry.addDashboard({
        pluginId,
        id: registration.widgetId,
        title: String(registration.title).slice(0, 120),
        render: () => handle.invoke(registration.id, []) as Promise<string>,
      });
    }
    if (registration.kind === 'notice' && registration.message) {
      const type = registration.noticeType === 'success' || registration.noticeType === 'warning' || registration.noticeType === 'error' ? registration.noticeType : 'info';
      this.registry.addNotice({ pluginId, type, message: String(registration.message).slice(0, 300) });
    }
    if (registration.kind === 'widget' && registration.widgetId && registration.name) {
      this.registry.addWidget({
        pluginId,
        id: registration.widgetId,
        name: String(registration.name).slice(0, 120),
        render: (instance) => handle.invoke(registration.id, [instance]) as Promise<string>,
      });
    }
    if (registration.kind === 'form' && registration.widgetId && registration.title) {
      this.registry.addForm({
        pluginId,
        id: registration.widgetId,
        title: String(registration.title).slice(0, 120),
        fields: normalizeAdminFields(registration.fields),
        submit: (values) => handle.invoke(registration.id, [values]),
      });
    }
    if (registration.kind === 'shortcode' && registration.tag) {
      this.registry.addShortcode({
        pluginId,
        tag: registration.tag,
        render: (attrs, inner) => handle.invoke(registration.id, [attrs, inner]) as Promise<string>,
      });
    }
    if (registration.kind === 'block' && registration.name && registration.title) {
      if (registration.editor && !isPluginFilePath(`/${registration.editor.replace(/^\/+/, '')}`)) {
        this.logger.warn(`Plugin "${pluginId}" block editor has an invalid path; dropping the block`);
        return null;
      }
      this.registry.addBlock({
        pluginId,
        name: registration.name,
        title: String(registration.title).slice(0, 120),
        description: registration.description ? String(registration.description).slice(0, 300) : undefined,
        attributes: (registration.attributes ?? [])
          .filter((attribute) => attribute.key)
          .slice(0, 12)
          .map((attribute) => ({
            key: attribute.key,
            type: attribute.type === 'number' || attribute.type === 'boolean' ? attribute.type : 'string',
            label: attribute.label,
          })),
        variations: normalizeBlockVariations(registration.variations),
        editor: registration.editor,
        render: (props) => handle.invoke(registration.id, [props]) as Promise<string>,
      });
    }
    if (registration.kind === 'graphql-type' && registration.sdl) {
      const parsed = parseGraphqlType(registration.sdl);
      if (!parsed) {
        this.logger.warn(`Plugin "${pluginId}" sent an invalid GraphQL type; dropping it`);
        return null;
      }
      this.registry.addGraphqlType({ pluginId, sdl: parsed.sdl });
    }
    if (registration.kind === 'graphql-field' && registration.name && registration.returns && registration.role) {
      const parsed = parseGraphqlField({
        name: registration.name,
        args: registration.args || '',
        returns: registration.returns,
      });
      if (!parsed) {
        this.logger.warn(`Plugin "${pluginId}" sent an invalid GraphQL field; dropping it`);
        return null;
      }
      const role = registration.role === 'mutation' ? 'mutation' : 'query';
      this.registry.addGraphqlField({
        pluginId,
        role,
        name: parsed.name,
        args: parsed.args,
        returns: parsed.returns,
        resolve: (args) => handle.invoke(registration.id, [args]),
      });
    }
    if (registration.kind === 'rest' && registration.method && registration.path) {
      if (!isPluginPath(registration.path)) {
        this.logger.warn(`Plugin "${pluginId}" sent an invalid REST route path; dropping it`);
        return null;
      }
      this.registry.addRoute({
        pluginId,
        method: registration.method,
        path: registration.path,
        auth: registration.auth === true,
        capability: registration.capability,
        handler: (req) => handle.invoke(registration.id, [req]),
      });
    }
    if (registration.kind === 'capability' && registration.name) {
      const name = registration.name;
      // A capability may never shadow a core capability or another plugin's.
      if (CORE_CAPABILITY_NAMES.has(name)) {
        this.logger.warn(`Plugin "${pluginId}" tried to register core capability "${name}"; dropping it`);
        return null;
      }
      const existing = this.core.capabilitiesFor().find((cap) => cap.name === name);
      if (existing && existing.source !== pluginId) {
        this.logger.warn(
          `Plugin "${pluginId}" tried to shadow capability "${name}" from "${existing.source}"; dropping it`,
        );
        return null;
      }
      if (!existing) {
        this.core.addCapability({ name, label: String(registration.title || name).slice(0, 120), source: pluginId });
      }
    }
    if (registration.kind === 'setting' && registration.optionKey) {
      const key = registration.optionKey.startsWith(`${pluginId}.`)
        ? registration.optionKey
        : `${pluginId}.${registration.optionKey}`;
      const existing = this.core.optionsFor().find((option) => option.key === key);
      if (existing && existing.source !== pluginId) {
        this.logger.warn(`Plugin "${pluginId}" tried to shadow option "${key}"; dropping it`);
        return null;
      }
      this.core.addOption({
        key,
        // Plugin options live in the plugin group and never autoload into
        // core settings payloads.
        group: 'plugin',
        type: optionType(registration.optionType || 'string'),
        autoload: false,
        label: String(registration.title || key).slice(0, 120),
        public: false,
        defaultValue: registration.optionType === 'boolean' ? false : registration.optionType === 'number' ? 0 : '',
        source: pluginId,
      });
    }
    if (registration.kind === 'rewrite' && registration.pattern && registration.query) {
      const patternError = rewritePatternError(registration.pattern);
      if (patternError) {
        this.logger.warn(`Plugin "${pluginId}" rewrite dropped: ${patternError}`);
        return null;
      }
      const query: Record<string, string> = {};
      for (const [key, value] of Object.entries(registration.query).slice(0, 10)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key) || typeof value !== 'string' || value.length > 200) continue;
        if (
          key === 'rewriteTo' &&
          (!value.startsWith('/') || value.startsWith('//') || value.includes('..') || value.includes('%') ||
            /^\/(admin|api|wp-json|_next)(\/|$)/.test(value))
        ) {
          continue;
        }
        query[key] = value;
      }
      this.core.addRewrite({
        id: `${pluginId}:${registration.pattern}`,
        pattern: registration.pattern,
        query,
        source: pluginId,
        // Priority floor: plugin rules always run behind core (core is 5).
        priority: Math.max(10, clampPluginPriority(registration.priority ?? 20)),
      });
    }
    if (registration.kind === 'asset' && registration.handle && registration.file && registration.assetKind) {
      const file = registration.file.replace(/^\/+/, '');
      this.registry.addAsset({
        pluginId,
        handle: registration.handle,
        file,
        kind: registration.assetKind,
        href: `/api/plugins/files/${pluginId}/${file.split('/').map(encodeURIComponent).join('/')}`,
        ...(registration.assetOptions && typeof registration.assetOptions === 'object'
          ? (registration.assetOptions as Record<string, unknown>)
          : {}),
      });
    }
    return null;
  }

  private hookRegistrationAllowed(manifest: PluginManifest, hook: string) {
    if (!hook || hook.length > 120 || !/^[a-zA-Z][a-zA-Z0-9_.:-]*$/.test(hook)) {
      this.logger.warn(`Plugin "${manifest.id}" sent an invalid hook name; dropping it`);
      return false;
    }
    const required = sensitiveHookPermission(hook);
    if (required === undefined) {
      this.logger.warn(`Plugin "${manifest.id}" may not listen to the "${hook}" hook; dropping it`);
      return false;
    }
    if (required && !(manifest.permissions ?? []).includes(required)) {
      this.logger.warn(
        `Plugin "${manifest.id}" listened to sensitive hook "${hook}" without the "${required}" permission; dropping it`,
      );
      return false;
    }
    return true;
  }

  /**
   * Parent-side RPC choke point. The method->permission table is enforced
   * BEFORE dispatch (including handlePluginCall, transient.*, and hooks.*),
   * so raw IPC from the plugin process cannot bypass the manifest.
   * `trustedAdmin` is only for server-side admin endpoints (records/content
   * screens) and is never reachable from plugin IPC.
   */
  private async bridge(
    manifest: PluginManifest,
    method: string,
    args: unknown[],
    options: { trustedAdmin?: boolean } = {},
  ) {
    if (!options.trustedAdmin) assertPluginCallAllowed(manifest, method, args);
    // Admin screens (activate_plugins-guarded) see the plugin's full content,
    // including drafts; plugin IPC never gets this widened manifest.
    const effectiveManifest: PluginManifest = options.trustedAdmin
      ? {
          ...manifest,
          permissions: [
            ...new Set([
              ...(manifest.permissions ?? []),
              'content:read_private' as const,
              'content:write_others' as const,
              'comments:read_private' as const,
            ]),
          ],
        }
      : manifest;
    const permissions = new Set(effectiveManifest.permissions ?? []);
    const extended = await handlePluginCall(
      { db: this.db, hooks: this.hooks, registry: this.registry, core: this.core, cron: this.cron, manifest: effectiveManifest },
      method,
      args,
    );
    if (extended !== NOT_HANDLED) return extended;
    if (method === 'hooks.doAction') {
      const extra = Array.isArray(args[1]) ? args[1].slice(0, 10) : [];
      await this.hooks.doAction(String(args[0] ?? ''), ...extra);
      return null;
    }
    if (method === 'hooks.applyFilters') {
      const extra = Array.isArray(args[2]) ? args[2].slice(0, 10) : [];
      return this.hooks.applyFilters(String(args[0] ?? ''), args[1], ...extra);
    }
    if (method === 'content.list') {
      const query = (args[0] ?? {}) as { search?: string };
      const search = typeof query.search === 'string' ? query.search.slice(0, 80) : '';
      const readPrivate = permissions.has('content:read_private');
      return this.db.query(
        `SELECT id, type, status, visibility, title, slug, excerpt
         FROM contents
         WHERE "siteId" = $2
           AND ($1 = '' OR title ILIKE '%' || $1 || '%')
           AND ($3 OR (status = 'PUBLISHED' AND visibility = 'PUBLIC') OR "authorId" = $4)
         ORDER BY "updatedAt" DESC
         LIMIT 20`,
        [search, currentSiteId(), readPrivate, pluginAuthorId(manifest.id)],
      );
    }
    if (method === 'content.get') {
      const readPrivate = permissions.has('content:read_private');
      return this.db.one(
        `SELECT id, type, status, visibility, title, slug, excerpt FROM contents
         WHERE id = $1 AND "siteId" = $2
           AND ($3 OR (status = 'PUBLISHED' AND visibility = 'PUBLIC') OR "authorId" = $4)`,
        [String(args[0] ?? '').slice(0, 80), currentSiteId(), readPrivate, pluginAuthorId(manifest.id)],
      );
    }
    if (method === 'content.create') {
      this.assertRate(manifest.id, 'content.create', 60, 60_000);
      const input = (args[0] ?? {}) as { title?: string; type?: string; excerpt?: string; postType?: string };
      const title = String(input.title || '').trim().slice(0, 200);
      if (!title) throw new Error('title is required');
      const postType = typeof input.postType === 'string' && /^[a-z0-9-]{1,40}$/.test(input.postType) ? input.postType : input.type === 'PAGE' ? 'page' : 'post';
      if (postType !== 'post' && postType !== 'page') {
        const known = await this.db.one('SELECT slug FROM post_types WHERE slug = $1', [postType]);
        if (!known) throw new Error('Unknown post type');
      }
      // Never attribute plugin content to a real admin: each plugin gets a
      // dedicated, non-login author account.
      const authorId = await this.ensurePluginAuthor(manifest);
      const id = randomUUID();
      const slug = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'post'}-${id.slice(0, 8)}`;
      await this.db.query(
        `INSERT INTO contents (id, type, "postType", status, title, slug, excerpt, blocks, "authorId", "siteId", "updatedAt")
         VALUES ($1, $2::"ContentType", $3, 'DRAFT', $4, $5, $6, '[]'::jsonb, $7, $8, now())`,
        [id, input.type === 'PAGE' || postType === 'page' ? 'PAGE' : 'POST', postType, title, slug, input.excerpt ? String(input.excerpt).slice(0, 500) : null, authorId, currentSiteId()],
      );
      await this.db.query(
        `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
        [randomUUID(), id, PLUGIN_OWNER_META_KEY, JSON.stringify(manifest.id)],
      );
      return { id, slug, status: 'DRAFT', postType, authorId };
    }
    if (method === 'content.update') {
      const contentId = String(args[0] ?? '').slice(0, 80);
      if (!permissions.has('content:write_others')) {
        if (!(await pluginOwnsContent(this.db, manifest.id, contentId))) {
          throw new Error(
            'Plugin may only update content it created; declare "content:write_others" to update other content',
          );
        }
      }
      const input = (args[1] ?? {}) as { title?: string; excerpt?: string; status?: string };
      const status = input.status === 'PUBLISHED' || input.status === 'DRAFT' ? input.status : null;
      const row = await this.db.one<{ id: string }>(
        `UPDATE contents
         SET title = COALESCE($2, title),
             excerpt = COALESCE($3, excerpt),
             status = COALESCE($4::"ContentStatus", status),
             "updatedAt" = now()
         WHERE id = $1 AND "siteId" = $5
         RETURNING id`,
        [contentId, input.title ? String(input.title).slice(0, 200) : null, input.excerpt ? String(input.excerpt).slice(0, 500) : null, status, currentSiteId()],
      );
      if (!row) throw new Error('Content not found on this site');
      return { id: contentId, updated: true };
    }
    if (method === 'storage.get') {
      const key = this.storageKey(args[0]);
      const row = await this.db.one<{ value: unknown }>(
        'SELECT value FROM plugin_storage WHERE "pluginId" = $1 AND key = $2',
        [manifest.id, key],
      );
      return row?.value ?? null;
    }
    if (method === 'storage.set') {
      this.assertRate(manifest.id, 'storage.set', 300, 60_000);
      const key = this.storageKey(args[0]);
      const encoded = JSON.stringify(args[1] ?? null);
      if (encoded.length > MAX_STORAGE_VALUE_BYTES) throw new Error('Storage value is too large');
      const existing = await this.db.one<{ key: string }>(
        'SELECT key FROM plugin_storage WHERE "pluginId" = $1 AND key = $2',
        [manifest.id, key],
      );
      if (!existing) {
        const count = await this.db.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM plugin_storage WHERE "pluginId" = $1',
          [manifest.id],
        );
        if (count && count.count >= 1000) throw new Error('Plugin storage key limit reached (1000)');
      }
      await this.db.query(
        `INSERT INTO plugin_storage ("pluginId", key, value, "updatedAt")
         VALUES ($1, $2, $3::jsonb, now())
         ON CONFLICT ("pluginId", key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
        [manifest.id, key, encoded],
      );
      return true;
    }
    if (method === 'storage.delete') {
      await this.db.query('DELETE FROM plugin_storage WHERE "pluginId" = $1 AND key = $2', [
        manifest.id,
        this.storageKey(args[0]),
      ]);
      return true;
    }
    // Transients are namespaced per plugin (plugin:<id>:<key>) and written
    // directly: TransientsService keys cannot contain the namespace, and a
    // plugin must never read/overwrite core or other plugins' transients.
    if (method === 'transient.get') {
      const row = await this.db.one<{ value: unknown; expiresAt: Date | null }>(
        'SELECT value, "expiresAt" FROM transients WHERE "siteId" = $1 AND key = $2',
        [currentSiteId(), this.transientKey(manifest.id, args[0])],
      );
      if (!row) return null;
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) {
        await this.db.query('DELETE FROM transients WHERE "siteId" = $1 AND key = $2', [
          currentSiteId(),
          this.transientKey(manifest.id, args[0]),
        ]);
        return null;
      }
      return row.value;
    }
    if (method === 'transient.set') {
      this.assertRate(manifest.id, 'transient.set', 300, 60_000);
      const encoded = JSON.stringify(args[1] ?? null);
      if (encoded.length > MAX_TRANSIENT_VALUE_BYTES) throw new Error('Transient value is too large');
      const ttlRaw = args[2] === undefined ? null : Math.floor(Number(args[2]));
      if (ttlRaw !== null && (!Number.isFinite(ttlRaw) || ttlRaw < 1 || ttlRaw > 30 * 24 * 60 * 60)) {
        throw new Error('Transient TTL is out of range');
      }
      const expires = ttlRaw === null ? null : new Date(Date.now() + ttlRaw * 1000);
      await this.db.query(
        `INSERT INTO transients ("siteId", key, value, "expiresAt")
         VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value, "expiresAt" = EXCLUDED."expiresAt"`,
        [currentSiteId(), this.transientKey(manifest.id, args[0]), encoded, expires],
      );
      return true;
    }
    if (method === 'transient.delete') {
      await this.db.query('DELETE FROM transients WHERE "siteId" = $1 AND key = $2', [
        currentSiteId(),
        this.transientKey(manifest.id, args[0]),
      ]);
      return true;
    }
    if (method === 'settings.get') return this.getSettings(manifest.id);
    if (method === 'settings.set') {
      const values = (args[0] ?? {}) as Record<string, unknown>;
      const current = (await this.getSettings(manifest.id)) as Record<string, unknown>;
      const next = { ...current };
      const declared = new Map(
        this.registry
          .adminPages()
          .filter((page) => page.pluginId === manifest.id)
          .flatMap((page) => page.fields.map((field) => [field.key, field] as const)),
      );
      for (const [key, value] of Object.entries(values).slice(0, 100)) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) continue;
        const field = declared.get(key);
        if (field) {
          // Declared settings fields are type-validated even when the
          // plugin writes them itself.
          next[key] = validateAdminFieldValue(field, value);
          continue;
        }
        if (typeof value !== 'string' || value.length > 5000) continue;
        next[key] = value;
      }
      if (JSON.stringify(next).length > MAX_STORAGE_VALUE_BYTES) throw new Error('Plugin settings are too large');
      await this.db.query(
        `INSERT INTO settings (key, value, "updatedAt") VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
        [`plugin:${manifest.id}`, JSON.stringify(next)],
      );
      return next;
    }
    if (method === 'http.fetch') {
      this.assertRate(manifest.id, 'http.fetch', 120, 60_000);
      const url = new URL(String(args[0] ?? ''));
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only HTTP(S) URLs are allowed');
      if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
      if (!hostAllowed(url.hostname, manifest.allowedHosts ?? [])) {
        throw new Error(`Host "${url.hostname}" is not in this plugin's allow list`);
      }
      const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
      const declaredPorts = manifest.allowedPorts ?? [];
      const portAllowed = declaredPorts.length
        ? declaredPorts.includes(port)
        : (url.protocol === 'https:' && port === 443) || (url.protocol === 'http:' && port === 80);
      if (!portAllowed) {
        throw new Error(
          `Port ${port} is not allowed for plugin HTTP; declare it in allowedPorts at install review`,
        );
      }
      const init = (args[1] ?? {}) as { method?: string; body?: string };
      const response = await requestPublic(url.toString(), {
        method: init.method === 'POST' ? 'POST' : 'GET',
        body: init.method === 'POST' ? String(init.body ?? '').slice(0, 100_000) : undefined,
        timeoutMs: 10_000,
        maxBytes: 1_000_000,
      });
      return { status: response.status, body: response.body.toString('utf8') };
    }
    if (method === 'email.send') {
      this.assertRate(manifest.id, 'email.send', 20, 60 * 60 * 1000);
      const message = (args[0] ?? {}) as { to?: string; subject?: string; body?: string; text?: string };
      const filtered = await this.hooks.applyFilters('wp_mail', {
        to: String(message.to ?? ''),
        subject: String(message.subject ?? ''),
        text: String(message.text ?? message.body ?? ''),
      });
      const mail = filtered && typeof filtered === 'object' ? (filtered as { to?: unknown; subject?: unknown; text?: unknown }) : {};
      const to = String(mail.to ?? '').trim();
      if (to.length > 200 || !/^[^\s@]+@[^\s@]+$/.test(to)) throw new Error('A valid recipient is required');
      const subject = String(mail.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
      await this.db.query(
        `INSERT INTO outbound_mail (id, "pluginId", "toAddress", subject, body) VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), manifest.id, to, subject, String(mail.text ?? '').slice(0, 20_000)],
      );
      return { queued: true };
    }
    throw new Error(`Unknown plugin call "${method}"`);
  }

  private storageKey(raw: unknown) {
    const key = String(raw ?? '');
    if (!/^[a-zA-Z0-9_:-]{1,80}$/.test(key)) throw new Error('Invalid storage key');
    return key;
  }

  private transientKey(pluginId: string, raw: unknown) {
    const key = String(raw ?? '');
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) throw new Error('Invalid transient key');
    return `plugin:${pluginId}:${key}`;
  }

  private assertRate(pluginId: string, bucket: string, limit: number, windowMs: number) {
    const key = `${pluginId}:${bucket}`;
    const now = Date.now();
    const stamps = (this.rateWindows.get(key) ?? []).filter((stamp) => stamp > now - windowMs);
    if (stamps.length >= limit) throw new Error(`Plugin "${pluginId}" exceeded the ${bucket} rate limit`);
    stamps.push(now);
    this.rateWindows.set(key, stamps);
  }

  /**
   * Dedicated non-login author for plugin-created content. The account is
   * created on first use with an unusable password hash and SUBSCRIBER role;
   * if the identity was squatted or promoted, content creation refuses
   * rather than attributing posts to a real (possibly admin) user.
   */
  private async ensurePluginAuthor(manifest: PluginManifest) {
    const id = pluginAuthorId(manifest.id);
    const email = `plugin-${manifest.id}@plugins.openpress.local`;
    const existing = await this.db.one<{ id: string; email: string; role: string }>(
      'SELECT id, email, role FROM users WHERE id = $1 OR email = $2',
      [id, email],
    );
    if (existing) {
      if (existing.id !== id || existing.email !== email || existing.role !== 'SUBSCRIBER') {
        throw new Error('Plugin author identity is unavailable');
      }
      return id;
    }
    await this.db.query(
      `INSERT INTO users (id, email, name, "passwordHash", role, "updatedAt")
       VALUES ($1, $2, $3, $4, 'SUBSCRIBER', now())
       ON CONFLICT DO NOTHING`,
      [id, email, `Plugin: ${manifest.name}`.slice(0, 120), `!plugin-${randomBytes(32).toString('hex')}`],
    );
    const created = await this.db.one<{ id: string; role: string }>(
      'SELECT id, role FROM users WHERE id = $1 AND email = $2',
      [id, email],
    );
    if (!created || created.role !== 'SUBSCRIBER') throw new Error('Plugin author identity is unavailable');
    return id;
  }

  private installedIds(): string[] {
    if (!existsSync(PLUGINS_DIR)) return [];
    return readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          !d.isSymbolicLink() &&
          ID_RE.test(d.name) &&
          !isReservedPluginId(d.name) &&
          existsSync(join(PLUGINS_DIR, d.name, 'plugin.json')),
      )
      .map((d) => d.name);
  }

  private assertInstalled(id: string) {
    if (!ID_RE.test(id) || (!this.installedIds().includes(id) && !this.isMustUse(id))) {
      throw new NotFoundException(`Plugin "${id}" is not installed`);
    }
  }

  /** Ops-managed must-use directory (never admin-uploadable), if configured. */
  private mustUseRoot(): string | null {
    const dir = process.env.OPENPRESS_MUST_USE_DIR?.trim();
    return dir ? resolve(dir) : null;
  }

  /** Must-use plugin ids: package directories under OPENPRESS_MUST_USE_DIR. */
  mustUseIds(): string[] {
    const root = this.mustUseRoot();
    if (!root || !existsSync(root)) return [];
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter(
          (d) =>
            d.isDirectory() &&
            !d.isSymbolicLink() &&
            ID_RE.test(d.name) &&
            !isReservedPluginId(d.name) &&
            existsSync(join(root, d.name, 'plugin.json')),
        )
        .map((d) => d.name)
        .sort()
        .slice(0, 100);
    } catch (error) {
      this.logger.error(`Cannot read OPENPRESS_MUST_USE_DIR: ${error instanceof Error ? error.message : error}`);
      return [];
    }
  }

  isMustUse(id: string): boolean {
    return ID_RE.test(id) && this.mustUseIds().includes(id);
  }

  private assertNotMustUse(id: string, verb: string) {
    if (this.isMustUse(id)) {
      const action =
        verb === 'install'
          ? 'installed or replaced via upload'
          : verb === 'delete'
            ? 'deleted via the API'
            : verb === 'roll back'
              ? 'rolled back via the API'
              : 'activated or deactivated via the API';
      throw new ForbiddenException(
        `Plugin "${id}" is a must-use plugin managed via OPENPRESS_MUST_USE_DIR; it cannot be ${action}`,
      );
    }
  }

  /** Directory asset files are served from (must-use aware). */
  assetRoot(id: string): string {
    return this.pluginDir(id);
  }

  /** On-disk directory for a plugin: must-use dir wins over the plugins dir. */
  private pluginDir(id: string): string {
    const root = this.mustUseRoot();
    if (root && this.isMustUse(id)) return join(root, id);
    return join(PLUGINS_DIR, id);
  }

  private readManifest(dir: string): PluginManifest {
    const file = join(dir, 'plugin.json');
    if (lstatSync(file).isSymbolicLink()) throw new Error('plugin.json must not be a symlink');
    if (statSync(file).size > MAX_PLUGIN_MANIFEST_BYTES) throw new Error('plugin.json is too large');
    return JSON.parse(readFileSync(file, 'utf8'));
  }

  private validateManifest(manifest: PluginManifest) {
    try {
      validatePluginManifest(manifest);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid plugin.json');
    }
  }

  async widgetAreas() {
    const row = await this.db.one<{ value: unknown }>(
      'SELECT value FROM settings WHERE key = $1',
      ['widgets'],
    );
    const value = (row?.value ?? {}) as { sidebar?: unknown; footer?: unknown };
    const list = (items: unknown) =>
      Array.isArray(items)
        ? items.filter((item) => item && typeof item === 'object')
        : [];
    return {
      sidebar: list(value.sidebar) as { type?: string; title?: string; text?: string }[],
      footer: list(value.footer) as { type?: string; title?: string; text?: string }[],
    };
  }

  isolatedDocument(id: string, relative: string) {
    this.assertInstalled(id);
    const file = resolvePluginFile(this.pluginDir(id), relative);
    if (!existsSync(file) || lstatSync(file).isSymbolicLink()) {
      throw new NotFoundException('Plugin bundle not found');
    }
    const html = readFileSync(file, 'utf8');
    if (html.length > 100_000) throw new BadRequestException('Plugin bundle is too large');
    return composeIsolatedDocument(html, process.env.WEB_ORIGIN);
  }

  async records(id: string, name: string) {
    this.assertInstalled(id);
    const manifest = this.readManifest(this.pluginDir(id));
    return this.bridge(manifest, 'data.find', [name, { limit: 50 }], { trustedAdmin: true });
  }

  async pluginContent(id: string, postType?: string) {
    this.assertInstalled(id);
    const manifest = this.readManifest(this.pluginDir(id));
    return this.bridge(manifest, 'content.query', [{ postType: postType || '', limit: 50 }], { trustedAdmin: true });
  }

  async createPluginContent(id: string, body: { title?: string; postType?: string }) {
    this.assertInstalled(id);
    const manifest = this.readManifest(this.pluginDir(id));
    return this.bridge(manifest, 'content.create', [{ title: body.title, postType: body.postType, type: body.postType === 'page' ? 'PAGE' : 'POST' }], { trustedAdmin: true });
  }

  async getSettings(id: string) {
    this.assertInstalled(id);
    const row = await this.db.one<{ value: unknown }>(
      'SELECT value FROM settings WHERE key = $1',
      [`plugin:${id}`],
    );
    return row?.value && typeof row.value === 'object' ? row.value : {};
  }

  async updateSettings(id: string, values: Record<string, unknown>, slug: string) {
    this.assertInstalled(id);
    const page = this.registry.page(id, slug);
    if (!page) throw new NotFoundException('Plugin page not found');
    const current = (await this.getSettings(id)) as Record<string, unknown>;
    const next = { ...current };
    for (const field of page.fields) {
      if (!(field.key in values)) continue;
      let coerced;
      try {
        coerced = validateAdminFieldValue(field, values[field.key]);
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : `Invalid value for ${field.key}`);
      }
      next[field.key] = coerced;
    }
    await this.db.query(
      `INSERT INTO settings (key, value, "updatedAt")
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
      [`plugin:${id}`, JSON.stringify(next)],
    );
    return next;
  }

  private packageFiles(dir: string, prefix = '', depth = 0): { path: string; data: Buffer }[] {
    if (depth > 12) throw new BadRequestException('Plugin package is nested too deeply');
    const files: { path: string; data: Buffer }[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new BadRequestException(`Plugin package contains a symlink: ${relative}`);
      if (entry.isDirectory()) files.push(...this.packageFiles(full, relative, depth + 1));
      else if (entry.isFile()) files.push({ path: relative, data: readFileSync(full) });
      if (files.length > 2000) throw new BadRequestException('Plugin package has too many files');
    }
    return files;
  }

  private async signatureStatus(dir: string, hash: string): Promise<StagedPlugin['signatureStatus']> {
    const file = join(dir, SIGNATURE_FILE);
    if (!existsSync(file)) return 'unsigned';
    let signature: PackageSignature;
    try {
      signature = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return 'invalid';
    }
    let keys: { publicKey: string }[] = [];
    try {
      keys = await this.db.query<{ publicKey: string }>('SELECT "publicKey" FROM trusted_keys');
    } catch (error) {
      if (!isUndefinedTable(error)) throw error;
    }
    return keys.some((key) => verifyPackageHash(key.publicKey, hash, signature)) ? 'trusted' : 'invalid';
  }

  private async rememberRelease(manifest: PluginManifest, hash: string, signatureStatus: string) {
    await this.db.query(
      `INSERT INTO plugin_releases (id, "pluginId", version, "sha256", "signatureStatus", permissions)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [randomUUID(), manifest.id, manifest.version, hash, signatureStatus, JSON.stringify(manifest.permissions ?? [])],
    );
  }

  private async catalog(): Promise<{ id: string; version: string }[]> {
    const row = await this.db.one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['packageCatalog']);
    if (!Array.isArray(row?.value)) return [];
    return row.value.filter((item) => item && typeof item === 'object' && 'id' in item && 'version' in item) as {
      id: string;
      version: string;
    }[];
  }

  private findManifestInZip(zip: AdmZip, filename: string) {
    const entries = zip.getEntries().filter((entry) => !entry.isDirectory);
    const candidates = entries.filter((entry) => {
      const normalized = normalizeZipEntryName(entry.entryName);
      return normalized === filename || new RegExp(`^[^/]+/${filename}$`).test(normalized);
    });
    if (candidates.length === 0) {
      throw new BadRequestException(`Zip does not contain ${filename}`);
    }
    if (candidates.length > 1) {
      throw new BadRequestException(`Zip contains more than one ${filename}`);
    }
    const entry = candidates[0];
    const normalized = normalizeZipEntryName(entry.entryName);
    const rootPrefix = normalized === filename ? '' : normalized.slice(0, -filename.length);
    // Entries outside the single top-level folder are refused, not ignored:
    // what was reviewed must be the whole package.
    if (rootPrefix) {
      const outside = entries.some(
        (item) => !normalizeZipEntryName(item.entryName).startsWith(rootPrefix),
      );
      if (outside) throw new BadRequestException('Zip mixes a top-level folder with loose files');
    }
    if ((entry.header?.size ?? 0) > MAX_PLUGIN_MANIFEST_BYTES) {
      throw new BadRequestException(`${filename} is too large`);
    }
    let manifest: PluginManifest;
    try {
      manifest = JSON.parse(entry.getData().toString('utf8'));
    } catch {
      throw new BadRequestException(`${filename} is not valid JSON`);
    }
    return { manifest, rootPrefix };
  }

  /**
   * Extract a pre-validated zip. Entries are written manually with 'wx'
   * (never overwrite), separator-safe target checks, and actual-size
   * verification against the central directory.
   */
  private extract(zip: AdmZip, rootPrefix: string, dest: string) {
    mkdirSync(dest, { recursive: true });
    const root = resolve(dest);
    let total = 0;
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const normalized = normalizeZipEntryName(entry.entryName);
      if (rootPrefix && !normalized.startsWith(rootPrefix)) {
        throw new BadRequestException('Zip entry is outside the plugin folder');
      }
      const relative = normalized.slice(rootPrefix.length);
      if (!relative) continue;
      const target = resolve(root, relative);
      if (target !== root && !target.startsWith(root + sep)) {
        throw new BadRequestException(`Zip entry "${entry.entryName}" escapes the install directory`);
      }
      const data = entry.getData();
      if (typeof entry.header?.size === 'number' && data.length !== entry.header.size) {
        throw new BadRequestException(`Zip entry "${entry.entryName}" size does not match its header`);
      }
      total += data.length;
      if (total > 100 * 1024 * 1024) throw new BadRequestException('Zip extracts to too much data');
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, data, { flag: 'wx' });
    }
  }

  /**
   * Plugins enabled anywhere (any site row or the network row), unioned
   * with the legacy global list for unmigrated installs. This is the
   * process load set: a plugin process loads once and serves every site
   * that has it on.
   */
  private async enabledIds(): Promise<string[]> {
    const legacy = await this.legacyEnabledIds();
    const rows = await this.sitePluginRows();
    return [...new Set([...legacy, ...rows.filter((row) => row.enabled).map((row) => row.pluginId)])];
  }

  private async legacyEnabledIds(): Promise<string[]> {
    const row = await this.db.one<{ value: unknown }>(
      'SELECT value FROM settings WHERE key = $1',
      [ENABLED_KEY],
    );
    return Array.isArray(row?.value) ? (row.value as string[]) : [];
  }

  async enabledForSite(siteId: string): Promise<string[]> {
    const rows = await this.sitePluginRows();
    const network = rows.filter((row) => row.siteId === '*' && row.enabled).map((row) => row.pluginId);
    const own = rows
      .filter((row) => row.siteId === siteId && row.enabled)
      .map((row) => row.pluginId);
    // Pre-migration installs have no matrix rows yet: the legacy global
    // list applied to the primary site.
    const legacy = rows.length === 0 && siteId === 'site_main' ? await this.legacyEnabledIds() : [];
    return [...new Set([...network, ...own, ...legacy])];
  }

  async networkEnabledIds(): Promise<string[]> {
    const rows = await this.sitePluginRows();
    return rows.filter((row) => row.siteId === '*' && row.enabled).map((row) => row.pluginId);
  }

  private async sitePluginRows(): Promise<{ siteId: string; pluginId: string; enabled: boolean }[]> {
    try {
      return await this.db.query<{ siteId: string; pluginId: string; enabled: boolean }>(
        'SELECT "siteId", "pluginId", enabled FROM site_plugins',
      );
    } catch (error) {
      if (isUndefinedTable(error)) return [];
      throw error;
    }
  }

  private async writeSitePlugin(siteId: string, id: string, enabled: boolean) {
    this.invalidateSiteMatrix();
    await this.db.query(
      `INSERT INTO site_plugins ("siteId", "pluginId", enabled, "updatedAt")
       VALUES ($1, $2, $3, now())
       ON CONFLICT ("siteId", "pluginId") DO UPDATE
       SET enabled = EXCLUDED.enabled, "updatedAt" = now()`,
      [siteId, id, enabled],
    );
    this.invalidateSiteMatrix();
  }

  /** Keep the legacy enabledPlugins setting as the union load set. */
  private async syncLegacyEnabled() {
    const rows = await this.sitePluginRows();
    const union = [...new Set(rows.filter((row) => row.enabled).map((row) => row.pluginId))];
    await this.db.query(
      `INSERT INTO settings (key, value, "updatedAt")
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, "updatedAt" = now()`,
      [ENABLED_KEY, JSON.stringify(union)],
    );
  }

  private async setEnabled(id: string, enabled: boolean) {
    await this.writeSitePlugin(currentSiteId(), id, enabled);
    await this.syncLegacyEnabled();
  }

}
