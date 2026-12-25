import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { newId } from '../db/ids';
import { currentSiteId } from '../sites/site-context';
import { validateBlocks } from '../blocks/block-document';
import { DynamicBlocksService } from '../dynamic-blocks/dynamic-blocks.service';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { sanitizeThemeHtml, themeTemplateHasActiveContent } from './theme-html-sanitize';
import { InstalledThemesService } from './themes.service';

/**
 * Site editor (WP-parity P8): DB overrides layered over the active theme.
 *
 * Design, by theme engine:
 * - template-v1: an override is HTML in the theme's own template language
 *   ({{values}} placeholders, {{yield}}, {{> part}} includes). It is
 *   allowlist-sanitized on save and again on serve, and
 *   InstalledThemesService.readTemplate serves the override before the
 *   theme file, so every public route picks it up with no renderer change.
 * - runtime-v1 / react-v1 / built-in default: an override is a block
 *   document. The web renderer swaps it in for the named view (templates)
 *   or renders it in the header/footer/sidebar layout slot (parts), with
 *   dynamic blocks expanded server-side by the resolved endpoint.
 * Deleting an override reverts to the theme original. Every save snapshots
 * the previous override into template_override_revisions (newest 20 kept).
 */

export const SITE_EDITOR_TEMPLATES = [
  'home', 'index', 'single', 'page', 'archive', 'category', 'tag',
  'author', 'date', 'search', '404', 'layout',
] as const;

export const SITE_EDITOR_PARTS = ['header', 'footer', 'sidebar'] as const;

export type TemplateKind = 'template' | 'part';
export type TemplateFormat = 'html' | 'blocks';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const THEME_ID_RE = /^[a-z0-9][a-z0-9-_]{0,40}$/;
const MAX_HTML_BYTES = 256_000;
const MAX_REVISIONS = 20;

export function isTemplateName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name);
}

export function isTemplateKind(kind: unknown): kind is TemplateKind {
  return kind === 'template' || kind === 'part';
}

/** Starter HTML for a template/part the theme does not provide. */
export function starterTemplateHtml(kind: TemplateKind, name: string): string {
  if (kind === 'part') {
    if (name === 'header') {
      return '<header>\n  <p><a href="/">{{site.title}}</a></p>\n  <p>{{site.description}}</p>\n</header>\n';
    }
    if (name === 'footer') return '<footer>\n  <p>{{site.title}}</p>\n</footer>\n';
    if (name === 'sidebar') return '<aside>\n  <h2>Sidebar</h2>\n</aside>\n';
    return `<section>\n  <h2>${name}</h2>\n</section>\n`;
  }
  switch (name) {
    case 'layout':
      return '{{> header}}\n<main>{{yield}}</main>\n{{> footer}}\n';
    case 'home':
    case 'index':
    case 'archive':
    case 'category':
    case 'tag':
    case 'author':
    case 'date':
    case 'search':
      return '<h1>{{title}}</h1>\n{{#posts}}<article><h2><a href="{{url}}">{{title}}</a></h2><p>{{excerpt}}</p></article>{{/posts}}\n';
    case '404':
      return '<h1>Page not found</h1>\n<p>This page could not be found.</p>\n<p><a href="/">Back to home</a></p>\n';
    default:
      return '<article>\n  <h1>{{title}}</h1>\n  <p>{{excerpt}}</p>\n  {{yield}}\n</article>\n';
  }
}

