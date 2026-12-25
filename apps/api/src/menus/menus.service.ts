import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Db, DbService } from '../db/db.service';
import { isUndefinedTable } from '../db/errors';
import { newId } from '../db/ids';
import { FlatMenuItem, menuParentError, nestMenuItems, safeMenuUrl } from './menu-tree';
import { currentSiteId } from '../sites/site-context';
import { findUniqueSlug, slugBase } from '../db/slug';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { filterMenuItems } from './menu-hooks';

@Injectable()
export class MenusService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  async list() {
    const menus = await this.db.query<{ id: string; name: string; slug: string }>(
      'SELECT id, name, slug FROM nav_menus WHERE "siteId" = $1 ORDER BY name ASC',
      [currentSiteId()],
    );
    const items = await this.db.query<FlatMenuItem & { menuId: string }>(
      `SELECT i.id, i."menuId", i."parentId", i.position, i.title, i.url, i.type, i."objectId", i.target
       FROM nav_menu_items i
       JOIN nav_menus m ON m.id = i."menuId"
       WHERE m."siteId" = $1
       ORDER BY i.position ASC, i.title ASC
       LIMIT 2000`,
      [currentSiteId()],
    );
    const locations = await this.locations();
    return {
      menus: menus.map((menu) => ({
        ...menu,
        items: nestMenuItems(items.filter((item) => item.menuId === menu.id).map(stripMenu)),
      })),
      locations,
    };
  }

  async create(name: string) {
    const label = name.trim().slice(0, 80);
    if (!label) throw new BadRequestException('Menu name is required');
    const slug = await this.uniqueSlug(label);
    const id = newId();
    await this.db.query('INSERT INTO nav_menus (id, name, slug, "siteId") VALUES ($1, $2, $3, $4)', [id, label, slug, currentSiteId()]);
    await this.syncSettings();
    return this.one(id);
  }

  async rename(id: string, name: string) {
    const label = name.trim().slice(0, 80);
    if (!label) throw new BadRequestException('Menu name is required');
    const updated = await this.db.one('UPDATE nav_menus SET name = $2 WHERE id = $1 AND "siteId" = $3 RETURNING id', [id, label, currentSiteId()]);
    if (!updated) throw new NotFoundException('Menu not found');
    await this.syncSettings();
    return this.one(id);
  }

  async remove(id: string) {
    const removed = await this.db.one('DELETE FROM nav_menus WHERE id = $1 AND "siteId" = $2 RETURNING id', [id, currentSiteId()]);
    if (!removed) throw new NotFoundException('Menu not found');
    await this.hooks.doAction('menu.deleted', { id });
    await this.syncSettings();
    return removed;
  }

  async addItem(menuId: string, input: { title: string; url: string; parentId?: string | null; type?: string; objectId?: string | null }) {
    const menu = await this.db.one('SELECT id FROM nav_menus WHERE id = $1 AND "siteId" = $2', [menuId, currentSiteId()]);
    if (!menu) throw new NotFoundException('Menu not found');
    const url = safeMenuUrl(input.url);
    if (!url) throw new BadRequestException('Menu URLs must be a site path or an http(s) link');
    const title = input.title.trim().slice(0, 120);
    if (!title) throw new BadRequestException('Menu item title is required');
    const parentId = input.parentId || null;
    if (parentId) {
      const parent = await this.db.one<{ id: string }>(
        'SELECT id FROM nav_menu_items WHERE id = $1 AND "menuId" = $2',
        [parentId, menuId],
      );
      if (!parent) throw new BadRequestException('Parent item was not found');
    }
    const type = ['custom', 'post', 'page', 'category', 'tag'].includes(input.type ?? '') ? input.type! : 'custom';
    const position = await this.db.one<{ max: number }>(
      'SELECT COALESCE(max(position), -1)::int AS max FROM nav_menu_items WHERE "menuId" = $1 AND "parentId" IS NOT DISTINCT FROM $2',
      [menuId, parentId],
    );
    const id = newId();
    await this.db.query(
      `INSERT INTO nav_menu_items (id, "menuId", "parentId", position, title, url, type, "objectId")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, menuId, parentId, (position?.max ?? -1) + 1, title, url, type, input.objectId || null],
    );
    await this.hooks.doAction('menu.item_saved', { menuId, itemId: id });
    await this.syncSettings();
    return { id };
  }

  async reorder(menuId: string, order: { id: string; parentId?: string | null }[]) {
    const menu = await this.db.one('SELECT id FROM nav_menus WHERE id = $1 AND "siteId" = $2', [menuId, currentSiteId()]);
    if (!menu) throw new NotFoundException('Menu not found');
    const rows = await this.db.query<{ id: string }>('SELECT id FROM nav_menu_items WHERE "menuId" = $1', [menuId]);
    const known = new Set(rows.map((row) => row.id));
    if (
      order.length !== known.size ||
      new Set(order.map((item) => item.id)).size !== order.length ||
      order.some((item) => !known.has(item.id))
    ) {
      throw new BadRequestException('Menu order must list every item once');
    }
    const next = order.map((item) => ({ id: item.id, parentId: item.parentId || null }));
    for (const item of next) {
      const error = menuParentError(next, item.id, item.parentId);
      if (error) throw new BadRequestException(error);
    }
    await this.db.tx(async (sql) => {
      for (const [index, item] of next.entries()) {
        await sql.query(
          'UPDATE nav_menu_items SET "parentId" = $2, position = $3 WHERE id = $1 AND "menuId" = $4',
          [item.id, item.parentId, index, menuId],
        );
      }
    });
    await this.hooks.doAction('menu.item_saved', {
      menuId,
      itemId: null,
      itemIds: next.map((item) => item.id),
    });
    await this.syncSettings();
    return this.one(menuId);
  }

  async updateItem(id: string, input: { title?: string; url?: string; parentId?: string | null; position?: number }) {
    const current = await this.db.one<FlatMenuItem & { menuId: string }>(
      `SELECT i.id, i."menuId", i."parentId", i.position, i.title, i.url, i.type, i."objectId", i.target
       FROM nav_menu_items i JOIN nav_menus m ON m.id = i."menuId"
       WHERE i.id = $1 AND m."siteId" = $2`,
      [id, currentSiteId()],
    );
    if (!current) throw new NotFoundException('Menu item not found');
    const parentId = input.parentId === undefined ? current.parentId : input.parentId || null;
    const siblings = await this.db.query<{ id: string; parentId: string | null }>(
      'SELECT id, "parentId" FROM nav_menu_items WHERE "menuId" = $1',
      [current.menuId],
    );
    const cycle = menuParentError(siblings, id, parentId);
    if (cycle) throw new BadRequestException(cycle);
    const url = input.url === undefined ? current.url : safeMenuUrl(input.url);
    if (!url) throw new BadRequestException('Menu URLs must be a site path or an http(s) link');
    const title = input.title === undefined ? current.title : input.title.trim().slice(0, 120);
    if (!title) throw new BadRequestException('Menu item title is required');
    await this.db.query(
      `UPDATE nav_menu_items SET title = $2, url = $3, "parentId" = $4, position = $5 WHERE id = $1`,
      [id, title, url, parentId, input.position ?? current.position],
    );
    await this.hooks.doAction('menu.item_saved', { menuId: current.menuId, itemId: id });
    await this.syncSettings();
    return { id };
  }

  async removeItem(id: string) {
    const removed = await this.db.one(
      `DELETE FROM nav_menu_items WHERE id = $1
         AND "menuId" IN (SELECT id FROM nav_menus WHERE "siteId" = $2) RETURNING id`,
      [id, currentSiteId()],
    );
    if (!removed) throw new NotFoundException('Menu item not found');
    await this.hooks.doAction('menu.deleted', { itemId: id });
    await this.syncSettings();
    return removed;
  }

  async setLocations(locations: Record<string, string | null | undefined>) {
    for (const [location, raw] of Object.entries(locations)) {
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(location) || raw === undefined) continue;
      const menuId = raw || null;
      if (menuId) {
        const menu = await this.db.one('SELECT id FROM nav_menus WHERE id = $1 AND "siteId" = $2', [
          menuId,
          currentSiteId(),
        ]);
        if (!menu) throw new BadRequestException('Menu was not found');
      }
      await this.db.query(
        `INSERT INTO menu_locations ("siteId", location, "menuId") VALUES ($1, $2, $3)
         ON CONFLICT ("siteId", location) DO UPDATE SET "menuId" = EXCLUDED."menuId"`,
        [currentSiteId(), location, menuId],
      );
    }
    await this.syncSettings();
    return this.locations();
  }

  async importSettings(menus: unknown, locations: unknown) {
    if (!Array.isArray(menus)) return;
    await this.db.tx(async (sql) => {
      await sql.query(
        `DELETE FROM nav_menu_items WHERE "menuId" IN (SELECT id FROM nav_menus WHERE "siteId" = $1)`,
        [currentSiteId()],
      );
      await sql.query('DELETE FROM nav_menus WHERE "siteId" = $1', [currentSiteId()]);
      const ids = new Map<string, string>();
      const slugs = new Set<string>();
      for (const menu of menus) {
        if (!menu || typeof menu !== 'object') continue;
        const name = String((menu as { name?: string }).name ?? '').trim().slice(0, 80);
        if (!name) continue;
        const id = newId();
        const slug = slugBase(name, 'menu');
        let unique = slug;
        let n = 1;
        while (slugs.has(unique)) {
          n += 1;
          unique = `${slug}-${n}`;
        }
        slugs.add(unique);
        ids.set(name, id);
        await sql.query('INSERT INTO nav_menus (id, name, slug, "siteId") VALUES ($1, $2, $3, $4)', [id, name, unique, currentSiteId()]);
        const items = (menu as { items?: unknown }).items;
        if (Array.isArray(items)) await insertTree(sql, id, items, null);
      }
      const map = locations && typeof locations === 'object' ? (locations as Record<string, unknown>) : {};
      for (const location of ['primary', 'footer']) {
        const name = typeof map[location] === 'string' ? map[location] : '';
        await sql.query(
          `INSERT INTO menu_locations ("siteId", location, "menuId") VALUES ($1, $2, $3)
           ON CONFLICT ("siteId", location) DO UPDATE SET "menuId" = EXCLUDED."menuId"`,
          [currentSiteId(), location, name ? ids.get(String(name)) ?? null : null],
        );
      }
    });
  }

  async overlay(current: Record<string, unknown>) {
    let count: { count: number } | null;
    try {
      count = await this.db.one<{ count: number }>('SELECT count(*)::int AS count FROM nav_menus WHERE "siteId" = $1', [currentSiteId()]);
    } catch (error) {
      if (isUndefinedTable(error)) return current;
      throw error;
    }
    if (!count?.count) return current;
    const listed = await this.list();
    const byId = new Map(listed.menus.map((menu) => [menu.id, menu.name]));
    const menus = await Promise.all(
      listed.menus.map(async (menu) => {
        const location =
          Object.entries(listed.locations).find(([, menuId]) => menuId === menu.id)?.[0] ?? null;
        const items = await filterMenuItems(this.hooks, menu.items, {
          menu: { id: menu.id, name: menu.name, slug: menu.slug },
          location,
        });
        return { name: menu.name, items: flatten(items) };
      }),
    );
    return {
      ...current,
      menus,
      menuLocations: locationNames(listed.locations, byId),
    };
  }

  private async locations() {
    const rows = await this.db.query<{ location: string; menuId: string | null }>(
      'SELECT location, "menuId" FROM menu_locations WHERE "siteId" = $1',
      [currentSiteId()],
    );
    const locations: Record<string, string | null> = { primary: null, footer: null };
    for (const row of rows) locations[row.location] = row.menuId;
    return locations;
  }

  private async one(id: string) {
    const listed = await this.list();
    const menu = listed.menus.find((item) => item.id === id);
    if (!menu) throw new NotFoundException('Menu not found');
    return menu;
  }

  private async uniqueSlug(name: string) {
    return findUniqueSlug(name, 'menu', async (slug) =>
      Boolean(await this.db.one('SELECT id FROM nav_menus WHERE slug = $1 AND "siteId" = $2', [slug, currentSiteId()])),
    );
  }

  private async syncSettings() {
    const listed = await this.list();
    const byId = new Map(listed.menus.map((menu) => [menu.id, menu.name]));
    const menus = listed.menus.map((menu) => ({ name: menu.name, items: flatten(menu.items) }));
    const menuLocations = locationNames(listed.locations, byId);
    await this.writeSetting('menus', menus);
    await this.writeSetting('menuLocations', menuLocations);
    await this.hooks.doAction('menu.saved', { menus: listed.menus.map((menu) => menu.id) });
  }

  private async writeSetting(key: string, value: unknown) {
    await this.db.query(
      `INSERT INTO site_options ("siteId", key, value, autoload)
       VALUES ($1, $2, $3::jsonb, true)
       ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value`,
      [currentSiteId(), key, JSON.stringify(value)],
    ).catch(() => undefined);
    if (currentSiteId() === 'site_main') {
      await this.db.query(
        `INSERT INTO settings (key, value, autoload, "updatedAt")
         VALUES ($1, $2::jsonb, true, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
        [key, JSON.stringify(value)],
      );
    }
  }
}

