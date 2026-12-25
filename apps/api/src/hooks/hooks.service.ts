import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { currentSiteIdOrNull } from '../sites/site-context';

type FilterFn = (value: unknown, ...args: unknown[]) => unknown | Promise<unknown>;
type ActionFn = (...args: unknown[]) => unknown | Promise<unknown>;

interface Filter {
  priority: number;
  fn: FilterFn;
  /** Owning plugin, when the handler came from a plugin registration. */
  pluginId?: string;
}

interface Action {
  priority: number;
  fn: ActionFn;
  pluginId?: string;
}

/** Resolves whether a plugin is enabled on a site (site_plugins matrix). */
export type PluginSiteResolver = (pluginId: string, siteId: string) => Promise<boolean>;

/**
 * WordPress-style actions and filters.
 * Actions go through the Nest event bus. Filters are an ordered async pipeline
 * and return a value, which EventEmitter cannot do.
 */
@Injectable()
export class HooksService {
  private readonly logger = new Logger('Hooks');
  private readonly filters = new Map<string, Filter[]>();
  private readonly actions = new Map<string, Action[]>();
  private pluginSiteResolver: PluginSiteResolver | null = null;

  constructor(private readonly events: EventEmitter2) {}

  /**
   * PluginsService registers the site_plugins matrix lookup here (kept as
   * a callback so HooksService needs no DB/plugin dependency). Until a
   * resolver is set, plugin handlers run unfiltered (single-site boot).
   */
  setPluginSiteResolver(resolver: PluginSiteResolver) {
    this.pluginSiteResolver = resolver;
  }

  /**
   * Per-site dispatch filter: a plugin handler only receives a hook when
   * the dispatch carries an explicit site context and the plugin is
   * enabled on that site (network-enabled resolves true everywhere).
   * Core handlers (no pluginId) always run. Dispatches with no site
   * context (startup plugins_loaded/init, cron, background jobs) are
   * global and reach every loaded plugin. A resolver failure fails open
   * for that dispatch rather than silently dropping plugin behaviour.
   */
  private siteGate(): (pluginId: string | undefined) => Promise<boolean> {
    const resolver = this.pluginSiteResolver;
    const siteId = currentSiteIdOrNull();
    if (!resolver || !siteId) return async () => true;
    const memo = new Map<string, Promise<boolean>>();
    return (pluginId) => {
      if (!pluginId) return Promise.resolve(true);
      let pending = memo.get(pluginId);
      if (!pending) {
        pending = resolver(pluginId, siteId).catch((error) => {
          this.logger.error(`Plugin site check for "${pluginId}" failed: ${error}`);
          return true;
        });
        memo.set(pluginId, pending);
      }
      return pending;
    };
  }

  /** WordPress add_action. `on` remains as an alias. */
  addAction(event: string, handler: ActionFn, priority = 10, options?: { pluginId?: string }) {
    return this.track(this.actions, event, { priority, fn: handler, pluginId: options?.pluginId });
  }

  on(event: string, handler: ActionFn) {
    return this.addAction(event, handler, 10);
  }

  async doAction(event: string, ...args: unknown[]) {
    const allowed = this.siteGate();
    for (const action of this.actions.get(event) ?? []) {
      if (!(await allowed(action.pluginId))) continue;
      try {
        await action.fn(...args);
      } catch (error) {
        this.logger.error(`Action "${event}" failed: ${error}`);
      }
    }
    this.events.emit(event, ...args);
  }

  /**
   * Like doAction, but handler failures are collected and the first is
   * rethrown after every handler ran. Cron uses this so its
   * attempts/backoff bookkeeping engages; publish-path callers keep the
   * forgiving doAction semantics.
   */
  async doActionStrict(event: string, ...args: unknown[]) {
    let firstError: unknown;
    const allowed = this.siteGate();
    for (const action of this.actions.get(event) ?? []) {
      if (!(await allowed(action.pluginId))) continue;
      try {
        await action.fn(...args);
      } catch (error) {
        this.logger.error(`Action "${event}" failed: ${error}`);
        if (firstError === undefined) firstError = error;
      }
    }
    this.events.emit(event, ...args);
    if (firstError !== undefined) throw firstError;
  }

  addFilter(hook: string, fn: FilterFn, priority = 10, options?: { pluginId?: string }) {
    return this.track(this.filters, hook, { priority, fn, pluginId: options?.pluginId });
  }

  private track<T extends { priority: number }>(map: Map<string, T[]>, hook: string, entry: T) {
    // A NaN/Infinity priority would corrupt ordering for every listener.
    entry.priority = Number.isFinite(entry.priority)
      ? Math.max(-1000, Math.min(1000, Math.trunc(entry.priority)))
      : 10;
    const list = map.get(hook) ?? [];
    list.push(entry);
    list.sort((a, b) => a.priority - b.priority);
    map.set(hook, list);
    return () => {
      const current = map.get(hook) ?? [];
      map.set(
        hook,
        current.filter((item) => item !== entry),
      );
    };
  }

  async applyFilters<T>(hook: string, value: T, ...args: unknown[]): Promise<T> {
    let current: unknown = value;
    const allowed = this.siteGate();
    for (const filter of this.filters.get(hook) ?? []) {
      if (!(await allowed(filter.pluginId))) continue;
      current = await filter.fn(current, ...args);
    }
    return current as T;
  }
}

/** Fallback for services constructed outside Nest DI (tests, scripts). */
export const NOOP_HOOKS = {
  async doAction() {},
  async doActionStrict() {},
  async applyFilters<T>(_hook: string, value: T): Promise<T> {
    return value;
  },
  addAction() {
    return () => undefined;
  },
  addFilter() {
    return () => undefined;
  },
  on() {
    return () => undefined;
  },
  setPluginSiteResolver() {},
} as unknown as HooksService;
