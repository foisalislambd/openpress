import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Db, DbService } from '../db/db.service';
import { isForeignKeyViolation, isUniqueViolation, isUndefinedTable } from '../db/errors';
import { newId } from '../db/ids';
import { AuditService } from '../platform/audit.service';
import { ROLE_CAPABILITIES } from '../auth/capabilities';
import { CapabilitiesService } from '../auth/capabilities.service';
import { AuthService } from '../auth/auth.service';
import { isSafeAvatarUrl, normalizeEmail } from '../auth/auth-policy';
import { hashPassword } from '../auth/password';
import { PRIMARY_SITE_ID, currentSiteId } from '../sites/site-context';
import { CreateUserDto, UpdateUserDto } from './users.dto';

const ROLE_CAP_SQL = ROLE_CAPABILITIES.ADMIN.map((cap) => `'${cap}'`).join(', ');

const PUBLIC_COLUMNS = `u.id, u.email, u.name, u.role, u."avatarUrl", u.bio, u."createdAt",
  (SELECT count(*)::int FROM contents c WHERE c."authorId" = u.id) AS "contentCount"`;

type UserRow = {
  id: string;
  email: string;
  name: string;
  role: string;
  avatarUrl: string | null;
  bio: string | null;
  createdAt: Date;
  contentCount: number;
};

function presentUser(row: UserRow) {
  const { contentCount, ...user } = row;
  return { ...user, _count: { contents: contentCount } };
}

/**
 * Per-role totals for the paginated users response. Standard roles are
 * always present (zero-filled) so the admin UI can render every role count
 * without visiting each filter; custom roles appear when they have members.
 */
export function shapeRoleCounts(
  rows: { role: string | null; count: number }[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const role of Object.keys(ROLE_CAPABILITIES)) counts[role] = 0;
  for (const row of rows) {
    if (!row.role) continue;
    counts[row.role] = Number(row.count) || 0;
  }
  return counts;
}

@Injectable()
export class UsersService {
  constructor(
    private db: DbService,
    private caps: CapabilitiesService,
    private audit: AuditService,
    private auth: AuthService,
  ) {}