async function insertTree(sql: Db, menuId: string, items: unknown[], parentId: string | null, depth = 0) {
  if (depth > 10) return;
  let position = 0;
  for (const raw of items.slice(0, 500)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as { label?: string; title?: string; url?: string; children?: unknown[] };
    const title = String(record.title || record.label || '').trim().slice(0, 120);
    const url = safeMenuUrl(String(record.url || '/')) || '/';
    if (!title) continue;
    const id = newId();
    await sql.query(
      `INSERT INTO nav_menu_items (id, "menuId", "parentId", position, title, url, type)
       VALUES ($1, $2, $3, $4, $5, $6, 'custom')`,
      [id, menuId, parentId, position, title, url],
    );
    position += 1;
    if (Array.isArray(record.children)) await insertTree(sql, menuId, record.children.slice(0, 200), id, depth + 1);
  }
}

function locationNames(locations: Record<string, string | null>, byId: Map<string, string>) {
  return Object.fromEntries(Object.entries(locations).map(([location, id]) => [location, id ? byId.get(id) ?? '' : '']));
}

function stripMenu(item: FlatMenuItem & { menuId?: string }): FlatMenuItem {
  return {
    id: item.id,
    parentId: item.parentId,
    position: item.position,
    title: item.title,
    url: item.url,
    type: item.type,
    objectId: item.objectId,
    target: item.target,
  };
}

type Flattenable = {
  title: string;
  url: string;
  linkAttrs?: Record<string, string>;
  children?: Flattenable[];
};

function flatten(items: Flattenable[]): unknown[] {
  return items.map((item) => {
    const { href, ...linkAttrs } = item.linkAttrs ?? {};
    return {
      label: item.title,
      url: href ?? item.url,
      ...(Object.keys(linkAttrs).length ? { linkAttrs } : {}),
      children: item.children?.length ? flatten(item.children) : undefined,
    };
  });
}
