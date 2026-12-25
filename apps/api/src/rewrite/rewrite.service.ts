import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { CoreRegistry } from '../core/core-registry';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { newId } from '../db/ids';
import { SettingsService } from '../settings/settings.service';
import { compileRewrite, findConflicts, matchRewrite, RewriteRule, ruleTouchesReserved, structureRule } from './rewrite-rules';
import { currentSiteId } from '../sites/site-context';

@Injectable()
export class RewriteService {
  private cache: { siteId: string; at: number; rules: RewriteRule[] } | null = null;
  private readonly hooks: HooksService;
  constructor(
    private db: DbService,
    private settings: SettingsService,
    private registry: CoreRegistry,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  async rules() {
    const siteId = currentSiteId();
    let base: RewriteRule[];
    if (this.cache && this.cache.siteId === siteId && Date.now() - this.cache.at < 30_000) {
      base = this.cache.rules;
    } else {
      const custom = await this.custom();
      const core = await this.coreRule();
      base = [...(core ? [core] : []), ...this.registry.rewritesFor(), ...custom].slice(0, 200);
      this.cache = { siteId, at: Date.now(), rules: base };
    }
    // rewrite_rules filter (WP rewrite_rules_array): runs on every read
    // over the cached core+registry+custom set, so plugin enable/disable
    // takes effect without waiting for cache expiry. Every returned rule
    // is re-validated (anchored safe pattern, never reserved paths,
    // internal rewriteTo only); invalid entries are dropped, and a rule
    // keeping a core/custom id keeps its original source so the core
    // permalink rule cannot be re-labelled into the match set.
    const filtered: unknown = await this.hooks.applyFilters(
      'rewrite_rules',
      base.map((rule) => ({ ...rule, query: { ...rule.query } })),
      { siteId },
    );
    return sanitizeRules(filtered, base);
  }

  async conflicts() {
    return findConflicts(await this.rules());
  }

  async match(path: string) {
    const rules = (await this.rules()).filter((rule) => rule.source !== 'core');
    // request.parse filter (WP parse_request): plugins may rewrite the
    // path before matching and seed query vars. The path must stay a
    // safe internal path or the original is kept; seeded vars are
    // validated and merged under the matched rule's vars.
    let parsePath = path;
    let seeded: Record<string, string> = {};
    const parsed: unknown = await this.hooks.applyFilters(
      'request.parse',
      { path, query: {} as Record<string, string> },
      { path, query: {} },
    );
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const candidate = parsed as { path?: unknown; query?: unknown };
      if (typeof candidate.path === 'string' && safeParsePath(candidate.path)) {
        parsePath = candidate.path;
      }
      seeded = cleanVars(candidate.query);
    }
    const matched = matchRewrite(parsePath, rules);
    const vars: Record<string, string> = { ...seeded, ...(matched?.query ?? {}) };
    if (matched?.rewriteTo) vars.rewriteTo = matched.rewriteTo;
    else delete vars.rewriteTo;
    // query_vars filter: the public query-var whitelist. Core vars are
    // every key the current rules can produce (plus rewriteTo); plugins
    // may add names (which request.query_vars may then fill) or remove
    // names (removing rewriteTo disables rewriting). Names are validated.
    const coreVars = [...new Set([...rules.flatMap((rule) => Object.keys(rule.query)), 'rewriteTo'])];
    const allowed = sanitizeVarNames(
      await this.hooks.applyFilters('query_vars', [...coreVars], { vars: [...coreVars] }),
      coreVars,
    );
    // request.query_vars filter (WP `request`): final vars for this path.
    const filtered: unknown = await this.hooks.applyFilters('request.query_vars', { ...vars }, {
      vars: { ...vars },
      path: parsePath,
    });
    const finalVars = cleanVars(filtered, vars);
    for (const key of Object.keys(finalVars)) {
      if (!allowed.includes(key)) delete finalVars[key];
    }
    const rewriteTo = safeRewriteTo(finalVars.rewriteTo);
    if (rewriteTo) finalVars.rewriteTo = rewriteTo;
    else delete finalVars.rewriteTo;
    return { id: matched?.id ?? null, query: finalVars, rewriteTo };
  }

  async create(input: { pattern: string; query: Record<string, string>; priority?: number }) {
    const pattern = input.pattern.trim();
    if (!compileRewrite(pattern) || ruleTouchesReserved(pattern)) {
      throw new BadRequestException('Rewrite pattern must be an anchored regular expression and must not match admin or API paths');
    }
    const query = cleanQuery(input.query);
    if (!query.rewriteTo) throw new BadRequestException('query.rewriteTo must be an internal path');
    const rule: RewriteRule = {
      id: newId(),
      pattern,
      query,
      source: 'custom',
      priority: Number.isFinite(input.priority) ? Math.floor(input.priority!) : 10,
    };
    const conflicts = findConflicts([...(await this.rules()), rule]);
    const own = conflicts.filter((conflict) => conflict.rules.includes(rule.id));
    if (own.length) throw new ConflictException({ message: 'Rewrite rule conflicts with an existing rule', conflicts: own });
    await this.db.query(
      `INSERT INTO rewrite_rules (id, pattern, query, source, priority, "siteId") VALUES ($1, $2, $3::jsonb, 'custom', $4, $5)`,
      [rule.id, rule.pattern, JSON.stringify(rule.query), rule.priority, currentSiteId()],
    );
    this.cache = null;
    await this.rulesGenerated();
    return rule;
  }

