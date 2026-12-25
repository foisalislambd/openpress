import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { isUndefinedTable, isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { PRIMARY_SITE_ID, currentSiteId } from './site-context';
import { AuditService } from '../platform/audit.service';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';

const SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;
const OPTION_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export type SiteRow = {
  id: string;
  name: string;
  slug: string;
  domain: string;
  path: string;
  status: string;
};

@Injectable()
export class SitesService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private audit: AuditService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  async list() {
    try {
      return await this.db.query<SiteRow>(
        `SELECT id, name, slug, domain, path, status FROM sites ORDER BY "createdAt" ASC`,
      );
    } catch (error) {
      if (isUndefinedTable(error)) return [primaryFallback()];
      throw error;
    }
  }

  async listForUser(userId: string, network: boolean) {
    if (network) return this.list();
    try {
      return await this.db.query<SiteRow>(
        `SELECT s.id, s.name, s.slug, s.domain, s.path, s.status
         FROM sites s
         JOIN site_users su ON su."siteId" = s.id
         WHERE su."userId" = $1 AND s.status = 'public'
         ORDER BY s."createdAt" ASC`,
        [userId],
      );
    } catch (error) {
      if (isUndefinedTable(error)) return [primaryFallback()];
      throw error;
    }
  }

  async resolve(input: { slug?: string; host?: string }) {
    const sites = await this.list();
    const slug = input.slug?.trim().toLowerCase();
    if (slug) {
      const match = sites.find((site) => site.slug === slug && site.status === 'public');
      if (match) return match.id;
    }
    const host = hostname(input.host);
    if (host) {
      const match = sites.find((site) => site.domain === host && site.status === 'public');
      if (match) return match.id;
    }
    return sites.find((site) => site.id === PRIMARY_SITE_ID)?.id ?? sites[0]?.id ?? PRIMARY_SITE_ID;
  }

  async create(input: { name: string; slug: string; domain?: string }, actorId?: string) {
    const name = input.name.trim().slice(0, 80);
    const slug = input.slug.trim().toLowerCase();
    const domain = hostname(input.domain) ?? '';
    const flag = await this.db.one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['allowNewSites']).catch(() => null);
    if (flag?.value === false) throw new BadRequestException('The network does not allow new sites');
    if (!name) throw new BadRequestException('Site name is required');
    if (!SLUG.test(slug) || slug === 'primary') throw new BadRequestException('Invalid site slug');
    try {
      const site = await this.db.one<SiteRow>(
        `INSERT INTO sites (id, name, slug, domain, path)
         VALUES ($1, $2, $3, $4, '/')
         RETURNING id, name, slug, domain, path, status`,
        [newId(), name, slug, domain],
      );
      if (actorId && site) await this.audit.record('site.created', { siteId: site.id, slug }, actorId);
      if (site) {
        await this.hooks.doAction('site.created', {
          siteId: site.id,
          slug,
          ...(actorId ? { adminId: actorId } : {}),
        });
      }
      return site;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('A site with that slug already exists');
      throw error;
    }
  }

  async update(id: string, input: { name?: string; domain?: string; status?: string }, actorId?: string) {
    if (
      input.status &&
      input.status !== 'public' &&
      input.status !== 'archived' &&
      input.status !== 'spam'
    ) {
      throw new BadRequestException('Invalid site status');
    }
    if (id === PRIMARY_SITE_ID && input.status && input.status !== 'public') {
      throw new BadRequestException('The primary site stays public');
    }
    const previous =
      input.status !== undefined
        ? await this.db.one<{ status: string }>('SELECT status FROM sites WHERE id = $1', [id])
        : null;
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.name !== undefined) add('name', input.name.trim().slice(0, 80));
    if (input.domain !== undefined) add('domain', hostname(input.domain) ?? '');
    if (input.status !== undefined) add('status', input.status);
    if (!sets.length) throw new BadRequestException('Nothing to update');
    params.push(id);
    const row = await this.db.one<SiteRow>(
      `UPDATE sites SET ${sets.join(', ')} WHERE id = $${params.length}
       RETURNING id, name, slug, domain, path, status`,
      params,
    );
    if (!row) throw new NotFoundException('Site not found');
    if (actorId) await this.audit.record('site.updated', { siteId: id, changed: Object.keys(input) }, actorId);
    if (input.status !== undefined && previous && previous.status !== row.status) {
      if (previous.status === 'archived' || row.status === 'archived') {
        await this.hooks.doAction('site.archived', {
          siteId: id,
          archived: row.status === 'archived',
        });
      }
      if (previous.status === 'spam' || row.status === 'spam') {
        await this.hooks.doAction('site.spam_flagged', {
          siteId: id,
          spam: row.status === 'spam',
        });
      }
    }
    return row;
  }

  async options() {
    const siteId = currentSiteId();
    const rows = await this.db.query<{ key: string; value: unknown }>(
      'SELECT key, value FROM site_options WHERE "siteId" = $1 ORDER BY key',
      [siteId],
    );
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  async setOption(key: string, value: unknown, actorId?: string) {
    if (!OPTION_KEY.test(key)) throw new BadRequestException('Invalid option key');
    await this.db.query(
      `INSERT INTO site_options ("siteId", key, value) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value`,
      [currentSiteId(), key, JSON.stringify(value ?? null)],
    );
    if (actorId) {
      await this.audit.record('site.option_updated', { siteId: currentSiteId(), key }, actorId);
    }
    return { key, value };
  }

  async remove(id: string, actorId?: string) {
    if (id === PRIMARY_SITE_ID) throw new BadRequestException('The primary site cannot be deleted');
    const site = await this.db.one('SELECT id FROM sites WHERE id = $1', [id]);
    if (!site) throw new NotFoundException('Site not found');
    await this.db.tx(async (sql) => {
      await sql.query('DELETE FROM contents WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM categories WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM tags WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM terms WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM media WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM nav_menus WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM widget_instances WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM rewrite_rules WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM menu_locations WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM transients WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM user_capabilities WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM site_options WHERE "siteId" = $1', [id]);
      await sql.query('DELETE FROM sites WHERE id = $1', [id]);
    });
    if (actorId) await this.audit.record('site.deleted', { siteId: id }, actorId);
    await this.hooks.doAction('site.deleted', { siteId: id });
    return { id, deleted: true };
  }
}

function primaryFallback(): SiteRow {
  return { id: PRIMARY_SITE_ID, name: 'Primary', slug: 'primary', domain: '', path: '/', status: 'public' };
}

function hostname(value: string | undefined) {
  if (!value) return '';
  const host = value.split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
  if (!host || host.length > 253 || /[^a-z0-9.-]/.test(host)) return '';
  return host;
}
