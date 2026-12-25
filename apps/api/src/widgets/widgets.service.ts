import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { newId } from '../db/ids';
import { ExtensionRegistry } from '../extensions/extension-registry';
import { CORE_WIDGETS, coreWidgetView, isCoreWidget, sanitizeWidgetSettings, widgetPlainText, WidgetView } from './widget-render';
import { currentSiteId } from '../sites/site-context';
import { validateBlocks } from '../blocks/block-document';
import { blocksToHtml } from '../cms/publishing';
import { effectiveBase } from '../settings/permalink-bases';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { kses } from '../html/kses';

@Injectable()
export class WidgetsService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private registry: ExtensionRegistry,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  types() {
    return [
      ...CORE_WIDGETS.map((widget) => ({ type: widget.type, title: widget.title, source: 'core' })),
      ...this.registry.widgetTypes().map((widget) => ({ type: widget.type, title: widget.name, source: widget.pluginId })),
    ];
  }

  async list() {
    const rows = await this.instances();
    const areas: Record<string, typeof rows> = { sidebar: [], footer: [] };
    for (const row of rows) (areas[row.area] ??= []).push(row);
    return { types: this.types(), areas };
  }

  async create(input: { area: string; type: string; title?: string; text?: string; blocks?: unknown[] }) {
    const area = areaOf(input.area);
    this.assertType(input.type);
    // Areas are implicit: sidebar/footer always exist, any other area is
    // "registered" by its first widget instance on this site.
    const areaKnown =
      area === 'sidebar' ||
      area === 'footer' ||
      Boolean(
        await this.db.one('SELECT id FROM widget_instances WHERE area = $1 AND "siteId" = $2 LIMIT 1', [
          area,
          currentSiteId(),
        ]),
      );
    const position = await this.db.one<{ max: number }>(
      'SELECT COALESCE(max(position), -1)::int AS max FROM widget_instances WHERE area = $1 AND "siteId" = $2',
      [area, currentSiteId()],
    );
    const id = newId();
    const settings = sanitizeWidgetSettings(input.type, { title: input.title ?? '', text: input.text ?? '', blocks: this.validatedBlocks(input.type, input.blocks) });
    await this.db.query(
      `INSERT INTO widget_instances (id, area, type, position, settings, "siteId") VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [id, area, input.type, (position?.max ?? -1) + 1, JSON.stringify(settings), currentSiteId()],
    );
    if (!areaKnown) await this.hooks.doAction('widget_area.registered', { id: area, name: area });
    await this.syncSettings();
    return { id };
  }

  async update(id: string, input: { title?: string; text?: string; blocks?: unknown[]; position?: number; area?: string }) {
    const current = await this.db.one<{ id: string; type: string; settings: Record<string, unknown>; area: string; position: number }>(
      'SELECT id, type, settings, area, position FROM widget_instances WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
    if (!current) throw new NotFoundException('Widget not found');
    const settings = sanitizeWidgetSettings(current.type, {
      ...current.settings,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.blocks !== undefined
        ? { blocks: this.validatedBlocks(current.type, input.blocks) }
        : {}),
    });
    const area = input.area ? areaOf(input.area) : current.area;
    await this.db.query(
      `UPDATE widget_instances SET settings = $2::jsonb, position = $3, area = $4 WHERE id = $1 AND "siteId" = $5`,
      [id, JSON.stringify(settings), input.position ?? current.position, area, currentSiteId()],
    );
    await this.syncSettings();
    return { id };
  }

  async remove(id: string) {
    const removed = await this.db.one('DELETE FROM widget_instances WHERE id = $1 AND "siteId" = $2 RETURNING id', [id, currentSiteId()]);
    if (!removed) throw new NotFoundException('Widget not found');
    await this.syncSettings();
    return removed;
  }

  async renderPublic() {
    const rows = await this.instances().catch((error) => {
      if (isUndefinedTable(error)) return [];
      throw error;
    });
    const source = rows.length ? rows : await this.legacyRows();
    const posts = await this.db.query<{ title: string; slug: string }>(
      `SELECT title, slug FROM contents
       WHERE status = 'PUBLISHED' AND visibility = 'PUBLIC' AND type = 'POST' AND "postType" = 'post' AND "siteId" = $1
       ORDER BY "publishedAt" DESC NULLS LAST LIMIT 5`,
      [currentSiteId()],
    );
    const categories = await this.db.query<{ name: string; slug: string }>(
      'SELECT name, slug FROM categories WHERE "siteId" = $1 ORDER BY name ASC LIMIT 20',
      [currentSiteId()],
    );
    const categoryBase = await this.categoryBase();
    const render = async (area: string) => {
      const views: WidgetView[] = [];
      for (const row of source.filter((item) => item.area === area)) {
        const core = coreWidgetView(row, {
          posts,
          categories,
          categoryBase,
          blocksHtml: row.type === 'blocks' ? blocksToHtml(row.settings.blocks ?? []) : undefined,
        });
        let view: WidgetView;
        if (core) {
          view = core;
        } else {
          const html = await this.registry.renderWidgets([
            { type: row.type, title: String(row.settings.title ?? ''), text: String(row.settings.text ?? '') },
          ]);
          view = {
            id: row.id,
            type: row.type,
            title: String(row.settings.title ?? ''),
            text: html[0] ?? String(row.settings.text ?? ''),
          };
        }
        views.push(await this.filterWidgetView(view, row, area));
      }
      return views;
    };
    const names = [...new Set(['sidebar', 'footer', ...source.map((row) => row.area)])];
    let areas: Record<string, WidgetView[]> = {};
    for (const name of names) areas[name] = await render(name);
    areas = await this.filterWidgetAreas(areas);
    const widgets: Record<string, string[]> = {};
    for (const [name, views] of Object.entries(areas)) widgets[name] = views.map(widgetPlainText);
    return { areas, widgets };
  }

  async importSettings(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    await this.db.tx(async (sql) => {
      await sql.query('DELETE FROM widget_instances WHERE "siteId" = $1', [currentSiteId()]);
      const used = new Set<string>();
      for (const [area, raw] of Object.entries(record)) {
        if (!/^[a-z][a-z0-9-]{0,30}$/.test(area) || !Array.isArray(raw)) continue;
        let position = 0;
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const row = item as { id?: string; type?: string; title?: string; text?: string; blocks?: unknown[] };
          const type = String(row.type ?? 'text');
          if (!isCoreWidget(type) && !type.includes('/')) continue;
          let id = typeof row.id === 'string' && /^[0-9a-f-]{36}$/i.test(row.id) ? row.id : newId();
          if (used.has(id)) id = newId();
          used.add(id);
          await sql.query(
            `INSERT INTO widget_instances (id, area, type, position, settings, "siteId") VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [id, area, type, position, JSON.stringify(sanitizeWidgetSettings(type, { title: row.title ?? '', text: row.text ?? '', blocks: this.validatedBlocks(type, row.blocks, true) })), currentSiteId()],
          );
          position += 1;
        }
      }
    });
  }

  async overlay(current: Record<string, unknown>) {
    try {
      const count = await this.db.one<{ count: number }>(
        'SELECT count(*)::int AS count FROM widget_instances WHERE "siteId" = $1',
        [currentSiteId()],
      );
      if (!count?.count) return current;
      const listed = await this.list();
      return { ...current, widgets: await this.filterWidgetAreas(project(listed.areas)) };
    } catch (error) {
      if (isUndefinedTable(error)) return current;
      throw error;
    }
  }

  /**
   * widget.params / widget_title / widget.content for one rendered widget.
   * Block widgets filter their block list (re-validated, then rendered);
   * other widgets with HTML text filter the HTML, which is kses-sanitized
   * after the filter. Search/recent-posts/categories views have no HTML
   * body, so widget.content does not apply to them.
   */
  private async filterWidgetView(
    view: WidgetView,
    row: { id: string; type: string; settings: Record<string, unknown> },
    area: string,
  ): Promise<WidgetView> {
    const widget = { id: row.id, type: row.type, area, title: view.title };
    const params = validateWidgetParams(
      await this.hooks.applyFilters('widget.params', {}, { area, widget }),
    );
    const titled = await this.hooks.applyFilters('widget_title', view.title, { widget });
    const title = typeof titled === 'string' ? titled.trim().slice(0, 200) : view.title;
    let text = view.text;
    if (row.type === 'blocks') {
      const blocks = await this.hooks.applyFilters(
        'widget.content',
        structuredClone(Array.isArray(row.settings.blocks) ? row.settings.blocks : []),
        { widget, html: view.text ?? '' },
      );
      if (Array.isArray(blocks)) {
        const validated = validateBlocks(blocks.slice(0, 200));
        if (validated.ok) text = blocksToHtml(validated.blocks);
      }
    } else if (typeof view.text === 'string') {
      const html = await this.hooks.applyFilters('widget.content', view.text, { widget });
      if (typeof html === 'string') text = kses(html.slice(0, 50_000));
    }
    return {
      ...view,
      title,
      ...(text !== undefined ? { text } : {}),
      ...(Object.keys(params).length ? { params } : {}),
    };
  }

  /**
   * widget_areas may only subset/reorder the existing areas and the
   * widgets inside them (intersected by area name / widget id against the
   * originals, which are what gets returned): a plugin cannot inject
   * areas or widgets. Non-object results are ignored.
   */
  private async filterWidgetAreas<T extends { id: string }>(
    areas: Record<string, T[]>,
  ): Promise<Record<string, T[]>> {
    const filtered: unknown = await this.hooks.applyFilters('widget_areas', structuredClone(areas), {});
    if (!filtered || typeof filtered !== 'object' || Array.isArray(filtered)) return areas;
    const out: Record<string, T[]> = {};
    for (const [area, raw] of Object.entries(filtered as Record<string, unknown>)) {
      const original = areas[area];
      if (!original || !Array.isArray(raw)) continue;
      const byId = new Map(original.map((item) => [item.id, item]));
      const seen = new Set<string>();
      const kept: T[] = [];
      for (const entry of raw.slice(0, original.length)) {
        const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
        if (typeof id !== 'string' || seen.has(id)) continue;
        const match = byId.get(id);
        if (!match) continue;
        seen.add(id);
        kept.push(match);
      }
      out[area] = kept;
    }
    return out;
  }

  /**
   * Block widgets store a validated block list. Invalid documents are
   * rejected on the widget endpoints; the settings-import path drops
   * them to an empty list instead of failing the whole save.
   */
  private validatedBlocks(type: string, blocks: unknown, lenient = false) {
    if (type !== 'blocks') return undefined;
    if (blocks === undefined) return [];
    const validated = validateBlocks(blocks);
    if (!validated.ok) {
      if (lenient) return [];
      throw new BadRequestException(validated.errors[0] ?? 'Invalid widget blocks');
    }
    return validated.blocks;
  }

  private async categoryBase() {
    const row = await this.db
      .one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['categoryBase'])
      .catch(() => null);
    return effectiveBase(row?.value, 'category');
  }

  private assertType(type: string) {
    if (isCoreWidget(type)) return;
    if (this.types().some((widget) => widget.type === type)) return;
    throw new BadRequestException('Unknown widget type');
  }

  private async instances() {
    return this.db.query<{ id: string; area: string; type: string; position: number; settings: Record<string, unknown> }>(
      'SELECT id, area, type, position, settings FROM widget_instances WHERE "siteId" = $1 ORDER BY position ASC LIMIT 200',
      [currentSiteId()],
    );
  }

  private async legacyRows() {
    // Legacy global settings belong to the primary site only; other sites
    // read their own site_options projection.
    const row =
      currentSiteId() === 'site_main'
        ? await this.db.one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['widgets'])
        : await this.db
            .one<{ value: unknown }>('SELECT value FROM site_options WHERE "siteId" = $1 AND key = $2', [
              currentSiteId(),
              'widgets',
            ])
            .catch(() => null);
    const value = (row?.value ?? {}) as { sidebar?: unknown[]; footer?: unknown[] };
    const map = (area: 'sidebar' | 'footer', items: unknown[] | undefined) =>
      (items ?? []).flatMap((item, index) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as { id?: string; type?: string; title?: string; text?: string; blocks?: unknown[] };
        return [{
          id: record.id || `${area}-${index}`,
          area,
          type: String(record.type ?? 'text'),
          position: index,
          settings: { title: record.title ?? '', text: record.text ?? '', blocks: Array.isArray(record.blocks) ? record.blocks : [] },
        }];
      });
    return [...map('sidebar', value.sidebar), ...map('footer', value.footer)];
  }

  private async syncSettings() {
    const listed = await this.list();
    const value = JSON.stringify(project(listed.areas));
    await this.db.query(
      `INSERT INTO site_options ("siteId", key, value, autoload)
       VALUES ($1, 'widgets', $2::jsonb, true)
       ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value`,
      [currentSiteId(), value],
    ).catch(() => undefined);
    if (currentSiteId() === 'site_main') {
      await this.db.query(
        `INSERT INTO settings (key, value, autoload, "updatedAt")
         VALUES ('widgets', $1::jsonb, true, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
        [value],
      );
    }
  }
}

function areaOf(value: string) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(value)) throw new BadRequestException('Widget area must be a lowercase id');
  return value;
}

function project(areas: Record<string, { id: string; type: string; settings: Record<string, unknown> }[]>) {
  const map = (items: { id: string; type: string; settings: Record<string, unknown> }[]) =>
    items.map((item) => ({
      id: item.id,
      type: item.type,
      title: String(item.settings.title ?? ''),
      text: String(item.settings.text ?? ''),
      ...(item.type === 'blocks'
        ? { blocks: Array.isArray(item.settings.blocks) ? item.settings.blocks : [] }
        : {}),
    }));
  const projected: Record<string, { id: string; type: string; title: string; text: string }[]> = {};
  for (const [area, items] of Object.entries(areas)) projected[area] = map(items);
  if (!projected.sidebar) projected.sidebar = [];
  if (!projected.footer) projected.footer = [];
  return projected;
}

const WIDGET_PARAM_NAMES = new Set(['beforeWidget', 'afterWidget', 'beforeTitle', 'afterTitle']);

/** Only wrapper params survive; values are kses-sanitized HTML, capped. */
function validateWidgetParams(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const params: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!WIDGET_PARAM_NAMES.has(name) || typeof raw !== 'string' || !raw.trim()) continue;
    params[name] = kses(raw.slice(0, 500));
  }
  return params;
}