/** Starter block document for runtime/default/react themes. */
export function starterTemplateBlocks(kind: TemplateKind, name: string): unknown[] {
  const heading = (text: string, level = 1) => ({
    id: `starter-${name}-heading`,
    type: 'heading',
    props: { level },
    content: [{ type: 'text', text, styles: {} }],
    children: [],
  });
  const paragraph = (text: string) => ({
    id: `starter-${name}-text`,
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text, styles: {} }],
    children: [],
  });
  if (kind === 'part') {
    if (name === 'header') {
      return [
        { id: 'starter-header-title', type: 'siteTitle', props: {}, content: [], children: [] },
        { id: 'starter-header-nav', type: 'navigation', props: {}, content: [], children: [] },
      ];
    }
    if (name === 'footer') {
      return [{ id: 'starter-footer-title', type: 'siteTitle', props: {}, content: [], children: [] }];
    }
    return [heading('Sidebar', 2), { id: 'starter-sidebar-pages', type: 'pageList', props: {}, content: [], children: [] }];
  }
  if (name === '404') return [heading('Page not found'), paragraph('This page could not be found.')];
  if (name === 'single' || name === 'page') {
    return [
      { id: `starter-${name}-title`, type: 'postTitle', props: {}, content: [], children: [] },
      { id: `starter-${name}-content`, type: 'postContent', props: {}, content: [], children: [] },
    ];
  }
  if (name === 'layout') return [paragraph('Layout overrides apply to template themes; use header/footer parts here.')];
  return [
    heading(name === 'search' ? 'Search results' : 'Latest posts'),
    { id: `starter-${name}-loop`, type: 'queryLoop', props: {}, content: [], children: [] },
  ];
}

interface OverrideRow {
  id: string;
  themeId: string;
  kind: TemplateKind;
  name: string;
  format: TemplateFormat;
  html: string | null;
  blocks: unknown;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ThemeInfo {
  id: string;
  name: string;
  engine: string;
  templates: string[];
  templateParts: string[];
  builtIn: boolean;
}

@Injectable()
export class SiteEditorService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private themes: InstalledThemesService,
    @Optional() private dynamicBlocks?: DynamicBlocksService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  /** Active theme id for the current site (settings + per-site overlay). */
  async activeThemeId(): Promise<string> {
    try {
      const row = await this.db.one<{ value: unknown }>(
        'SELECT value FROM settings WHERE key = $1',
        ['activeTheme'],
      );
      let active = typeof row?.value === 'string' && row.value ? row.value : 'default';
      if (currentSiteId() !== 'site_main') {
        const site = await this.db
          .one<{ value: unknown }>(
            'SELECT value FROM site_options WHERE "siteId" = $1 AND key = $2',
            [currentSiteId(), 'activeTheme'],
          )
          .catch(() => null);
        if (typeof site?.value === 'string' && site.value) active = site.value;
      }
      return active;
    } catch {
      return 'default';
    }
  }

  /** Theme descriptor; 'default' is the built-in block theme. */
  themeInfo(themeId: string): ThemeInfo {
    if (themeId === 'default') {
      return {
        id: 'default',
        name: 'OpenPress Default',
        engine: 'runtime-v1',
        templates: [...SITE_EDITOR_TEMPLATES],
        templateParts: [...SITE_EDITOR_PARTS],
        builtIn: true,
      };
    }
    if (!THEME_ID_RE.test(themeId)) throw new NotFoundException('Theme not found');
    const manifest = this.themes.resolved(themeId);
    return {
      id: manifest.id,
      name: manifest.name,
      engine: manifest.engine,
      templates: manifest.templates ?? [],
      templateParts: manifest.templateParts ?? [],
      builtIn: false,
    };
  }

  /** Format an override for this theme must use. */
  formatFor(theme: ThemeInfo): TemplateFormat {
    return theme.engine === 'template-v1' ? 'html' : 'blocks';
  }

  async list(requestedTheme?: string) {
    const activeTheme = await this.activeThemeId();
    const theme = this.themeInfo(requestedTheme || activeTheme);
    const overrides = await this.overridesFor(theme.id);
    const byKey = new Map(overrides.map((row) => [`${row.kind}:${row.name}`, row]));
    const entry = (kind: TemplateKind, name: string, declared: boolean) => {
      const override = byKey.get(`${kind}:${name}`);
      return {
        kind,
        name,
        declared,
        overridden: Boolean(override),
        format: override?.format ?? this.formatFor(theme),
        updatedAt: override?.updatedAt ?? null,
      };
    };
    const templateNames = [...new Set([...SITE_EDITOR_TEMPLATES, ...theme.templates])];
    const partNames = [...new Set([...SITE_EDITOR_PARTS, ...theme.templateParts])];
    return {
      activeTheme,
      theme: { id: theme.id, name: theme.name, engine: theme.engine, builtIn: theme.builtIn },
      format: this.formatFor(theme),
      templates: templateNames.map((name) =>
        entry('template', name, theme.templates.includes(name) || theme.builtIn),
      ),
      parts: partNames.map((name) =>
        entry('part', name, theme.templateParts.includes(name) || theme.builtIn),
      ),
      installedThemes: [
        { id: 'default', name: 'OpenPress Default', engine: 'runtime-v1' },
        ...this.themes.list().map((item) => ({ id: item.id, name: item.name, engine: item.engine })),
      ],
    };
  }

