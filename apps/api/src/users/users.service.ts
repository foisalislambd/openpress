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
import { normalizeWebsite } from './profile-policy';
import { normalizeAvatarRating } from '../comments/comment-policy';
import { pickOrderby, resolveListSort } from '../core/list-sort';
import {
  mergeUserPrefs,
  sanitizeStoredPrefs,
  USER_PREFS_META_KEY,
  UserPrefsError,
} from './user-prefs';
import { randomBytes } from 'node:crypto';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { filterAvatarUrl, hookText, mergeHookErrors } from '../auth/user-hooks';
import { validLocaleTag } from '../hooks/h4c-hooks';

const ROLE_CAP_SQL = ROLE_CAPABILITIES.ADMIN.map((cap) => `'${cap}'`).join(', ');

const PUBLIC_COLUMNS = `u.id, u.email, u.name, u."displayName", u.nickname, u."firstName",
  u."lastName", u.website, u.slug, u.role, u."avatarUrl", u."avatarRating", u.bio,
  u."emailVerifiedAt", u."createdAt",
  (SELECT count(*)::int FROM contents c WHERE c."authorId" = u.id) AS "contentCount"`;

type UserRow = {
  id: string;
  email: string;
  name: string;
  displayName: string | null;
  nickname: string | null;
  firstName: string | null;
  lastName: string | null;
  website: string | null;
  slug: string | null;
  role: string;
  avatarUrl: string | null;
  avatarRating: string;
  bio: string | null;
  emailVerifiedAt: Date | null;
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

/** Whitelisted user-list sort; raw input is only a lookup key. */
export function resolveUserSort(
  input: { orderby?: unknown; orderBy?: unknown; order?: unknown },
  roleExpr: string,
  siteParam = '$1',
) {
  return resolveListSort(
    { orderby: pickOrderby(input.orderby, input.orderBy), order: input.order },
    {
      name: 'lower(u.name)',
      email: 'lower(u.email)',
      created: 'u."createdAt"',
      date: 'u."createdAt"',
      registered: 'u."createdAt"',
      role: `lower(coalesce(${roleExpr}, ''))`,
      posts: `(SELECT count(*) FROM contents pc WHERE pc."authorId" = u.id AND pc."siteId" = ${siteParam})`,
    },
    { key: 'created', direction: 'ASC' },
  );
}

@Injectable()
export class UsersService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private caps: CapabilitiesService,
    private audit: AuditService,
    private auth: AuthService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  /**
   * Without page/perPage returns the legacy array (capped at 1000); with
   * either, { items, total, page, perPage, totalPages, counts } where counts
   * holds per-role totals for the same site/search/capability scope (the
   * role filter itself is excluded so every role count stays visible).
   */
  async findAll(
    filter: { role?: string; search?: string; capability?: string; page?: number; perPage?: number; orderby?: string; orderBy?: string; order?: string } = {},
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
    const sort = resolveUserSort(filter, siteRole, siteParam);
    const rows = await this.db.query<UserRow>(
      `SELECT ${PUBLIC_COLUMNS.replace('u.role', `${siteRole} AS role`)} FROM users u ${where}
       ORDER BY ${sort.sql}, u.id ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const items = await Promise.all(
      rows.map(async (row) => ({
        ...presentUser(row),
        avatarUrl: await filterAvatarUrl(this.hooks, row.id, row.avatarUrl),
      })),
    );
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
    return {
      ...presentUser(user),
      avatarUrl: await filterAvatarUrl(this.hooks, user.id, user.avatarUrl),
      access: await this.caps.userAccess(id),
    };
  }

  async create(dto: CreateUserDto, actorId: string) {
    const role = dto.role ?? 'AUTHOR';
    await this.caps.assertAssignable(actorId, role);
    const email = normalizeEmail(dto.email);
    const invite = dto.invite === true || !dto.password;
    if (!invite && (!dto.password || dto.password.length < 8)) {
      throw new BadRequestException('Password must be at least 8 characters, or invite the user by email');
    }
    const website = normalizeWebsite(dto.website);
    if (dto.website?.trim() && !website) {
      throw new BadRequestException('Website must be an http(s) URL');
    }
    const storedRole = currentSiteId() === PRIMARY_SITE_ID ? role : 'SUBSCRIBER';
    try {
      const slug = await this.auth.allocateAuthorSlug(this.db, dto.name);
      const user = await this.db.one<UserRow>(
        `INSERT INTO users (
           id, email, name, "displayName", nickname, "firstName", "lastName", website, slug,
           role, "passwordHash", "emailVerifiedAt", "updatedAt"
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
         RETURNING id, email, name, "displayName", nickname, "firstName", "lastName", website,
           slug, role, "avatarUrl", "avatarRating", bio, "emailVerifiedAt", "createdAt",
           0 AS "contentCount"`,
        [
          newId(),
          email,
          dto.name.trim().slice(0, 80),
          dto.displayName?.trim().slice(0, 80) || null,
          dto.nickname?.trim().slice(0, 80) || null,
          dto.firstName?.trim().slice(0, 80) || null,
          dto.lastName?.trim().slice(0, 80) || null,
          website,
          slug,
          storedRole,
          // Invited users get an unusable random password until they
          // redeem the set-password link (which also verifies email).
          await hashPassword(invite ? randomBytes(32).toString('hex') : dto.password!),
          invite ? null : new Date(),
        ],
      );
      if (!user) throw new ConflictException('Email already registered');
      await this.rememberSiteRole(user.id, role);
      await this.audit.record(
        'user.created',
        { userId: user.id, email, role, invite, siteId: currentSiteId() },
        actorId,
      );
      await this.hooks.doAction('user_register', { id: user.id, email, role });
      await this.hooks.doAction('user.registered', { id: user.id, email, role });
      await this.hooks.doAction('user.added_to_site', {
        userId: user.id,
        siteId: currentSiteId(),
        role,
      });
      if (invite) await this.auth.sendSetPasswordLink(user.id, email, actorId, role);
      return { ...presentUser(user), invited: invite };
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('Email already registered');
      throw error;
    }
  }

  async update(id: string, dto: UpdateUserDto, actorId: string) {
    // A password change is a global credential change and is gated
    // more strictly than a profile edit; see canManageUser.
    await this.caps.assertCanManageUser(actorId, id, dto.password ? 'password' : 'edit');
    if (dto.role) await this.caps.assertAssignable(actorId, dto.role);
    // user.profile_errors: core errors are a floor; the input in the
    // payload never carries the password.
    const coreErrors: string[] = [];
    if (dto.avatarUrl !== undefined && dto.avatarUrl !== null && !isSafeAvatarUrl(dto.avatarUrl)) {
      coreErrors.push('avatarUrl must be an http(s) URL or a site-relative path');
    }
    if (dto.website?.trim() && !normalizeWebsite(dto.website)) {
      coreErrors.push('Website must be an http(s) URL');
    }
    const { password: _password, ...safeInput } = dto;
    const profileErrors = mergeHookErrors(
      coreErrors,
      await this.hooks.applyFilters('user.profile_errors', {
        errors: [...coreErrors],
        userId: id,
        input: safeInput,
      }),
    );
    if (profileErrors.length) throw new BadRequestException(profileErrors.join('; '));
    // Effective role on this site before the change, for
    // user.role_changed (bulk role changes route through update()).
    const oldRole = dto.role
      ? ((await this.caps.membership(id))?.siteRole ?? null)
      : null;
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
      if (dto.displayName !== undefined) add('"displayName"', dto.displayName?.trim().slice(0, 80) || null);
      if (dto.nickname !== undefined) add('nickname', dto.nickname?.trim().slice(0, 80) || null);
      if (dto.firstName !== undefined) add('"firstName"', dto.firstName?.trim().slice(0, 80) || null);
      if (dto.lastName !== undefined) add('"lastName"', dto.lastName?.trim().slice(0, 80) || null);
      if (dto.website !== undefined) {
        const website = normalizeWebsite(dto.website);
        if (dto.website?.trim() && !website) {
          throw new BadRequestException('Website must be an http(s) URL');
        }
        add('website', website);
      }
      if (dto.avatarRating !== undefined) add('"avatarRating"', normalizeAvatarRating(dto.avatarRating));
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
    await this.hooks.doAction('user.updated', { id, changed });
    if (dto.role && dto.role !== oldRole) {
      await this.hooks.doAction('user.role_changed', {
        userId: id,
        oldRole,
        newRole: dto.role,
        siteId: currentSiteId(),
      });
    }
    if (dto.password) {
      // Whoever held the old password loses sessions and delegated
      // credentials immediately.
      await this.auth.revokeAllCredentials(id);
      const target = await this.db.one<{ email: string }>('SELECT email FROM users WHERE id = $1', [id]);
      if (target && actorId !== id) await this.auth.notifyPasswordChanged(target.email);
    }
    return this.findOne(id, actorId);
  }

  async remove(id: string, currentUserId: string, reassignTo?: string) {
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
      await this.hooks.doAction('user.deleted', { id, siteId, removedFromSite: true });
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
        if (reassignTo) {
          if (reassignTo === id) {
            throw new BadRequestException('Content cannot be reassigned to the user being deleted');
          }
          const receiver = await sql.one<{ id: string }>(
            'SELECT id FROM users WHERE id = $1',
            [reassignTo],
          );
          if (!receiver) throw new BadRequestException('Reassign target user not found');
          await sql.query('UPDATE contents SET "authorId" = $2 WHERE "authorId" = $1', [id, reassignTo]);
          await sql.query('UPDATE revisions SET "authorId" = $2 WHERE "authorId" = $1', [id, reassignTo]);
          await sql.query('UPDATE media SET "uploaderId" = $2 WHERE "uploaderId" = $1', [id, reassignTo]);
        } else if (target.contents > 0 || target.media > 0) {
          throw new BadRequestException(
            'This user still owns content or media. Reassign it to another user or delete it first.',
          );
        }
        const deleted = await sql.one<{ id: string }>(
          'DELETE FROM users WHERE id = $1 RETURNING id',
          [id],
        );
        if (!deleted) throw new NotFoundException('User not found');
        return deleted;
      });
      await this.audit.record('user.deleted', { userId: id, reassignTo: reassignTo ?? null }, currentUserId);
      await this.hooks.doAction('user.deleted', { id });
      return { ...removed, reassignedTo: reassignTo ?? null };
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new BadRequestException(
          'This user still owns content, media, or revisions. Reassign or delete them first.',
        );
      }
      throw error;
    }
  }


  /**
   * Bulk role change / delete. Each user goes through the same guards as
   * the single-user paths (last-admin, subsite scope, reassign rules);
   * per-user failures are reported, not fatal to the batch.
   */
  async bulk(
    actorId: string,
    input: { ids: string[]; action: 'role' | 'delete'; role?: string; reassignTo?: string },
  ) {
    const ids = [...new Set(input.ids)].slice(0, 100);
    if (!ids.length) throw new BadRequestException('Select at least one user');
    if (input.action === 'role') {
      if (!input.role) throw new BadRequestException('Choose a role');
      if (!(await this.caps.allows(actorId, 'edit_users'))) {
        throw new ForbiddenException('You cannot edit users');
      }
    } else if (!(await this.caps.allows(actorId, 'delete_users'))) {
      throw new ForbiddenException('You cannot delete users');
    }
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const id of ids) {
      try {
        if (input.action === 'role') await this.update(id, { role: input.role }, actorId);
        else await this.remove(id, actorId, input.reassignTo);
        results.push({ id, ok: true });
      } catch (error) {
        results.push({
          id,
          ok: false,
          error: error instanceof Error ? error.message : 'Failed',
        });
      }
    }
    await this.audit.record(
      'user.bulk',
      { action: input.action, role: input.role ?? null, count: ids.length },
      actorId,
    );
    return { results, succeeded: results.filter((row) => row.ok).length, total: ids.length };
  }

  /**
   * Public author archive data: profile plus published public posts on
   * this site. Only authors with at least one such post are exposed
   * (WordPress behaviour), so the endpoint cannot enumerate accounts.
   */
  async authorArchive(slug: string, page = 1, perPage = 10) {
    const cleanSlug = slug.trim().toLowerCase().slice(0, 80);
    const author = await this.db.one<{
      id: string;
      name: string;
      displayName: string | null;
      nickname: string | null;
      bio: string | null;
      website: string | null;
      slug: string;
      avatarUrl: string | null;
      avatarRating: string;
      createdAt: Date;
    }>(
      `SELECT u.id, u.name, u."displayName", u.nickname, u.bio, u.website, u.slug,
              u."avatarUrl", u."avatarRating", u."createdAt"
       FROM users u
       WHERE u.slug = $1
         AND EXISTS (
           SELECT 1 FROM contents c
           WHERE c."authorId" = u.id AND c."siteId" = $2
             AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
         )`,
      [cleanSlug, currentSiteId()],
    );
    if (!author) throw new NotFoundException('Author not found');
    const size = Math.min(50, Math.max(1, Math.floor(perPage) || 10));
    const currentPage = Math.min(1000, Math.max(1, Math.floor(page) || 1));
    const posts = await this.db.query(
      `SELECT id, title, slug, excerpt, "coverImage", "publishedAt", "postType"
       FROM contents
       WHERE "authorId" = $1 AND "siteId" = $2
         AND status = 'PUBLISHED' AND visibility = 'PUBLIC'
       ORDER BY "publishedAt" DESC NULLS LAST, "createdAt" DESC
       LIMIT $3 OFFSET $4`,
      [author.id, currentSiteId(), size, (currentPage - 1) * size],
    );
    const counted = await this.db.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM contents
       WHERE "authorId" = $1 AND "siteId" = $2
         AND status = 'PUBLISHED' AND visibility = 'PUBLIC'`,
      [author.id, currentSiteId()],
    );
    const total = counted?.count ?? 0;
    // Public byline filters. The user payload is the public identity
    // only (no email). Name/bio are bounded strings; the author link
    // must stay http(s) or site-relative, like an avatar URL.
    const publicUser = { id: author.id, slug: author.slug, name: author.name };
    const displayName =
      author.displayName?.trim() || author.nickname?.trim() || author.name;
    const name = hookText(
      await this.hooks.applyFilters('the_author', { name: displayName, user: publicUser }),
      'name',
      displayName,
      80,
    );
    const bioResult = await this.hooks.applyFilters('author_description', {
      bio: author.bio ?? '',
      user: publicUser,
    });
    const bioRaw =
      typeof bioResult === 'string'
        ? bioResult
        : bioResult && typeof bioResult === 'object'
          ? (bioResult as { bio?: unknown }).bio
          : undefined;
    const bio =
      typeof bioRaw === 'string' ? bioRaw.slice(0, 1000) || null : author.bio;
    const defaultLink = `/author/${author.slug}`;
    const linkResult = await this.hooks.applyFilters('author_link', {
      url: defaultLink,
      user: publicUser,
    });
    const linkCandidate =
      typeof linkResult === 'string'
        ? linkResult
        : linkResult && typeof linkResult === 'object'
          ? (linkResult as { url?: unknown }).url
          : undefined;
    const link =
      typeof linkCandidate === 'string' &&
      linkCandidate.trim() &&
      isSafeAvatarUrl(linkCandidate.trim())
        ? linkCandidate.trim()
        : defaultLink;
    return {
      author: {
        id: author.id,
        name,
        slug: author.slug,
        bio,
        website: author.website,
        avatarUrl: await filterAvatarUrl(this.hooks, author.id, author.avatarUrl),
        link,
        joinedAt: author.createdAt,
      },
      posts: {
        items: posts,
        total,
        page: currentPage,
        perPage: size,
        totalPages: Math.max(1, Math.ceil(total / size)),
      },
    };
  }

  /**
   * avatar.defaults {styles[]} -> styles[]: the fallback avatar
   * styles the discussion settings can pick from (the stored
   * commentAvatarStyle value is one of these). A plugin may remove
   * or add style names; names are bounded slugs, list capped.
   */
  async avatarDefaults() {
    const styles = ['initials', 'blank', 'pattern'];
    const result = await this.hooks.applyFilters('avatar.defaults', {
      styles: [...styles],
    });
    const raw = Array.isArray(result)
      ? result
      : result && typeof result === 'object'
        ? (result as { styles?: unknown }).styles
        : undefined;
    if (!Array.isArray(raw)) return { styles };
    const next: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const style = item.trim().toLowerCase();
      if (/^[a-z][a-z0-9_-]{0,31}$/.test(style) && !next.includes(style)) {
        next.push(style);
      }
      if (next.length >= 10) break;
    }
    return { styles: next.length ? next : styles };
  }

  /** Own UI preferences (`ui_prefs` user_meta row); {} when unset. */
  async getPrefs(userId: string) {
    const row = await this.db.one<{ value: unknown }>(
      'SELECT "metaValue" AS value FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2',
      [userId, USER_PREFS_META_KEY],
    );
    return sanitizeStoredPrefs(row?.value);
  }

  /**
   * Merge a prefs patch into the caller's own preferences. Whitelisted
   * keys only, 16 KB cap, `null` deletes a key (see user-prefs.ts).
   * There is deliberately no way to address another user's prefs here.
   */
  async updatePrefs(userId: string, patch: unknown) {
    const previousPrefs = await this.getPrefs(userId);
    let merged: Record<string, unknown>;
    try {
      merged = mergeUserPrefs(previousPrefs, patch);
    } catch (error) {
      if (error instanceof UserPrefsError) throw new BadRequestException(error.message);
      throw error;
    }
    const existing = await this.db.one<{ id: string }>(
      'SELECT id FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2',
      [userId, USER_PREFS_META_KEY],
    );
    await this.db.query(
      `INSERT INTO user_meta (id, "userId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT ("userId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), userId, USER_PREFS_META_KEY, JSON.stringify(merged)],
    );
    await this.hooks.doAction(
      existing ? 'user.meta_updated' : 'user.meta_added',
      { userId, key: USER_PREFS_META_KEY },
    );
    if (typeof merged.locale === 'string') {
      const locale = validLocaleTag(merged.locale);
      if (locale && locale !== validLocaleTag(previousPrefs.locale)) {
        await this.hooks.doAction('locale.switched', { locale, userId });
      }
    }
    return merged;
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
    const existing = await this.db.one<{ id: string }>(
      'SELECT id FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2',
      [userId, key],
    );
    await this.db.query(
      `INSERT INTO user_meta (id, "userId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT ("userId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), userId, key, encoded],
    );
    // Payload carries the key only, never the value.
    await this.hooks.doAction(existing ? 'user.meta_updated' : 'user.meta_added', {
      userId,
      key,
    });
    return { key, value };
  }

  async deleteMeta(userId: string, actorId: string, key: string) {
    await this.assertMetaWrite(userId, actorId, key);
    const removed = await this.db.query<{ id: string }>(
      'DELETE FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2 RETURNING id',
      [userId, key],
    );
    if (removed.length) {
      await this.hooks.doAction('user.meta_deleted', { userId, key });
    }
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