  /**
   * Without page/perPage returns the legacy array (capped at 1000); with
   * either, { items, total, page, perPage, totalPages, counts } where counts
   * holds per-role totals for the same site/search/capability scope (the
   * role filter itself is excluded so every role count stays visible).
   */
  async findAll(
    filter: { role?: string; search?: string; capability?: string; page?: number; perPage?: number } = {},
  ) {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      clauses.push(sql.replace('$?', `$${params.length}`));
    };
    const siteId = currentSiteId();
    params.push(siteId);
    const siteParam = `$${params.length}`;
    const siteRole = `COALESCE((SELECT su.role FROM site_users su WHERE su."userId" = u.id AND su."siteId" = ${siteParam}), CASE WHEN ${siteParam} = '${PRIMARY_SITE_ID}' THEN u.role ELSE NULL END)`;
    if (siteId !== PRIMARY_SITE_ID) {
      // A subsite user list contains that site's members only; other
      // sites' users (and the network admin) are not visible here.
      clauses.push(
        `EXISTS (SELECT 1 FROM site_users member WHERE member."userId" = u.id AND member."siteId" = ${siteParam})`,
      );
    }
    if (filter.search?.trim()) {
      const like = `%${filter.search.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      params.push(like);
      const left = params.length;
      params.push(like);
      clauses.push(`(u.name ILIKE $${left} ESCAPE '\\' OR u.email ILIKE $${params.length} ESCAPE '\\')`);
    }
    if (filter.capability && this.caps.known(filter.capability)) {
      params.push(filter.capability);
      const cap = `$${params.length}`;
      clauses.push(`(
        (${siteRole} = 'ADMIN' AND ${cap} = ANY(ARRAY[${ROLE_CAP_SQL}]))
        OR EXISTS (SELECT 1 FROM roles r WHERE r.slug = ${siteRole} AND ${cap} = ANY(r.capabilities))
        OR EXISTS (SELECT 1 FROM user_capabilities g WHERE g."userId" = u.id AND g."siteId" = ${siteParam} AND g.capability = ${cap} AND g.granted = true)
      ) AND NOT EXISTS (
        SELECT 1 FROM user_capabilities d
        WHERE d."userId" = u.id AND d."siteId" = ${siteParam} AND d.capability = ${cap} AND d.granted = false AND ${siteRole} <> 'ADMIN'
      )`);
    }
    // Snapshot the scope before the role filter: role counts describe the
    // whole filtered set, not just the role currently being viewed.
    const countsWhere = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const countsParams = [...params];
    if (filter.role) add(`${siteRole} = $?`, filter.role);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const paginated = filter.page !== undefined || filter.perPage !== undefined;
    const perPage = paginated
      ? Math.min(200, Math.max(1, Math.floor(filter.perPage ?? 50) || 50))
      : 1000;
    const page = Math.min(1000, Math.max(1, Math.floor(filter.page ?? 1) || 1));
    const rows = await this.db.query<UserRow>(
      `SELECT ${PUBLIC_COLUMNS.replace('u.role', `${siteRole} AS role`)} FROM users u ${where}
       ORDER BY u."createdAt" ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const items = rows.map(presentUser);
    if (!paginated) return items;
    const row = await this.db.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM users u ${where}`,
      params,
    );
    const total = row?.count ?? 0;
    const countRows = await this.db.query<{ role: string | null; count: number }>(
      // GROUP BY 1: grouping by the name "role" would mean u.role, not the
      // per-site role expression selected above.
      `SELECT ${siteRole} AS role, count(*)::int AS count FROM users u ${countsWhere}
       GROUP BY 1`,
      countsParams,
    );
    return {
      items,
      total,
      page,
      perPage,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
      counts: shapeRoleCounts(countRows),
    };
  }

  async findOne(id: string, actorId: string) {
    await this.caps.assertCanManageUser(actorId, id, 'view');
    const user = await this.db.one<UserRow>(
      `SELECT ${PUBLIC_COLUMNS} FROM users u WHERE u.id = $1`,
      [id],
    );
    if (!user) throw new NotFoundException('User not found');
    return { ...presentUser(user), access: await this.caps.userAccess(id) };
  }

  async create(dto: CreateUserDto, actorId: string) {
    const role = dto.role ?? 'AUTHOR';
    await this.caps.assertAssignable(actorId, role);
    const email = normalizeEmail(dto.email);
    const storedRole = currentSiteId() === PRIMARY_SITE_ID ? role : 'SUBSCRIBER';
    try {
      const user = await this.db.one<UserRow>(
        `INSERT INTO users (id, email, name, role, "passwordHash", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, now())
         RETURNING id, email, name, role, "avatarUrl", bio, "createdAt", 0 AS "contentCount"`,
        [
          newId(),
          email,
          dto.name.trim().slice(0, 80),
          storedRole,
          await hashPassword(dto.password),
        ],
      );
      if (!user) throw new ConflictException('Email already registered');
      await this.rememberSiteRole(user.id, role);
      await this.audit.record(
        'user.created',
        { userId: user.id, email, role, siteId: currentSiteId() },
        actorId,
      );
      return presentUser(user);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('Email already registered');
      throw error;
    }
  }

  async update(id: string, dto: UpdateUserDto, actorId: string) {
    if (dto.avatarUrl !== undefined && dto.avatarUrl !== null && !isSafeAvatarUrl(dto.avatarUrl)) {
      throw new BadRequestException('avatarUrl must be an http(s) URL or a site-relative path');
    }
    // A password change is a global credential change and is gated
    // more strictly than a profile edit; see canManageUser.
    await this.caps.assertCanManageUser(actorId, id, dto.password ? 'password' : 'edit');
    if (dto.role) await this.caps.assertAssignable(actorId, dto.role);
    const passwordHash = dto.password ? await hashPassword(dto.password) : undefined;

    await this.db.tx(async (sql) => {
      // Lock every admin so two requests cannot demote the last two admins together.
      if (dto.role && dto.role !== 'ADMIN' && currentSiteId() === PRIMARY_SITE_ID) {
        await sql.query(`SELECT id FROM users WHERE role = 'ADMIN' FOR UPDATE`);
        const target = await sql.one<{ role: string }>(
          'SELECT role FROM users WHERE id = $1',
          [id],
        );
        if (target?.role === 'ADMIN') {
          const admins = await sql.one<{ count: number }>(
            `SELECT count(*)::int AS count FROM users WHERE role = 'ADMIN'`,
          );
          if ((admins?.count ?? 0) <= 1) {
            throw new BadRequestException(
              'Cannot demote the last administrator',
            );
          }
        }
      }

      const sets: string[] = [];
      const params: unknown[] = [];
      const add = (column: string, value: unknown, cast = '') => {
        params.push(value);
        sets.push(`${column} = $${params.length}${cast}`);
      };
      if (dto.name !== undefined) add('name', dto.name.trim().slice(0, 80));
      if (dto.role !== undefined && currentSiteId() === PRIMARY_SITE_ID) add('role', dto.role);
      if (dto.bio !== undefined) add('bio', dto.bio?.slice(0, 1000) ?? null);
      if (dto.avatarUrl !== undefined) add('"avatarUrl"', dto.avatarUrl?.trim() || null);
      if (passwordHash) add('"passwordHash"', passwordHash);
      sets.push('"updatedAt" = now()');
      params.push(id);

      const updated = await sql.one<{ id: string; email: string }>(
        `UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, email`,
        params,
      );
      if (!updated) throw new NotFoundException('User not found');
      if (dto.role) await this.rememberSiteRole(id, dto.role, sql);
    });

    const changed = Object.keys(dto).filter(
      (key) => (dto as Record<string, unknown>)[key] !== undefined,
    );
    await this.audit.record('user.updated', { userId: id, changed, siteId: currentSiteId() }, actorId);
    if (dto.password) {
      // Whoever held the old password loses sessions and delegated
      // credentials immediately.
      await this.auth.revokeAllCredentials(id);
      const target = await this.db.one<{ email: string }>('SELECT email FROM users WHERE id = $1', [id]);
      if (target && actorId !== id) await this.auth.notifyPasswordChanged(target.email);
    }
    return this.findOne(id, actorId);
  }

  async remove(id: string, currentUserId: string) {
    if (id === currentUserId) {
      throw new BadRequestException('You cannot delete your own account');
    }
    await this.caps.assertCanManageUser(currentUserId, id, 'delete');
    const siteId = currentSiteId();
    if (siteId !== PRIMARY_SITE_ID) {
      // Subsite user managers remove membership; the global account
      // (and its access to other sites) is not theirs to delete.
      await this.db.tx(async (sql) => {
        await sql.query('DELETE FROM site_users WHERE "siteId" = $1 AND "userId" = $2', [siteId, id]);
        await sql.query('DELETE FROM user_capabilities WHERE "siteId" = $1 AND "userId" = $2', [siteId, id]);
      });
      await this.audit.record('user.removed_from_site', { userId: id, siteId }, currentUserId);
      return { id, removedFromSite: true, siteId };
    }
    try {
      const removed = await this.db.tx(async (sql) => {
        await sql.query(`SELECT id FROM users WHERE role = 'ADMIN' FOR UPDATE`);
        const target = await sql.one<{
          role: string;
          networkAdmin: boolean;
          contents: number;
          media: number;
        }>(
          `SELECT u.role, u."networkAdmin",
                  (SELECT count(*)::int FROM contents c WHERE c."authorId" = u.id) AS contents,
                  (SELECT count(*)::int FROM media m WHERE m."uploaderId" = u.id) AS media
           FROM users u
           WHERE u.id = $1
           FOR UPDATE`,
          [id],
        );
        if (!target) throw new NotFoundException('User not found');
        if (target.role === 'ADMIN') {
          const admins = await sql.one<{ count: number }>(
            `SELECT count(*)::int AS count FROM users WHERE role = 'ADMIN'`,
          );
          if ((admins?.count ?? 0) <= 1) {
            throw new BadRequestException('Cannot delete the last administrator');
          }
        }
        if (target.networkAdmin) {
          const networkAdmins = await sql.one<{ count: number }>(
            `SELECT count(*)::int AS count FROM users WHERE "networkAdmin" = true`,
          );
          if ((networkAdmins?.count ?? 0) <= 1) {
            throw new BadRequestException('Cannot delete the last network administrator');
          }
        }
        if (target.contents > 0 || target.media > 0) {
          throw new BadRequestException(
            'This user still owns content or media. Reassign or delete it first.',
          );
        }
        const deleted = await sql.one<{ id: string }>(
          'DELETE FROM users WHERE id = $1 RETURNING id',
          [id],
        );
        if (!deleted) throw new NotFoundException('User not found');
        return deleted;
      });
      await this.audit.record('user.deleted', { userId: id }, currentUserId);
      return removed;
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new BadRequestException(
          'This user still owns content, media, or revisions. Reassign or delete them first.',
        );
      }
      throw error;
    }
  }

  async listMeta(userId: string, actorId: string) {
    await this.assertMetaRead(userId, actorId);
    const staff = await this.caps.allows(actorId, 'edit_users');
    const rows = await this.db.query<{ id: string; key: string; value: unknown }>(
      `SELECT id, "metaKey" AS key, "metaValue" AS value FROM user_meta WHERE "userId" = $1 ORDER BY "metaKey"`,
      [userId],
    );
    return staff ? rows : rows.filter((row) => !row.key.startsWith('_'));
  }

  async upsertMeta(userId: string, actorId: string, key: string, value: unknown) {
    await this.assertMetaWrite(userId, actorId, key);
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) {
      throw new BadRequestException('Meta keys must start with a letter');
    }
    const encoded = JSON.stringify(value ?? null);
    if (encoded.length > 20_000) throw new BadRequestException('Meta value is too large');
    await this.db.query(
      `INSERT INTO user_meta (id, "userId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT ("userId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), userId, key, encoded],
    );
    return { key, value };
  }

  async deleteMeta(userId: string, actorId: string, key: string) {
    await this.assertMetaWrite(userId, actorId, key);
    await this.db.query('DELETE FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2', [userId, key]);
    return { key };
  }

  private async rememberSiteRole(userId: string, role: string, sql: Db = this.db) {
    try {
      await sql.query(
        `INSERT INTO site_users ("siteId", "userId", role)
         VALUES ($1, $2, $3)
         ON CONFLICT ("siteId", "userId") DO UPDATE SET role = EXCLUDED.role`,
        [currentSiteId(), userId, role],
      );
    } catch (error) {
      if (!isUndefinedTable(error)) throw error;
    }
  }

  private async assertMetaRead(userId: string, actorId: string) {
    if (userId === actorId) return;
    if (!(await this.caps.allows(actorId, 'list_users')) && !(await this.caps.allows(actorId, 'edit_users'))) {
      throw new ForbiddenException('You cannot read this profile');
    }
    await this.caps.assertCanManageUser(actorId, userId, 'view');
  }

  private async assertMetaWrite(userId: string, actorId: string, key: string) {
    const staff = await this.caps.allows(actorId, 'edit_users');
    if (key.startsWith('_') && !staff) throw new ForbiddenException('Private profile fields are staff-only');
    if (userId !== actorId && !staff) throw new ForbiddenException('You cannot edit this profile');
    const exists = await this.db.one('SELECT id FROM users WHERE id = $1', [userId]);
    if (!exists) throw new NotFoundException('User not found');
    if (userId !== actorId) await this.caps.assertCanManageUser(actorId, userId, 'edit');
  }
}