  async get(requestedTheme: string | undefined, kind: unknown, name: unknown) {
    const theme = this.themeInfo(requestedTheme || (await this.activeThemeId()));
    const { safeKind, safeName } = this.assertKindName(kind, name);
    const override = await this.overrideRow(theme.id, safeKind, safeName);
    const format = this.formatFor(theme);
    if (override) {
      return {
        themeId: theme.id,
        kind: safeKind,
        name: safeName,
        format: override.format,
        origin: 'override' as const,
        html: override.html ?? '',
        blocks: Array.isArray(override.blocks) ? override.blocks : [],
        updatedAt: override.updatedAt,
        revisions: await this.revisions(override.id),
      };
    }
    // Theme original (template-v1 files; parts live under parts/).
    let html = '';
    let origin: 'theme' | 'starter' = 'starter';
    if (format === 'html') {
      try {
        html = this.themes.readThemeTemplateFile(theme.id, safeName);
        origin = 'theme';
      } catch {
        await this.hooks.doAction('template.not_found', {
          template: safeName,
          themeId: theme.id,
          path: safeKind === 'part' ? `parts/${safeName}.html` : `templates/${safeName}.html`,
        });
        html = starterTemplateHtml(safeKind, safeName);
      }
    }
    return {
      themeId: theme.id,
      kind: safeKind,
      name: safeName,
      format,
      origin,
      html,
      blocks: format === 'blocks' ? starterTemplateBlocks(safeKind, safeName) : [],
      updatedAt: null,
      revisions: [],
    };
  }