  async remove(id: string) {
    const removed = await this.db.one(
      `DELETE FROM rewrite_rules WHERE id = $1 AND source = 'custom' AND "siteId" = $2 RETURNING id`,
      [id, currentSiteId()],
    );
    if (!removed) throw new NotFoundException('Rewrite rule not found');
    this.cache = null;
    await this.rulesGenerated();
    return removed;
  }

  /** rewrite.rules_generated action (WP generate_rewrite_rules). */
  private async rulesGenerated() {
    const rules = await this.rules();
    await this.hooks.doAction('rewrite.rules_generated', {
      rules: rules.map((rule) => ({ ...rule, query: { ...rule.query } })),
      siteId: currentSiteId(),
    });
  }

  private async coreRule(): Promise<RewriteRule | null> {
    const settings = await this.settings.getAll();
    return structureRule(String(settings.permalinkStructure ?? ''));
  }

  private async custom(): Promise<RewriteRule[]> {
    try {
      const rows = await this.db.query<{ id: string; pattern: string; query: Record<string, string>; source: string; priority: number }>(
        'SELECT id, pattern, query, source, priority FROM rewrite_rules WHERE "siteId" = $1 ORDER BY priority ASC',
        [currentSiteId()],
      );
      return rows;
    } catch (error) {
      if (isUndefinedTable(error)) return [];
      throw error;
    }
  }
}

const VAR_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/;

/** Validate a filtered rule list; non-array results keep the core set. */
function sanitizeRules(filtered: unknown, base: RewriteRule[]): RewriteRule[] {
  if (!Array.isArray(filtered)) return base;
  const sourceById = new Map(base.map((rule) => [rule.id, rule.source]));
  const seen = new Set<string>();
  const out: RewriteRule[] = [];
  for (const entry of filtered.slice(0, 200)) {
    if (!entry || typeof entry !== 'object') continue;
    const rule = entry as Partial<RewriteRule>;
    if (typeof rule.pattern !== 'string' || !compileRewrite(rule.pattern)) continue;
    if (ruleTouchesReserved(rule.pattern) || literalReservedPrefix(rule.pattern)) continue;
    const id =
      typeof rule.id === 'string' && rule.id.trim() && rule.id.length <= 80
        ? rule.id.trim()
        : `plugin:${out.length}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      pattern: rule.pattern,
      query: cleanQuery((rule.query ?? {}) as Record<string, string>),
      source: sourceById.get(id) ?? 'plugin',
      priority: Number.isFinite(rule.priority)
        ? Math.max(-1000, Math.min(1000, Math.floor(rule.priority as number)))
        : 10,
    });
  }
  return out;
}

/**
 * The probe-based reserved check misses patterns like ^/admin/(.+)$
 * (no probe has a sub-path under /admin); reject a literal reserved
 * first segment outright. matchRewrite also refuses reserved paths.
 */
function literalReservedPrefix(pattern: string): boolean {
  const literal = pattern.replace(/^\^/, '').split(/[\\^$.|?*+()[\]{}]/)[0] ?? '';
  const first = literal.split('/').filter(Boolean)[0]?.toLowerCase() ?? '';
  return ['admin', 'api', 'wp-json', '_next'].includes(first);
}

/** Query-var map validation: safe names, string values, capped. */
function cleanVars(value: unknown, fallback: Record<string, string> = {}): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...fallback };
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
    if (!VAR_NAME.test(key)) continue;
    if (typeof entry !== 'string' || entry.length > 300) continue;
    if (/[\u0000-\u001f\u007f]/.test(entry)) continue;
    out[key] = entry;
  }
  return out;
}

function sanitizeVarNames(filtered: unknown, fallback: string[]): string[] {
  if (!Array.isArray(filtered)) return fallback;
  const out: string[] = [];
  for (const name of filtered.slice(0, 100)) {
    if (typeof name === 'string' && VAR_NAME.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

function safeParsePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 512 &&
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.includes('..') &&
    !path.includes('\\') &&
    !/[\u0000-\u0020\u007f]/.test(path) &&
    !/^\/(admin|api|wp-json|_next)(\/|$)/.test(path)
  );
}

function safeRewriteTo(value: string | undefined): string | null {
  if (!value) return null;
  if (
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('..') ||
    value.includes('://') ||
    value.includes('\\') ||
    /[\u0000-\u0020\u007f]/.test(value) ||
    /^\/(admin|api|wp-json|_next)(\/|$)/.test(value)
  ) {
    return null;
  }
  return value;
}

function cleanQuery(query: Record<string, string>) {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
    if (typeof value !== 'string' || value.length > 300) continue;
    next[key] = value;
  }
  if (
    next.rewriteTo &&
    (!next.rewriteTo.startsWith('/') ||
      next.rewriteTo.startsWith('//') ||
      next.rewriteTo.includes('..') ||
      next.rewriteTo.includes('\\'))
  ) {
    delete next.rewriteTo;
  }
  return next;
}
