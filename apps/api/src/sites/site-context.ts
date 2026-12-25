import { AsyncLocalStorage } from 'async_hooks';

/** The seeded site. Single-site installs never leave it. */
export const PRIMARY_SITE_ID = 'site_main';

const storage = new AsyncLocalStorage<string>();

export function currentSiteId() {
  return storage.getStore() ?? PRIMARY_SITE_ID;
}

/**
 * The explicitly-scoped site, or null outside a site context (startup,
 * cron, background jobs). Hook dispatch uses this to tell "this hook is
 * for site B" apart from a global dispatch with no site at all.
 */
export function currentSiteIdOrNull(): string | null {
  return storage.getStore() ?? null;
}

export function runWithSite<T>(siteId: string, fn: () => T) {
  return storage.run(siteId, fn);
}
