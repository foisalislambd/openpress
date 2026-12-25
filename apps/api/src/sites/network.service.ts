import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { CapabilitiesService } from '../auth/capabilities.service';
import { AuditService } from '../platform/audit.service';
import { hashPassword, hashResetToken } from '../auth/password';
import { MailService } from '../jobs/mail.service';
import { SitesService } from './sites.service';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { filterHookMail } from '../auth/user-hooks';

export type SignupMode = 'none' | 'site' | 'user' | 'both';

export interface NetworkSettings {
  networkTitle: string;
  allowNewSites: boolean;
  signupMode: SignupMode;
  networkAdminEmail: string;
  defaultTheme: string;
  defaultPlugins: string[];
  uploadLimitMb: number;
  welcomeEmailSubject: string;
  welcomeEmailBody: string;
  bannedEmailDomains: string[];
  reservedSlugs: string[];
}

const NETWORK_KEYS = [
  'networkTitle',
  'allowNewSites',
  'signupMode',
  'networkAdminEmail',
  'defaultTheme',
  'defaultPlugins',
  'uploadLimitMb',
  'welcomeEmailSubject',
  'welcomeEmailBody',
  'bannedEmailDomains',
  'reservedSlugs',
];
const SITE_SLUG = /^[a-z0-9][a-z0-9-]{2,40}$/;
const RESERVED_DEFAULT = ['admin', 'api', 'login', 'network', 'primary', 'signup', 'www'];
const GENERIC_SIGNUP =
  'If that email and site name can be registered, a confirmation link is on its way.';

