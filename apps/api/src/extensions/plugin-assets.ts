/**
 * Plugin asset enqueue options: dependencies, version cache-busting, media
 * queries, head/footer placement, and localized data. Pure helpers so the
 * registry, chrome endpoint, and tests share one implementation.
 */

export interface AssetOptions {
  deps?: string[];
  version?: string;
  media?: string;
  placement?: 'head' | 'footer';
  /** JSON-serializable data exposed to the script (see localizeScript). */
  data?: unknown;
}

export interface EnqueuedAsset extends AssetOptions {
  pluginId: string;
  handle: string;
  href: string;
  kind: 'style' | 'script';
  file: string;
}

const HANDLE_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/;
const MEDIA_RE = /^[a-zA-Z0-9 ,():.\/-]{1,100}$/;
export const MAX_ASSET_DATA_BYTES = 16_384;

/**
 * Soft-sanitize enqueue options arriving from a plugin process: invalid
 * pieces are dropped, the asset itself is kept. Hard validation of handle
 * and file stays in ExtensionRegistry.addAsset.
 */
export function normalizeAssetOptions(raw: unknown): AssetOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const options: AssetOptions = {};
  if (Array.isArray(record.deps)) {
    const deps = [...new Set(record.deps.filter((dep): dep is string => typeof dep === 'string' && HANDLE_RE.test(dep)))].slice(0, 20);
    if (deps.length) options.deps = deps;
  }
  if (typeof record.version === 'string' && VERSION_RE.test(record.version)) {
    options.version = record.version;
  } else if (typeof record.version === 'number' && Number.isFinite(record.version)) {
    options.version = String(record.version);
  }
  if (typeof record.media === 'string' && MEDIA_RE.test(record.media.trim())) {
    options.media = record.media.trim();
  }
  if (record.placement === 'footer' || record.placement === 'head') {
    options.placement = record.placement;
  } else if (record.inFooter === true) {
    options.placement = 'footer';
  }
  if (record.data !== undefined && record.data !== null && typeof record.data === 'object') {
    try {
      const encoded = JSON.stringify(record.data);
      if (encoded.length <= MAX_ASSET_DATA_BYTES) options.data = JSON.parse(encoded);
    } catch {
      // Non-serializable data is dropped, never stringified into a page.
    }
  }
  return options;
}

/** href with the version cache-buster applied. */
export function assetHref(asset: Pick<EnqueuedAsset, 'href' | 'version'>): string {
  if (!asset.version) return asset.href;
  const separator = asset.href.includes('?') ? '&' : '?';
  return `${asset.href}${separator}ver=${encodeURIComponent(asset.version)}`;
}

/**
 * Stable topological sort by declared dependencies. A dep handle resolves
 * to the same plugin's asset of the same kind first, then any plugin's.
 * Missing deps are ignored (the asset still loads) and cycles are broken
 * in registration order rather than dropping assets from the page.
 */
export function sortAssetsByDeps<T extends EnqueuedAsset>(assets: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const asset of assets) byKey.set(`${asset.pluginId}:${asset.kind}:${asset.handle}`, asset);
  const resolveDep = (asset: T, handle: string): T | null => {
    const own = byKey.get(`${asset.pluginId}:${asset.kind}:${handle}`);
    if (own && own !== asset) return own;
    return assets.find((row) => row !== asset && row.kind === asset.kind && row.handle === handle) ?? null;
  };
  const sorted: T[] = [];
  const state = new Map<T, 'visiting' | 'done'>();
  const visit = (asset: T) => {
    if (state.get(asset)) return;
    state.set(asset, 'visiting');
    for (const dep of asset.deps ?? []) {
      const target = resolveDep(asset, dep);
      if (target && state.get(target) !== 'visiting') visit(target);
    }
    state.set(asset, 'done');
    sorted.push(asset);
  };
  for (const asset of assets) visit(asset);
  return sorted;
}

function escapeAttr(value: string) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * JSON for inline <script> embedding: `<`, `>`, `&`, and the JS line
 * separators are unicode-escaped so data can never break out of the tag
 * (no literal `</script>`), while remaining valid JSON/JavaScript.
 */
export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Localize tag for a script asset's data. Plain data lands in
 * `window.OpenPressAssetData["<pluginId>:<handle>"]`; data shaped
 * `{ name: "MyGlobal", value: ... }` assigns `window.MyGlobal` instead.
 */
export function localizeScript(asset: EnqueuedAsset): string | null {
  if (asset.kind !== 'script' || asset.data === undefined) return null;
  const data = asset.data as { name?: unknown; value?: unknown };
  if (
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    typeof data.name === 'string' &&
    /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(data.name) &&
    'value' in data
  ) {
    return `<script>window.${data.name}=${safeJsonForScript(data.value)};</script>`;
  }
  const key = safeJsonForScript(`${asset.pluginId}:${asset.handle}`);
  return `<script>window.OpenPressAssetData=window.OpenPressAssetData||{};window.OpenPressAssetData[${key}]=${safeJsonForScript(asset.data)};</script>`;
}

/** Rendered tags for one placement, in dependency order. */
export function assetTags(assets: readonly EnqueuedAsset[], placement: 'head' | 'footer'): string[] {
  const tags: string[] = [];
  for (const asset of sortAssetsByDeps(assets)) {
    if ((asset.placement ?? 'head') !== placement) continue;
    const href = escapeAttr(assetHref(asset));
    if (asset.kind === 'style') {
      const media = asset.media ? ` media="${escapeAttr(asset.media)}"` : '';
      tags.push(`<link rel="stylesheet" href="${href}"${media}>`);
    } else {
      const localize = localizeScript(asset);
      if (localize) tags.push(localize);
      tags.push(`<script src="${href}"></script>`);
    }
  }
  return tags;
}
