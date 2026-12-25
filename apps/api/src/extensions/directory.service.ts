import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { requestPublic } from '../security/outbound-url';
import { AuditService } from '../platform/audit.service';
import { PluginsService } from './plugins.service';
import { InstalledThemesService } from './themes.service';
import {
  filterRegistry,
  parseRegistryFeed,
  registryUpdateAvailable,
  sha256Hex,
  RegistryFeed,
  RegistryPackage,
} from './registry-feed';

const REGISTRY_URL_KEY = 'registryUrl';
const REGISTRY_CACHE_KEY = 'registryCache';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_FEED_BYTES = 4 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;

interface RegistryCache {
  url: string;
  fetchedAt: string;
  feed: RegistryFeed;
  error?: string;
}

/**
 * Package directory: browse a configured registry feed and install from
 * it through the existing stage→review→commit flow. No registry is
 * configured by default (there is no official OpenPress registry yet);
 * an operator points `registryUrl` at any https JSON feed in the format
 * documented in registry-feed.ts.
 */
@Injectable()
export class DirectoryService {
  private readonly logger = new Logger('Directory');

  constructor(
    private db: DbService,
    private plugins: PluginsService,
    private themes: InstalledThemesService,
    private audit: AuditService,
  ) {}

  async settings() {
    const url = await this.setting<string>(REGISTRY_URL_KEY);
    const cache = await this.setting<RegistryCache>(REGISTRY_CACHE_KEY);
    return {
      registryUrl: typeof url === 'string' ? url : '',
      configured: Boolean(url),
      feedName: cache?.feed?.name ?? null,
      packageCount: cache?.feed?.packages?.length ?? 0,
      fetchedAt: cache?.fetchedAt ?? null,
      error: cache?.error ?? null,
      note: url
        ? null
        : 'No package registry is configured yet. Point this at an https OpenPress registry feed (JSON) to browse and install plugins and themes from the admin.',
    };
  }