  async save(
    requestedTheme: string | undefined,
    kind: unknown,
    name: unknown,
    input: { html?: unknown; blocks?: unknown },
    userId: string,
  ) {
    const theme = this.themeInfo(requestedTheme || (await this.activeThemeId()));
    const { safeKind, safeName } = this.assertKindName(kind, name);
    const format = this.formatFor(theme);
    let html: string | null = null;
    let blocks: unknown[] | null = null;
    if (format === 'html') {
      if (typeof input.html !== 'string') throw new BadRequestException('html is required');
      if (Buffer.byteLength(input.html, 'utf8') > MAX_HTML_BYTES) {
        throw new BadRequestException('Template HTML is too large');
      }
      // Strict: active content is rejected, not silently stripped, so an
      // editor never believes a script/handler they pasted is live.
      if (themeTemplateHasActiveContent(input.html)) {
        throw new BadRequestException(
          'Template HTML contains active content (script, event handler, inline style, or unsafe URL)',
        );
      }
      html = sanitizeThemeHtml(input.html);
    } else {
      const validated = validateBlocks(input.blocks ?? []);
      if (!validated.ok) {
        throw new BadRequestException(validated.errors[0] ?? 'Invalid template blocks');
      }
      blocks = validated.blocks;
    }
    const existing = await this.overrideRow(theme.id, safeKind, safeName);
    const id = existing?.id ?? newId();
    await this.db.tx(async (sql) => {
      if (existing) {
        await sql.query(
          `INSERT INTO template_override_revisions (id, "overrideId", format, html, blocks, "authorId")
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [
            newId(),
            existing.id,
            existing.format,
            existing.html,
            existing.blocks == null ? null : JSON.stringify(existing.blocks),
            userId,
          ],
        );
        await sql.query(
          `DELETE FROM template_override_revisions WHERE "overrideId" = $1 AND id NOT IN (
             SELECT id FROM template_override_revisions WHERE "overrideId" = $1
             ORDER BY "createdAt" DESC LIMIT ${MAX_REVISIONS}
           )`,
          [existing.id],
        );
      }
      await sql.query(
        `INSERT INTO template_overrides
           (id, "siteId", "themeId", kind, name, format, html, blocks, "updatedBy", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, now())
         ON CONFLICT ("siteId", "themeId", kind, name) DO UPDATE SET
           format = EXCLUDED.format, html = EXCLUDED.html, blocks = EXCLUDED.blocks,
           "updatedBy" = EXCLUDED."updatedBy", "updatedAt" = now()`,
        [
          id,
          currentSiteId(),
          theme.id,
          safeKind,
          safeName,
          format,
          html,
          blocks == null ? null : JSON.stringify(blocks),
          userId,
        ],
      );
    });
    return this.get(theme.id, safeKind, safeName);
  }

  async revert(requestedTheme: string | undefined, kind: unknown, name: unknown) {
    const theme = this.themeInfo(requestedTheme || (await this.activeThemeId()));
    const { safeKind, safeName } = this.assertKindName(kind, name);
    await this.db.query(
      'DELETE FROM template_overrides WHERE "siteId" = $1 AND "themeId" = $2 AND kind = $3 AND name = $4',
      [currentSiteId(), theme.id, safeKind, safeName],
    );
    return this.get(theme.id, safeKind, safeName);
  }

  async restoreRevision(
    requestedTheme: string | undefined,
    kind: unknown,
    name: unknown,
    revisionId: string,
    userId: string,
  ) {
    const theme = this.themeInfo(requestedTheme || (await this.activeThemeId()));
    const { safeKind, safeName } = this.assertKindName(kind, name);
    const override = await this.overrideRow(theme.id, safeKind, safeName);
    if (!override) throw new NotFoundException('No override to restore a revision onto');
    const revision = await this.db.one<{ format: TemplateFormat; html: string | null; blocks: unknown }>(
      'SELECT format, html, blocks FROM template_override_revisions WHERE id = $1 AND "overrideId" = $2',
      [revisionId, override.id],
    );
    if (!revision) throw new NotFoundException('Revision not found');
    return this.save(
      theme.id,
      safeKind,
      safeName,
      revision.format === 'html'
        ? { html: revision.html ?? '' }
        : { blocks: Array.isArray(revision.blocks) ? revision.blocks : [] },
      userId,
    );
  }

  /**
   * Public resolved overrides for the web renderer: sanitized HTML for
   * template themes, dynamic-expanded blocks for block themes. Only the
   * requested theme's overrides for the current site are exposed, and
   * template markup is public by design (it renders on public pages).
   */
  async resolved(requestedTheme?: string) {
    const themeId = requestedTheme || (await this.activeThemeId());
    let theme: ThemeInfo;
    try {
      theme = this.themeInfo(themeId);
    } catch {
      return { themeId, templates: {}, parts: {} };
    }
    const rows = await this.overridesFor(theme.id);
    const templates: Record<string, { format: TemplateFormat; html: string; blocks: unknown[] }> = {};
    const parts: Record<string, { format: TemplateFormat; html: string; blocks: unknown[] }> = {};
    for (const row of rows) {
      const blocks = Array.isArray(row.blocks) ? row.blocks : [];
      const entry = {
        format: row.format,
        html: row.html ? sanitizeThemeHtml(row.html) : '',
        blocks:
          row.format === 'blocks' && this.dynamicBlocks
            ? await this.dynamicBlocks.expand(blocks, {}, { preservePostContext: true })
            : blocks,
      };
      if (row.kind === 'part') parts[row.name] = entry;
      else templates[row.name] = entry;
    }
    // get_header/get_footer/get_sidebar + get_template_part equivalents:
    // this endpoint is part resolution for the public renderer. A part
    // counts when the theme declares it, it is built in, or an override
    // exists for it. (Template-v1 themes resolve parts through
    // InstalledThemesService.readTemplate, which emits the same hooks.)
    const partNames = [
      ...new Set([...SITE_EDITOR_PARTS, ...theme.templateParts, ...Object.keys(parts)]),
    ].filter(
      (part) =>
        theme.builtIn || theme.templateParts.includes(part) || part in parts,
    );
    for (const part of partNames) {
      if ((SITE_EDITOR_PARTS as readonly string[]).includes(part)) {
        await this.hooks.doAction(`theme.${part}`, { themeId: theme.id, template: part });
      }
      await this.hooks.doAction('theme.template_part', {
        slug: part,
        name: null,
        themeId: theme.id,
      });
    }
    return { themeId: theme.id, engine: theme.engine, templates, parts };
  }

  /**
   * Inactive-theme preview gate (capability enforced by the controller
   * guard). Preview is stateless (?theme= per request, verified by web
   * middleware), so start_previewing_theme fires per previewed request.
   * The explicit preview-stop endpoint below is the exit surface for
   * the stop_previewing_theme counterpart.
   */
  async previewCheck(requestedTheme: string | undefined, userId: string) {
    const info = this.themeInfo(requestedTheme || 'default');
    await this.hooks.doAction('theme.preview_started', { themeId: info.id, userId });
    return { ok: true, theme: info.id, engine: info.engine };
  }

  /** End an inactive-theme preview session (stop_previewing_theme). */
  async previewStop(requestedTheme: string | undefined, userId: string) {
    const info = this.themeInfo(requestedTheme || 'default');
    await this.hooks.doAction('theme.preview_stopped', { themeId: info.id, userId });
    return { ok: true, theme: info.id };
  }

  /** Override HTML for readTemplate (template-v1), or null. */
  async overrideHtml(themeId: string, name: string): Promise<string | null> {
    if (!isTemplateName(name)) return null;
    try {
      const row = await this.db.one<{ html: string | null }>(
        `SELECT html FROM template_overrides
         WHERE "siteId" = $1 AND "themeId" = $2 AND format = 'html' AND name = $3
         ORDER BY kind ASC LIMIT 1`,
        [currentSiteId(), themeId, name],
      );
      return row?.html ? sanitizeThemeHtml(row.html) : null;
    } catch (error) {
      if (isUndefinedTable(error)) return null;
      throw error;
    }
  }

  private assertKindName(kind: unknown, name: unknown) {
    if (!isTemplateKind(kind)) throw new BadRequestException('kind must be template or part');
    if (!isTemplateName(name)) throw new BadRequestException('Invalid template name');
    return { safeKind: kind, safeName: name };
  }

  private async overridesFor(themeId: string): Promise<OverrideRow[]> {
    try {
      return await this.db.query<OverrideRow>(
        `SELECT id, "themeId", kind, name, format, html, blocks, "updatedBy", "createdAt", "updatedAt"
         FROM template_overrides WHERE "siteId" = $1 AND "themeId" = $2
         ORDER BY kind, name LIMIT 200`,
        [currentSiteId(), themeId],
      );
    } catch (error) {
      if (isUndefinedTable(error)) return [];
      throw error;
    }
  }

  private async overrideRow(
    themeId: string,
    kind: TemplateKind,
    name: string,
  ): Promise<OverrideRow | null> {
    try {
      return await this.db.one<OverrideRow>(
        `SELECT id, "themeId", kind, name, format, html, blocks, "updatedBy", "createdAt", "updatedAt"
         FROM template_overrides
         WHERE "siteId" = $1 AND "themeId" = $2 AND kind = $3 AND name = $4`,
        [currentSiteId(), themeId, kind, name],
      );
    } catch (error) {
      if (isUndefinedTable(error)) return null;
      throw error;
    }
  }

  private async revisions(overrideId: string) {
    return this.db.query(
      `SELECT id, format, "authorId", "createdAt"
       FROM template_override_revisions WHERE "overrideId" = $1
       ORDER BY "createdAt" DESC LIMIT ${MAX_REVISIONS}`,
      [overrideId],
    );
  }
}