@Injectable()
export class NetworkService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private caps: CapabilitiesService,
    private audit: AuditService,
    @Optional() private mail?: MailService,
    @Optional() private sites?: SitesService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  async settings(): Promise<NetworkSettings> {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
      [NETWORK_KEYS],
    );
    const map = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const allowNewSites = map.allowNewSites !== false;
    const mode = map.signupMode;
    return {
      networkTitle: typeof map.networkTitle === 'string' ? map.networkTitle : 'OpenPress Network',
      allowNewSites,
      signupMode:
        mode === 'none' || mode === 'site' || mode === 'user' || mode === 'both'
          ? mode
          : allowNewSites
            ? 'site'
            : 'none',
      networkAdminEmail: typeof map.networkAdminEmail === 'string' ? map.networkAdminEmail : '',
      defaultTheme: typeof map.defaultTheme === 'string' && map.defaultTheme ? map.defaultTheme : 'default',
      defaultPlugins: Array.isArray(map.defaultPlugins)
        ? map.defaultPlugins.filter((id): id is string => typeof id === 'string').slice(0, 50)
        : [],
      uploadLimitMb: Math.min(512, Math.max(1, Number(map.uploadLimitMb) || 25)),
      welcomeEmailSubject:
        typeof map.welcomeEmailSubject === 'string' && map.welcomeEmailSubject
          ? map.welcomeEmailSubject
          : 'Welcome to {{siteName}}',
      welcomeEmailBody:
        typeof map.welcomeEmailBody === 'string' && map.welcomeEmailBody
          ? map.welcomeEmailBody
          : 'Hi {{name}},\n\nYour site {{siteName}} is ready: {{siteUrl}}\nSign in with {{email}}.',
      bannedEmailDomains: Array.isArray(map.bannedEmailDomains)
        ? map.bannedEmailDomains.filter((d): d is string => typeof d === 'string').slice(0, 100)
        : [],
      reservedSlugs: Array.isArray(map.reservedSlugs)
        ? map.reservedSlugs.filter((d): d is string => typeof d === 'string').slice(0, 100)
        : RESERVED_DEFAULT,
    };
  }

  async saveSettings(input: Partial<NetworkSettings>, actorId?: string) {
    if (input.networkTitle !== undefined) {
      const title = input.networkTitle.trim().slice(0, 120);
      if (!title) throw new BadRequestException('Network title is required');
      await this.write('networkTitle', title);
    }
    if (input.allowNewSites !== undefined) await this.write('allowNewSites', input.allowNewSites);
    if (input.signupMode !== undefined) {
      if (!['none', 'site', 'user', 'both'].includes(input.signupMode)) {
        throw new BadRequestException('Invalid signup mode');
      }
      await this.write('signupMode', input.signupMode);
      await this.write('allowNewSites', input.signupMode === 'site' || input.signupMode === 'both');
    }
    if (input.networkAdminEmail !== undefined) {
      const email = input.networkAdminEmail.trim().toLowerCase().slice(0, 254);
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        throw new BadRequestException('Invalid network admin email');
      }
      await this.write('networkAdminEmail', email);
    }
    if (input.defaultTheme !== undefined) {
      const theme = input.defaultTheme.trim().slice(0, 64);
      if (!/^[a-z0-9][a-z0-9-_]{0,63}$/.test(theme)) throw new BadRequestException('Invalid default theme');
      await this.write('defaultTheme', theme);
    }
    if (input.defaultPlugins !== undefined) {
      const ids = [...new Set(input.defaultPlugins.map((id) => String(id).trim().toLowerCase()))]
        .filter((id) => /^[a-z0-9][a-z0-9-_]{0,63}$/.test(id))
        .slice(0, 50);
      await this.write('defaultPlugins', ids);
    }
    if (input.uploadLimitMb !== undefined) {
      const limit = Math.min(512, Math.max(1, Math.floor(Number(input.uploadLimitMb) || 0)));
      await this.write('uploadLimitMb', limit);
    }
    if (input.welcomeEmailSubject !== undefined) {
      await this.write('welcomeEmailSubject', input.welcomeEmailSubject.trim().slice(0, 200));
    }
    if (input.welcomeEmailBody !== undefined) {
      await this.write('welcomeEmailBody', input.welcomeEmailBody.slice(0, 4000));
    }
    if (input.bannedEmailDomains !== undefined) {
      const domains = [...new Set(input.bannedEmailDomains.map((d) => String(d).trim().toLowerCase()))]
        .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))
        .slice(0, 100);
      await this.write('bannedEmailDomains', domains);
    }
    if (input.reservedSlugs !== undefined) {
      const slugs = [...new Set(input.reservedSlugs.map((d) => String(d).trim().toLowerCase()))]
        .filter((d) => /^[a-z0-9][a-z0-9-]{0,40}$/.test(d))
        .slice(0, 100);
      await this.write('reservedSlugs', slugs);
    }
    if (actorId) {
      await this.audit.record('network.settings_updated', { keys: Object.keys(input) }, actorId);
    }
    return this.settings();
  }

  /**
   * Public site signup (wp-signup equivalent, our flow): the visitor
   * picks a site slug + account, gets a hashed single-use confirmation
   * link by email, and only then are the user + site + admin membership
   * created. Responses are enumeration-safe: the same generic message
   * whether the email/slug is taken, banned, or signup is closed
   * (closed signup is the one explicit case, since the form is hidden).
   */
  async signup(input: {
    email?: string;
    name?: string;
    password?: string;
    siteName?: string;
    siteSlug?: string;
  }) {
    const settings = await this.settings();
    if (settings.signupMode !== 'site' && settings.signupMode !== 'both') {
      throw new BadRequestException('Site signup is not open on this network');
    }
    const email = String(input.email ?? '').trim().toLowerCase().slice(0, 254);
    const name = String(input.name ?? '').trim().slice(0, 80) || email.split('@')[0] || 'Admin';
    const password = String(input.password ?? '');
    const siteName = String(input.siteName ?? '').trim().slice(0, 80);
    const siteSlug = String(input.siteSlug ?? '').trim().toLowerCase().slice(0, 41);
    const generic = { ok: true, message: GENERIC_SIGNUP };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 10 || !siteName) {
      throw new BadRequestException('Email, a password of 10+ characters, and a site name are required');
    }
    if (!SITE_SLUG.test(siteSlug) || settings.reservedSlugs.includes(siteSlug)) return generic;
    const domain = email.split('@')[1] ?? '';
    if (settings.bannedEmailDomains.includes(domain)) return generic;
    const [existingUser, existingSite, recent] = await Promise.all([
      this.db.one('SELECT id FROM users WHERE lower(email) = $1', [email]),
      this.db.one('SELECT id FROM sites WHERE slug = $1', [siteSlug]),
      this.db.one<{ count: number }>(
        `SELECT count(*)::int AS count FROM site_signups
         WHERE lower(email) = $1 AND "createdAt" > now() - interval '1 hour'`,
        [email],
      ).catch(() => ({ count: 0 })),
    ]);
    if (existingUser || existingSite || (recent?.count ?? 0) >= 3) return generic;
    const token = randomBytes(32).toString('hex');
    await this.db.query(
      `INSERT INTO site_signups
         (id, email, name, "siteName", "siteSlug", "passwordHash", "tokenHash", "expiresAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '48 hours')`,
      [newId(), email, name, siteName, siteSlug, await hashPassword(password), hashResetToken(token)],
    );
    const base = (process.env.WEB_ORIGIN || '').replace(/\/$/, '');
    const link = `${base}/signup/confirm?token=${token}`;
    await this.sendMail(
      email,
      `Confirm your ${siteName} site`,
      `Hi ${name},\n\nConfirm your new site "${siteName}" (${siteSlug}) within 48 hours:\n${link}\n\nIf you did not request this, ignore this email.`,
    );
    return generic;
  }

  async confirmSignup(tokenInput: string) {
    const token = String(tokenInput ?? '').trim();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new BadRequestException('Invalid confirmation link');
    const row = await this.db.one<{
      id: string;
      email: string;
      name: string;
      siteName: string;
      siteSlug: string;
      passwordHash: string;
      expiresAt: string;
      completedAt: string | null;
    }>('SELECT * FROM site_signups WHERE "tokenHash" = $1', [hashResetToken(token)]);
    if (!row || row.completedAt || Date.parse(row.expiresAt) < Date.now()) {
      throw new BadRequestException('This confirmation link is invalid or has expired');
    }
    const settings = await this.settings();
    const userId = newId();
    const siteId = newId();
    const userSlug = `${row.email.split('@')[0].replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'author'}-${userId.slice(0, 6)}`;
    try {
      await this.db.tx(async (sql) => {
        await sql.query(
          `INSERT INTO users (id, email, name, slug, "passwordHash", role, "networkAdmin", "emailVerifiedAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, 'ADMIN', false, now(), now())`,
          [userId, row.email, row.name, userSlug, row.passwordHash],
        );
        await sql.query(
          `INSERT INTO sites (id, name, slug, domain, path) VALUES ($1, $2, $3, '', '/')`,
          [siteId, row.siteName, row.siteSlug],
        );
        await sql.query(
          `INSERT INTO site_users ("siteId", "userId", role) VALUES ($1, $2, 'ADMIN')`,
          [siteId, userId],
        );
        await sql.query(
          `INSERT INTO site_options ("siteId", key, value) VALUES
             ($1, 'activeTheme', $2::jsonb), ($1, 'siteTitle', $3::jsonb)
           ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value`,
          [siteId, JSON.stringify(settings.defaultTheme), JSON.stringify(row.siteName)],
        );
        for (const pluginId of settings.defaultPlugins) {
          await sql.query(
            `INSERT INTO site_plugins ("siteId", "pluginId", enabled) VALUES ($1, $2, true)
             ON CONFLICT ("siteId", "pluginId") DO UPDATE SET enabled = true`,
            [siteId, pluginId],
          ).catch(() => undefined);
        }
        await sql.query(
          'UPDATE site_signups SET "completedAt" = now(), "siteId" = $2 WHERE id = $1',
          [row.id, siteId],
        );
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/unique|duplicate/i.test(message)) {
        throw new ConflictException('That email or site name was just taken; try signing up again');
      }
      throw error;
    }
    await this.audit.record('network.site_signup', { siteId, slug: row.siteSlug }, userId);
    await this.hooks.doAction('site.created', { siteId, slug: row.siteSlug, adminId: userId });
    await this.hooks.doAction('site.signup_finished', { siteId, userId });
    await this.hooks.doAction('user.activated', { userId, siteId });
    await this.hooks.doAction('user.added_to_site', { userId, siteId, role: 'ADMIN' });
    const fill = (template: string) =>
      template
        .replaceAll('{{siteName}}', row.siteName)
        .replaceAll('{{siteSlug}}', row.siteSlug)
        .replaceAll('{{siteUrl}}', `${(process.env.WEB_ORIGIN || '').replace(/\/$/, '')}/?site=${row.siteSlug}`)
        .replaceAll('{{name}}', row.name)
        .replaceAll('{{email}}', row.email);
    // user.welcome_email on the actual payload; recipient is pinned
    // to the new account address (see filterHookMail).
    const welcome = await filterHookMail(
      this.hooks,
      'user.welcome_email',
      {
        to: row.email,
        subject: fill(settings.welcomeEmailSubject),
        text: fill(settings.welcomeEmailBody),
      },
      { userId },
    );
    await this.sendMail(welcome.to, welcome.subject, welcome.text);
    if (settings.networkAdminEmail) {
      await this.sendMail(
        settings.networkAdminEmail,
        `New site: ${row.siteName}`,
        `${row.name} <${row.email}> created site "${row.siteName}" (${row.siteSlug}).`,
      );
    }
    return { ok: true, siteId, slug: row.siteSlug, siteName: row.siteName };
  }

  /**
   * Clone a site (template): copy site_options (settings incl. theme),
   * categories/tags/terms, menus + items + locations, widgets, plugin
   * matrix rows, and optionally published/draft content with category/
   * tag links remapped. Media rows are not copied (files are shared
   * uploads; content keeps its media URLs). Network-admin only.
   */
  async cloneSite(
    sourceId: string,
    input: { name?: string; slug?: string; includeContent?: boolean },
    actorId: string,
  ) {
    const name = String(input.name ?? '').trim().slice(0, 80);
    const slug = String(input.slug ?? '').trim().toLowerCase();
    if (!name || !SITE_SLUG.test(slug)) throw new BadRequestException('A name and valid slug are required');
    const source = await this.db.one<{ id: string }>('SELECT id FROM sites WHERE id = $1', [sourceId]);
    if (!source) throw new NotFoundException('Source site not found');
    const siteId = newId();
    const counts = { options: 0, categories: 0, tags: 0, menus: 0, widgets: 0, contents: 0 };
    try {
      await this.db.tx(async (sql) => {
        await sql.query(
          `INSERT INTO sites (id, name, slug, domain, path) VALUES ($1, $2, $3, '', '/')`,
          [siteId, name, slug],
        );
        const options = await sql.query<{ key: string; value: unknown }>(
          'SELECT key, value FROM site_options WHERE "siteId" = $1',
          [sourceId],
        );
        for (const option of options) {
          const value = option.key === 'siteTitle' ? name : option.value;
          await sql.query(
            `INSERT INTO site_options ("siteId", key, value) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value`,
            [siteId, option.key, JSON.stringify(value)],
          );
          counts.options += 1;
        }
        const remap = async (table: 'categories' | 'tags') => {
          const rows = await sql.query<Record<string, unknown>>(
            `SELECT * FROM ${table} WHERE "siteId" = $1`,
            [sourceId],
          );
          const map = new Map<string, string>();
          for (const row of rows) {
            const id = newId();
            map.set(String(row.id), id);
            const columns = Object.keys(row).filter((key) => key !== 'id' && key !== 'siteId');
            const values = columns.map((key) =>
              key === 'parentId' && row[key] ? null : row[key],
            );
            await sql.query(
              `INSERT INTO ${table} (id, "siteId"${columns.length ? `, ${columns.map((c) => `"${c}"`).join(', ')}` : ''})
               VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join('')})`,
              [id, siteId, ...values],
            );
          }
          // Second pass: parent links, now that every id exists.
          for (const row of rows) {
            if (row.parentId && map.has(String(row.parentId))) {
              await sql.query(`UPDATE ${table} SET "parentId" = $2 WHERE id = $1`, [
                map.get(String(row.id)),
                map.get(String(row.parentId)),
              ]).catch(() => undefined);
            }
          }
          return map;
        };
        const categoryMap = await remap('categories');
        counts.categories = categoryMap.size;
        const tagMap = await remap('tags');
        counts.tags = tagMap.size;
        const menus = await sql.query<Record<string, unknown>>(
          'SELECT * FROM nav_menus WHERE "siteId" = $1',
          [sourceId],
        );
        const menuMap = new Map<string, string>();
        for (const menu of menus) {
          const id = newId();
          menuMap.set(String(menu.id), id);
          const columns = Object.keys(menu).filter((key) => key !== 'id' && key !== 'siteId');
          await sql.query(
            `INSERT INTO nav_menus (id, "siteId"${columns.length ? `, ${columns.map((c) => `"${c}"`).join(', ')}` : ''})
             VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join('')})`,
            [id, siteId, ...columns.map((key) => menu[key])],
          );
          counts.menus += 1;
        }
        const items = await sql.query<Record<string, unknown>>(
          `SELECT i.* FROM nav_menu_items i JOIN nav_menus m ON m.id = i."menuId" WHERE m."siteId" = $1`,
          [sourceId],
        ).catch(() => [] as Record<string, unknown>[]);
        const itemMap = new Map<string, string>();
        for (const item of items) itemMap.set(String(item.id), newId());
        for (const item of items) {
          const columns = Object.keys(item).filter((key) => key !== 'id');
          const values = columns.map((key) => {
            if (key === 'menuId') return menuMap.get(String(item[key])) ?? item[key];
            if (key === 'parentId' && item[key]) return itemMap.get(String(item[key])) ?? null;
            return item[key];
          });
          await sql.query(
            `INSERT INTO nav_menu_items (id${columns.length ? `, ${columns.map((c) => `"${c}"`).join(', ')}` : ''})
             VALUES ($1${columns.map((_, i) => `, $${i + 2}`).join('')})`,
            [itemMap.get(String(item.id)), ...values],
          ).catch(() => undefined);
        }
        await sql.query(
          `INSERT INTO menu_locations ("siteId", location, "menuId")
           SELECT $2, location, "menuId" FROM menu_locations WHERE "siteId" = $1
           ON CONFLICT ("siteId", location) DO NOTHING`,
          [sourceId, siteId],
        ).catch(() => undefined);
        for (const [oldId, newMenuId] of menuMap) {
          await sql.query(
            'UPDATE menu_locations SET "menuId" = $3 WHERE "siteId" = $1 AND "menuId" = $2',
            [siteId, oldId, newMenuId],
          ).catch(() => undefined);
        }
        const widgets = await sql.query<Record<string, unknown>>(
          'SELECT * FROM widget_instances WHERE "siteId" = $1',
          [sourceId],
        ).catch(() => [] as Record<string, unknown>[]);
        for (const widget of widgets) {
          const columns = Object.keys(widget).filter((key) => key !== 'id' && key !== 'siteId');
          await sql.query(
            `INSERT INTO widget_instances (id, "siteId"${columns.length ? `, ${columns.map((c) => `"${c}"`).join(', ')}` : ''})
             VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join('')})`,
            [newId(), siteId, ...columns.map((key) => widget[key])],
          ).catch(() => undefined);
          counts.widgets += 1;
        }
        await sql.query(
          `INSERT INTO site_plugins ("siteId", "pluginId", enabled)
           SELECT $2, "pluginId", enabled FROM site_plugins WHERE "siteId" = $1
           ON CONFLICT ("siteId", "pluginId") DO NOTHING`,
          [sourceId, siteId],
        ).catch(() => undefined);
        await sql.query(
          `INSERT INTO site_themes ("siteId", "themeId", enabled)
           SELECT $2, "themeId", enabled FROM site_themes WHERE "siteId" = $1
           ON CONFLICT ("siteId", "themeId") DO NOTHING`,
          [sourceId, siteId],
        ).catch(() => undefined);
        if (input.includeContent) {
          const contents = await sql.query<Record<string, unknown>>(
            `SELECT * FROM contents WHERE "siteId" = $1 AND status != 'TRASH'`,
            [sourceId],
          );
          const contentMap = new Map<string, string>();
          for (const content of contents) {
            const id = newId();
            contentMap.set(String(content.id), id);
            const columns = Object.keys(content).filter(
              (key) => key !== 'id' && key !== 'siteId' && key !== 'parentId',
            );
            await sql.query(
              `INSERT INTO contents (id, "siteId"${columns.length ? `, ${columns.map((c) => `"${c}"`).join(', ')}` : ''})
               VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join('')})`,
              [id, siteId, ...columns.map((key) => content[key])],
            );
            counts.contents += 1;
          }
          for (const content of contents) {
            if (content.parentId && contentMap.has(String(content.parentId))) {
              await sql.query('UPDATE contents SET "parentId" = $2 WHERE id = $1', [
                contentMap.get(String(content.id)),
                contentMap.get(String(content.parentId)),
              ]).catch(() => undefined);
            }
          }
          const links = async (table: string, map: Map<string, string>) => {
            const rows = await sql.query<{ A: string; B: string }>(
              `SELECT "A", "B" FROM "${table}" WHERE "A" = ANY($1::text[])`,
              [[...contentMap.keys()]],
            ).catch(() => [] as { A: string; B: string }[]);
            for (const row of rows) {
              const a = contentMap.get(row.A);
              const b = map.get(row.B);
              if (a && b) {
                await sql.query(
                  `INSERT INTO "${table}" ("A", "B") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                  [a, b],
                ).catch(() => undefined);
              }
            }
          };
          await links('_ContentCategories', categoryMap);
          await links('_ContentTags', tagMap);
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/unique|duplicate/i.test(message)) {
        throw new ConflictException('A site with that slug already exists');
      }
      throw error;
    }
    await this.audit.record('network.site_cloned', { sourceId, siteId, slug, counts }, actorId);
    await this.hooks.doAction('site.created', { siteId, slug, adminId: actorId });
    return { id: siteId, name, slug, clonedFrom: sourceId, counts };
  }

  private async sendMail(to: string, subject: string, body: string) {
    if (this.mail) {
      await this.mail.send(to, subject, body).catch(() => undefined);
      return;
    }
    await this.db
      .query(
        `INSERT INTO mail_queue (id, "toAddress", subject, body, status) VALUES ($1, $2, $3, $4, 'QUEUED')`,
        [newId(), to, subject, body],
      )
      .catch(() => undefined);
  }

  async users() {
    const people = await this.db.query<{
      id: string;
      email: string;
      name: string;
      role: string;
      networkAdmin: boolean;
    }>(
      `SELECT id, email, name, role, "networkAdmin" FROM users ORDER BY "createdAt" ASC`,
    );
    const memberships = await this.db.query<{ userId: string; siteId: string; slug: string; name: string; role: string }>(
      `SELECT su."userId", su."siteId", s.slug, s.name, su.role
       FROM site_users su JOIN sites s ON s.id = su."siteId"
       ORDER BY s.name ASC`,
    );
    return people.map((person) => ({
      ...person,
      sites: memberships
        .filter((row) => row.userId === person.id)
        .map((row) => ({ siteId: row.siteId, slug: row.slug, name: row.name, role: row.role })),
    }));
  }

  async updateUser(actorId: string, id: string, input: { networkAdmin?: boolean; memberships?: { siteId: string; role: string | null }[] }) {
    const user = await this.db.one<{ id: string; networkAdmin: boolean }>('SELECT id, "networkAdmin" FROM users WHERE id = $1', [id]);
    if (!user) throw new NotFoundException('User not found');
    if (input.networkAdmin === false && user.networkAdmin) {
      const admins = await this.db.one<{ count: number }>(
        'SELECT count(*)::int AS count FROM users WHERE "networkAdmin" = true',
      );
      if ((admins?.count ?? 0) <= 1) throw new BadRequestException('Cannot remove the last network administrator');
    }
    if (input.networkAdmin !== undefined) {
      await this.db.query('UPDATE users SET "networkAdmin" = $2, "updatedAt" = now() WHERE id = $1', [id, input.networkAdmin]);
    }
    const existingMemberships = new Map(
      (
        await this.db
          .query<{ siteId: string; role: string }>(
            'SELECT "siteId", role FROM site_users WHERE "userId" = $1',
            [id],
          )
          .catch(() => [] as { siteId: string; role: string }[])
      ).map((row) => [row.siteId, row.role]),
    );
    for (const membership of input.memberships ?? []) {
      const oldRole = existingMemberships.get(membership.siteId) ?? null;
      if (membership.role === null || membership.role === '') {
        await this.db.query('DELETE FROM site_users WHERE "siteId" = $1 AND "userId" = $2', [membership.siteId, id]);
        if (oldRole) {
          await this.hooks.doAction('user.role_changed', {
            userId: id,
            oldRole,
            newRole: null,
            siteId: membership.siteId,
          });
        }
        continue;
      }
      await this.caps.assertAssignable(actorId, membership.role);
      await this.db.query(
        `INSERT INTO site_users ("siteId", "userId", role) VALUES ($1, $2, $3)
         ON CONFLICT ("siteId", "userId") DO UPDATE SET role = EXCLUDED.role`,
        [membership.siteId, id, membership.role],
      );
      if (!oldRole) {
        await this.hooks.doAction('user.added_to_site', {
          userId: id,
          siteId: membership.siteId,
          role: membership.role,
        });
      } else if (oldRole !== membership.role) {
        await this.hooks.doAction('user.role_changed', {
          userId: id,
          oldRole,
          newRole: membership.role,
          siteId: membership.siteId,
        });
      }
    }
    await this.audit.record(
      'network.user_updated',
      { userId: id, networkAdmin: input.networkAdmin, memberships: input.memberships?.length ?? 0 },
      actorId,
    );
    const [next] = (await this.users()).filter((person) => person.id === id);
    return next;
  }

  private async write(key: string, value: unknown) {
    await this.db.query(
      `INSERT INTO settings (key, value, autoload, "updatedAt") VALUES ($1, $2::jsonb, true, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
      [key, JSON.stringify(value)],
    );
  }
}