  async saveSettings(input: { registryUrl?: string }, actorId: string) {
    if (input.registryUrl !== undefined) {
      const url = input.registryUrl.trim().slice(0, 2048);
      if (url) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new BadRequestException('Registry URL is not a valid URL');
        }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
          throw new BadRequestException('Registry URL must be an https URL without credentials');
        }
      }
      await this.writeSetting(REGISTRY_URL_KEY, url);
      await this.audit.record('directory.registry_updated', { configured: Boolean(url) }, actorId);
    }
    return this.settings();
  }

  async browse(query: { kind?: string; q?: string; tag?: string; force?: boolean }) {
    const feed = await this.feed(query.force === true);
    const [plugins, themes] = await Promise.all([
      this.plugins.list().catch(() => []),
      Promise.resolve(this.themes.list()),
    ]);
    const installed = new Map<string, string>();
    for (const plugin of plugins) installed.set(`plugin:${plugin.id}`, plugin.version);
    for (const theme of themes) installed.set(`theme:${theme.id}`, theme.version);
    const packages = filterRegistry(feed, query).map((pkg) => {
      const installedVersion = installed.get(`${pkg.kind}:${pkg.id}`) ?? null;
      return {
        ...pkg,
        installedVersion,
        installed: installedVersion !== null,
        updateAvailable: registryUpdateAvailable(installedVersion, pkg),
      };
    });
    const tags = [...new Set(feed.packages.flatMap((pkg) => pkg.tags))].sort();
    return { packages, tags, ...(await this.settings()) };
  }

  /**
   * Download a registry package and stage it for review. Nothing is
   * installed here: the response is the same stage token + review card
   * the zip-upload flow returns, and commit is a separate human action.
   * A feed sha256, when present, must match the downloaded bytes; when
   * absent the review carries an explicit warning.
   */
  async stageFromRegistry(
    input: { kind?: string; id?: string },
    actor: { userId: string; siteId: string },
  ) {
    const kind = input.kind === 'theme' ? 'theme' : input.kind === 'plugin' ? 'plugin' : null;
    const id = String(input.id ?? '').trim().toLowerCase();
    if (!kind || !id) throw new BadRequestException('kind and id are required');
    const feed = await this.feed(false);
    const pkg = feed.packages.find((entry) => entry.kind === kind && entry.id === id);
    if (!pkg) throw new NotFoundException('Package not found in the configured registry');
    const bytes = await this.download(pkg);
    if (pkg.sha256 && sha256Hex(bytes) !== pkg.sha256) {
      throw new BadRequestException(
        'Downloaded package hash does not match the registry feed; refusing to stage it',
      );
    }
    const file = {
      buffer: bytes,
      originalname: `${pkg.id}-${pkg.version}.zip`,
      mimetype: 'application/zip',
      size: bytes.length,
    } as Express.Multer.File;
    const staged =
      kind === 'plugin'
        ? await this.plugins.stage(file, actor)
        : await this.themes.stage(file, actor);
    const warnings: string[] = [];
    if (!pkg.sha256) {
      warnings.push('The registry feed lists no sha256 for this package; the download was not hash-verified.');
    }
    if (staged.signatureStatus === 'unsigned') {
      warnings.push('Package is unsigned; no trusted key vouches for it.');
    }
    await this.audit.record(
      'directory.package_staged',
      { kind, id, version: pkg.version, hashVerified: Boolean(pkg.sha256) },
      actor.userId,
    );
    return { kind, package: pkg, staged, warnings };
  }

  /** Registry packages as update-catalog entries (P3 updates integration). */
  async catalogEntries(): Promise<{ id: string; kind: string; version: string; downloadUrl: string }[]> {
    const cache = await this.setting<RegistryCache>(REGISTRY_CACHE_KEY);
    return (cache?.feed?.packages ?? []).map((pkg) => ({
      id: pkg.id,
      kind: pkg.kind,
      version: pkg.version,
      downloadUrl: pkg.downloadUrl,
    }));
  }

  private async feed(force: boolean): Promise<RegistryFeed> {
    const url = await this.setting<string>(REGISTRY_URL_KEY);
    if (!url) {
      throw new BadRequestException(
        'No package registry is configured. Set a registry URL first (Directory settings).',
      );
    }
    const cache = await this.setting<RegistryCache>(REGISTRY_CACHE_KEY);
    const fresh =
      cache && cache.url === url && Date.now() - Date.parse(cache.fetchedAt) < CACHE_TTL_MS;
    if (fresh && !force) return cache.feed;
    try {
      const response = await this.fetchHttps(url, MAX_FEED_BYTES);
      if (response.status !== 200) throw new Error(`Registry answered HTTP ${response.status}`);
      const feed = parseRegistryFeed(JSON.parse(response.body.toString('utf8')));
      await this.writeSetting(REGISTRY_CACHE_KEY, {
        url,
        fetchedAt: new Date().toISOString(),
        feed,
      } satisfies RegistryCache);
      return feed;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Registry fetch failed';
      this.logger.warn(`Registry fetch failed: ${message}`);
      if (cache?.feed && cache.url === url) {
        await this.writeSetting(REGISTRY_CACHE_KEY, { ...cache, error: message });
        return cache.feed;
      }
      throw new BadRequestException(`Could not load the package registry: ${message}`);
    }
  }

  private async download(pkg: RegistryPackage): Promise<Buffer> {
    const response = await this.fetchHttps(pkg.downloadUrl, MAX_PACKAGE_BYTES);
    if (response.status !== 200) {
      throw new BadRequestException(`Package download answered HTTP ${response.status}`);
    }
    if (!response.body.length) throw new BadRequestException('Package download was empty');
    return response.body;
  }

  /**
   * SSRF-safe https GET with manual redirect following (max 3 hops, https
   * only, every hop through the public-address-pinned client).
   */
  private async fetchHttps(url: string, maxBytes: number) {
    let target = url;
    for (let hop = 0; hop <= 3; hop += 1) {
      const parsed = new URL(target);
      if (parsed.protocol !== 'https:') throw new Error('Only https URLs are allowed');
      const response = await requestPublic(target, {
        headers: { accept: 'application/json, application/zip', 'user-agent': 'openpress-directory' },
        timeoutMs: 30_000,
        maxBytes,
        allowedPorts: [443],
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.location;
        if (!location) throw new Error('Redirect without a location');
        target = new URL(location, target).toString();
        continue;
      }
      return response;
    }
    throw new Error('Too many redirects');
  }

  private async setting<T>(key: string): Promise<T | undefined> {
    const row = await this.db.one<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return row?.value;
  }

  private async writeSetting(key: string, value: unknown) {
    await this.db.query(
      `INSERT INTO settings (key, value, autoload, "updatedAt") VALUES ($1, $2::jsonb, false, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
      [key, JSON.stringify(value)],
    );
  }
}
