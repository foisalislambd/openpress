import { Controller, Get, Query } from '@nestjs/common';
import { permalinkDecision, templateCandidates } from '../cms/publishing';
import { DbService } from '../db/db.service';
import { SettingsService } from '../settings/settings.service';
import { currentSiteId } from '../sites/site-context';
import { permalinkBaseDecision } from '../settings/permalink-bases';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import {
  coreRedirectHosts,
  filterCanonicalRedirect,
  filterRedirect,
  filterResponseStatus,
  REDIRECT_STATUSES,
} from '../rewrite/redirect-hooks';

type ResolveDecision =
  | { action: 'none' }
  | { action: 'rewrite'; slug: string }
  | { action: 'redirect'; to: string; statusCode: number };

@Controller('permalinks')
export class PermalinksController {
  private readonly hooks: HooksService;
  constructor(
    private db: DbService,
    private settings: SettingsService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  @Get('resolve')
  async resolve(@Query('path') path = ''): Promise<ResolveDecision> {
    if (!path.startsWith('/') || path.includes('..') || path.includes('\\') || path.length > 512) {
      return this.resolved(path, { action: 'none' });
    }
    const settings = await this.settings.getAll();
    const structure = String(settings.permalinkStructure ?? '/%postname%/');
    const coreHosts = coreRedirectHosts(settings.siteUrl);
    // Category/tag permalink bases: custom base rewrites to the built-in
    // archive route; the built-in path redirects to the custom base.
    const baseDecision = permalinkBaseDecision(path, {
      categoryBase: settings.categoryBase,
      tagBase: settings.tagBase,
    });
    if (baseDecision.action === 'redirect') {
      return this.resolved(path, await this.redirectDecision(path, baseDecision, coreHosts, false));
    }
    if (baseDecision.action !== 'none') return this.resolved(path, baseDecision);
    const segments = path.split('/').filter(Boolean);
    // Rewrite bases (migration 020): /{base} = CPT archive,
    // /{base}/{slug} = CPT single, /{taxonomyBase}/{term} = term archive.
    const rewritten = await this.rewriteBaseDecision(segments);
    if (rewritten) return this.resolved(path, rewritten);
    const slug = segments.at(-1);
    if (!slug) return this.resolved(path, { action: 'none' });
    const row = await this.lookup(slug);
    const decision = permalinkDecision(structure, path, row);
    if (decision.action === 'redirect') {
      // Canonical permalink redirect: redirect.canonical, then redirect.
      return this.resolved(path, await this.redirectDecision(path, decision, coreHosts, true));
    }
    return this.resolved(path, decision);
  }

  /** request.resolved action (WP `wp`): public path resolution finished. */
  private async resolved(path: string, decision: ResolveDecision): Promise<ResolveDecision> {
    await this.hooks.doAction('request.resolved', {
      path,
      siteId: currentSiteId(),
      kind: decision.action,
    });
    return decision;
  }

  /**
   * Redirect filters + response.status over a core redirect decision.
   * Filtered targets must stay relative/same-origin (see redirect-hooks);
   * `false` from a filter cancels the redirect; the status may only move
   * between redirect codes.
   */
  private async redirectDecision(
    path: string,
    decision: { action: 'redirect'; to: string; statusCode: number },
    coreHosts: string[],
    canonical: boolean,
  ): Promise<ResolveDecision> {
    const outcome = canonical
      ? await filterCanonicalRedirect(this.hooks, decision.to, path, decision.statusCode, coreHosts)
      : await filterRedirect(this.hooks, decision.to, decision.statusCode, coreHosts);
    if (outcome.action === 'cancelled') return { action: 'none' };
    const statusCode = await filterResponseStatus(
      this.hooks,
      decision.statusCode,
      path,
      REDIRECT_STATUSES,
    );
    return { action: 'redirect', to: outcome.to, statusCode };
  }

  @Get('templates')
  templates(
    @Query('kind') kind = 'single',
    @Query('postType') postType?: string,
    @Query('slug') slug?: string,
    @Query('taxonomy') taxonomy?: string,
    @Query('term') term?: string,
  ) {
    const safeKind = kind === 'archive' || kind === 'home' || kind === 'search' ? kind : 'single';
    return {
      templates: templateCandidates({ kind: safeKind, postType, slug, taxonomy, term }),
    };
  }

  private async rewriteBaseDecision(segments: string[]): Promise<ResolveDecision | null> {
    if (segments.length < 1 || segments.length > 2) return null;
    const [base, rest] = segments;
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(base)) return null;
    try {
      const postType = await this.db.one<{ slug: string; hasArchive: boolean }>(
        'SELECT slug, "hasArchive" FROM post_types WHERE "rewriteBase" = $1 AND public = true',
        [base],
      );
      if (postType) {
        if (!rest) {
          return postType.hasArchive
            ? { action: 'rewrite', slug: `archive/${postType.slug}` }
            : { action: 'none' };
        }
        const item = await this.db.one<{ slug: string }>(
          `SELECT slug FROM contents
           WHERE slug = $1 AND "postType" = $2 AND "siteId" = $3
             AND status = 'PUBLISHED' AND visibility = 'PUBLIC'`,
          [rest, postType.slug, currentSiteId()],
        );
        return item ? { action: 'rewrite', slug: item.slug } : { action: 'none' };
      }
      if (rest) {
        const taxonomy = await this.db.one<{ slug: string }>(
          'SELECT slug FROM taxonomies WHERE "rewriteBase" = $1 AND public = true',
          [base],
        );
        if (taxonomy) {
          return { action: 'rewrite', slug: `taxonomy/${taxonomy.slug}/${rest}` };
        }
      }
    } catch {
      // Pre-migration database: rewrite bases simply do not resolve.
      return null;
    }
    return null;
  }

  private lookup(slug: string) {
    return this.db.one<{
      slug: string;
      status: string;
      publishedAt: Date | null;
      category: string | null;
      author: string | null;
    }>(
      `SELECT c.slug, c.status, c."publishedAt",
              (SELECT cat.slug FROM categories cat
                JOIN "_ContentCategories" cc ON cc."A" = cat.id
                WHERE cc."B" = c.id ORDER BY cat.name LIMIT 1) AS category,
              u.name AS author
       FROM contents c
       JOIN users u ON u.id = c."authorId"
       WHERE c.slug = $1 AND c."siteId" = $2
         AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
         AND (c."postType" IN ('post', 'page')
           OR EXISTS (SELECT 1 FROM post_types pt WHERE pt.slug = c."postType" AND pt.public = true))`,
      [slug, currentSiteId()],
    );
  }
}

