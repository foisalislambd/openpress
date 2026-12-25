import { AsyncLocalStorage } from 'node:async_hooks';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CoreRegistry } from '../core/core-registry';
import { DbService } from '../db/db.service';
import { isUndefinedColumn, isUndefinedTable, isUniqueViolation } from '../db/errors';
import { AuditService } from '../platform/audit.service';
import { PRIMARY_SITE_ID, currentSiteId } from '../sites/site-context';
import { ROLE_CAPABILITIES, RoleName, capabilitiesFor, type Capability } from './capabilities';
import { NETWORK_CAPABILITIES, hasAll, resolveCapabilities, withNetworkAdmin } from './capability-resolve';
import {
  type ManageAction,
  type UserStanding,
  canAssignRole,
  canEditGlobalSurface,
  canGrantCapabilities,
  canManageUser,
} from './auth-policy';
import { HooksService } from '../hooks/hooks.service';

const ROLE_SLUG = /^[A-Z][A-Z0-9_]{1,40}$/;
const BUILTIN = new Set<string>(Object.keys(ROLE_CAPABILITIES));

@Injectable()
export class CapabilitiesService {
  /**
   * Re-entrancy guard for the user_has_cap filter, scoped to the async
   * context of one request. A shared instance boolean would let
   * concurrent requests skip the filter while one is inside it.
   */
  private readonly capping = new AsyncLocalStorage<true>();
  /** Same re-entrancy guard for editable_roles. */
  private readonly editingRoles = new AsyncLocalStorage<true>();

  constructor(
    private db: DbService,
    private registry: CoreRegistry,
    private hooks: HooksService,
    private audit: AuditService,
  ) {}

  catalog() {
    const builtin = [...ROLE_CAPABILITIES.ADMIN];
    // Network capabilities come only from the networkAdmin flag. A
    // plugin registering one of these names must not make it
    // grantable through roles or per-user access.
    const registered = this.registry
      .capabilitiesFor()
      .filter((cap) => !(NETWORK_CAPABILITIES as readonly string[]).includes(cap.name));
    const names = new Set<string>([...builtin, ...registered.map((cap) => cap.name)]);
    return [...names].sort().map((name) => ({
      name,
      label: registered.find((cap) => cap.name === name)?.label ?? name.replaceAll('_', ' '),
      builtin: builtin.includes(name as Capability),
    }));
  }

  known(name: string) {
    return this.catalog().some((cap) => cap.name === name);
  }

  /**
   * Capabilities on the current site, with the plugin user_has_cap
   * deny-filter applied. Every allows* path goes through here so the
   * filter cannot be bypassed by choosing a different helper.
   */
  async list(userId: string) {
    const resolved = await this.resolve(userId);
    const raw = resolved?.capabilities ?? [];
    if (this.capping.getStore()) return raw;
    return this.capping.run(true, async () => {
      const kept: string[] = [];
      for (const capability of raw) {
        // role_has_cap (deny-only, core pipeline; excluded for plugins
        // like user_has_cap): the filter sees the single grant and may
        // only remove it — a result whose grants no longer contain the
        // capability drops it, anything malformed keeps the grant, and
        // no result can add a capability the role does not carry.
        const roleGrants = await this.hooks.applyFilters('role_has_cap', {
          grants: [capability],
          role: resolved?.role ?? null,
          cap: capability,
          userId,
        });
        const grants = Array.isArray(roleGrants)
          ? roleGrants
          : roleGrants && typeof roleGrants === 'object'
            ? (roleGrants as { grants?: unknown }).grants
            : undefined;
        if (Array.isArray(grants) && !grants.includes(capability)) continue;
        const next = await this.hooks.applyFilters('user_has_cap', {
          userId,
          capability,
          allowed: true,
        });
        if (next && typeof next === 'object' && (next as { allowed?: unknown }).allowed === false) {
          continue;
        }
        kept.push(capability);
      }
      return kept;
    });
  }

  /**
   * map_meta_cap (deny-only, core pipeline; excluded for plugins like
   * user_has_cap): maps one required capability to the primitive caps
   * that must all be held. The result is unioned with the original
   * cap, so a filter can only add requirements, never waive the cap
   * itself or grant anything.
   */
  async requiredCaps(userId: string, capability: string, objectId?: string) {
    if (this.capping.getStore()) return [capability];
    return this.capping.run(true, async () => {
      const result = await this.hooks.applyFilters('map_meta_cap', {
        caps: [capability],
        cap: capability,
        userId,
        objectId: objectId ?? null,
      });
      const raw = Array.isArray(result)
        ? result
        : result && typeof result === 'object'
          ? (result as { caps?: unknown }).caps
          : undefined;
      const required = new Set<string>([capability]);
      if (Array.isArray(raw)) {
        for (const cap of raw) {
          if (typeof cap === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(cap)) {
            required.add(cap);
          }
          if (required.size >= 20) break;
        }
      }
      return [...required];
    });
  }

  async allows(userId: string, capability: string) {
    const [held, required] = await Promise.all([
      this.list(userId),
      this.requiredCaps(userId, capability),
    ]);
    return hasAll(held, required);
  }

  async allowsAll(userId: string, capabilities: string[]) {
    const held = await this.list(userId);
    for (const capability of capabilities) {
      if (!hasAll(held, await this.requiredCaps(userId, capability))) return false;
    }
    return true;
  }

  async allowsAny(userId: string, capabilities: string[]) {
    const held = await this.list(userId);
    for (const capability of capabilities) {
      if (hasAll(held, await this.requiredCaps(userId, capability))) return true;
    }
    return false;
  }

  async assert(userId: string, capability: string) {
    if (!(await this.allows(userId, capability))) {
      throw new ForbiddenException(`Missing capability: ${capability}`);
    }
  }

  /**
   * Roles listed for editing/assignment (roles endpoint, assignable
   * check), through the editable_roles filter {roles[]} -> roles[].
   * The result is intersected with the stored roles: a plugin may
   * hide/reorder roles but cannot invent one or alter a role's
   * capabilities (the stored row is what comes back).
   */
  async roles() {
    const stored = await this.allRoles();
    if (this.editingRoles.getStore()) return stored;
    const result = await this.editingRoles.run(true, () =>
      this.hooks.applyFilters('editable_roles', { roles: stored }),
    );
    const raw = Array.isArray(result)
      ? result
      : result && typeof result === 'object'
        ? (result as { roles?: unknown }).roles
        : undefined;
    if (!Array.isArray(raw)) return stored;
    const bySlug = new Map(stored.map((role) => [role.slug, role]));
    const editable: typeof stored = [];
    for (const item of raw) {
      const slug =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? (item as { slug?: unknown }).slug
            : undefined;
      if (typeof slug !== 'string') continue;
      const role = bySlug.get(slug);
      if (role && !editable.includes(role)) editable.push(role);
    }
    return editable;
  }

  private async allRoles() {
    try {
      const rows = await this.db.query<{
        slug: string;
        label: string;
        capabilities: string[];
        builtin: boolean;
      }>('SELECT slug, label, capabilities, builtin FROM roles ORDER BY builtin DESC, slug ASC');
      if (rows.length) return rows;
    } catch (error) {
      if (!isUndefinedTable(error)) throw error;
    }
    return (Object.keys(ROLE_CAPABILITIES) as RoleName[]).map((slug) => ({
      slug,
      label: slug.charAt(0) + slug.slice(1).toLowerCase(),
      capabilities: [...ROLE_CAPABILITIES[slug]],
      builtin: true,
    }));
  }

  /** Capabilities a role slug carries; an empty stored set stays empty. */
  async roleCapabilities(slug: string): Promise<string[]> {
    try {
      const row = await this.db.one<{ capabilities: string[] | null }>(
        'SELECT capabilities FROM roles WHERE slug = $1',
        [slug],
      );
      if (row) return row.capabilities ?? [];
    } catch (error) {
      if (!isUndefinedTable(error)) throw error;
    }
    return capabilitiesFor(slug);
  }

  async createRole(actorId: string, label: string, slug: string, capabilities: string[]) {
    await this.assertGlobalSurface(actorId);
    const name = slug.trim().toUpperCase();
    if (!ROLE_SLUG.test(name) || BUILTIN.has(name)) {
      throw new BadRequestException('Choose a new role slug using letters, numbers, and underscores');
    }
    const caps = this.cleanCaps(capabilities);
    const actor = await this.standing(actorId, true);
    const decision = canGrantCapabilities(actor, caps);
    if (!decision.allowed) throw new ForbiddenException(decision.reason);
    let row;
    try {
      row = await this.db.one(
        `INSERT INTO roles (slug, label, capabilities, builtin)
         VALUES ($1, $2, $3::text[], false)
         RETURNING slug, label, capabilities, builtin`,
        [name, label.trim().slice(0, 80) || name, caps],
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('That role slug already exists');
      throw error;
    }
    await this.audit.record('role.created', { slug: name, capabilities: caps }, actorId);
    return row;
  }

  async updateRole(actorId: string, slug: string, input: { label?: string; capabilities?: string[] }) {
    await this.assertGlobalSurface(actorId);
    const current = await this.db.one<{ slug: string; builtin: boolean; capabilities: string[] }>(
      'SELECT slug, builtin, capabilities FROM roles WHERE slug = $1',
      [slug],
    );
    if (!current) throw new NotFoundException('Role not found');
    let capabilities = input.capabilities ? this.cleanCaps(input.capabilities) : current.capabilities;
    if (input.capabilities) {
      const actor = await this.standing(actorId, true);
      const decision = canGrantCapabilities(actor, capabilities);
      if (!decision.allowed) throw new ForbiddenException(decision.reason);
    }
    if (slug === 'ADMIN') {
      const required = new Set(ROLE_CAPABILITIES.ADMIN);
      capabilities = [...new Set([...capabilities, ...required])];
    }
    const label = input.label?.trim().slice(0, 80);
    const row = await this.db.one(
      `UPDATE roles
       SET label = COALESCE($2, label),
           capabilities = $3::text[],
           "updatedAt" = now()
       WHERE slug = $1
       RETURNING slug, label, capabilities, builtin`,
      [slug, label || null, capabilities],
    );
    await this.audit.record('role.updated', { slug, capabilities }, actorId);
    return row;
  }

  async deleteRole(actorId: string, slug: string) {
    await this.assertGlobalSurface(actorId);
    if (BUILTIN.has(slug)) throw new BadRequestException('Built-in roles cannot be deleted');
    const used = await this.db.one<{ count: number }>(
      `SELECT (
         (SELECT count(*)::int FROM users WHERE role = $1) +
         (SELECT count(*)::int FROM site_users WHERE role = $1)
       ) AS count`,
      [slug],
    );
    if ((used?.count ?? 0) > 0) throw new BadRequestException('Reassign users before deleting this role');
    const removed = await this.db.one('DELETE FROM roles WHERE slug = $1 AND builtin = false RETURNING slug', [slug]);
    if (!removed) throw new NotFoundException('Role not found');
    await this.audit.record('role.deleted', { slug }, actorId);
    return removed;
  }

  /**
   * The actor may assign a role only when the role's capabilities fit
   * inside the actor's own (administrators excepted). Checking only
   * for the literal ADMIN slug let an edit_users delegate hand out a
   * pre-existing all-capabilities custom role.
   */
  async assertAssignable(actorId: string, role: string) {
    if (!ROLE_SLUG.test(role)) throw new BadRequestException('Invalid role');
    const known = await this.roles();
    if (!known.some((item) => item.slug === role)) throw new BadRequestException('Unknown role');
    const actor = await this.standing(actorId, true);
    const decision = canAssignRole(actor, role, await this.roleCapabilities(role));
    if (!decision.allowed) throw new ForbiddenException(decision.reason);
  }

  async membership(userId: string) {
    const user = await this.readUser(userId);
    if (!user) return null;
    const siteRole = await this.siteRole(userId, user.role);
    return { role: user.role, siteRole, networkAdmin: user.networkAdmin, siteId: currentSiteId() };
  }

  /**
   * Facts the manage-user policy decides on. The actor's capabilities
   * go through the deny-filter; a target's are read raw so a plugin
   * deny cannot make a stronger user look manageable.
   */
  async standing(userId: string, filtered = false): Promise<UserStanding> {
    const user = await this.readUser(userId);
    if (!user) throw new NotFoundException('User not found');
    const siteId = currentSiteId();
    const [siteRole, primaryRole, resolved, primaryResolved] = await Promise.all([
      this.siteRoleFor(userId, user.role, siteId),
      this.siteRoleFor(userId, user.role, PRIMARY_SITE_ID),
      this.resolveFor(userId, siteId),
      this.resolveFor(userId, PRIMARY_SITE_ID),
    ]);
    return {
      id: userId,
      role: user.role,
      networkAdmin: user.networkAdmin,
      siteRole,
      primaryRole,
      capabilities: filtered ? await this.list(userId) : (resolved?.capabilities ?? []),
      primaryCapabilities: primaryResolved?.capabilities ?? [],
    };
  }

  /**
   * Gate every user-management operation: site membership, network
   * admin protection, and capability-subset rules live in
   * canManageUser. Returns both standings for callers that need them.
   */
  async assertCanManageUser(actorId: string, targetId: string, action: ManageAction) {
    const [actor, target] = await Promise.all([
      this.standing(actorId, true),
      this.standing(targetId),
    ]);
    const decision = canManageUser(actor, target, action, {
      isPrimarySite: currentSiteId() === PRIMARY_SITE_ID,
    });
    if (!decision.allowed) throw new ForbiddenException(decision.reason);
    return { actor, target };
  }

  /** Role definitions and core settings are global, not per-site. */
  async assertGlobalSurface(actorId: string) {
    const actor = await this.standing(actorId, true);
    const decision = canEditGlobalSurface(actor, {
      isPrimarySite: currentSiteId() === PRIMARY_SITE_ID,
    });
    if (!decision.allowed) throw new ForbiddenException(decision.reason);
    return actor;
  }

  async userAccess(userId: string) {
    const rows = await this.safeExtras(userId);
    return {
      grants: rows.filter((row) => row.granted).map((row) => row.capability),
      denies: rows.filter((row) => !row.granted).map((row) => row.capability),
    };
  }

  async setUserAccess(actorId: string, userId: string, grants: string[], denies: string[]) {
    const { actor } = await this.assertCanManageUser(actorId, userId, 'access');
    const grantSet = this.cleanCaps(grants);
    const denySet = this.cleanCaps(denies).filter((cap) => !grantSet.includes(cap));
    const decision = canGrantCapabilities(actor, grantSet);
    if (!decision.allowed) throw new ForbiddenException(decision.reason);
    const siteId = currentSiteId();
    await this.db.tx(async (sql) => {
      await sql.query('DELETE FROM user_capabilities WHERE "userId" = $1 AND "siteId" = $2', [userId, siteId]);
      for (const capability of grantSet) {
        await sql.query(
          'INSERT INTO user_capabilities ("siteId", "userId", capability, granted) VALUES ($1, $2, $3, true)',
          [siteId, userId, capability],
        );
      }
      for (const capability of denySet) {
        await sql.query(
          'INSERT INTO user_capabilities ("siteId", "userId", capability, granted) VALUES ($1, $2, $3, false)',
          [siteId, userId, capability],
        );
      }
    });
    await this.audit.record(
      'user.access_changed',
      { userId, siteId, grants: grantSet, denies: denySet },
      actorId,
    );
    return this.userAccess(userId);
  }

  private cleanCaps(values: string[]) {
    const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
    const network = unique.filter((cap) =>
      (NETWORK_CAPABILITIES as readonly string[]).includes(cap),
    );
    if (network.length) {
      throw new BadRequestException(`Network capability cannot be granted: ${network[0]}`);
    }
    const unknown = unique.filter((cap) => !this.known(cap));
    if (unknown.length) throw new BadRequestException(`Unknown capability: ${unknown[0]}`);
    return unique;
  }

  private async resolve(userId: string) {
    return this.resolveFor(userId, currentSiteId());
  }

  private async resolveFor(userId: string, siteId: string) {
    const user = await this.readUser(userId);
    if (!user) return null;
    const siteRole = await this.siteRoleFor(userId, user.role, siteId);
    try {
      const role = siteRole
        ? await this.db.one<{ capabilities: string[] | null }>(
            'SELECT capabilities FROM roles WHERE slug = $1',
            [siteRole],
          )
        : null;
      const extras = await this.safeExtrasFor(userId, siteId);
      // A stored role row is authoritative even when its capability
      // set is empty; code defaults apply only when no row exists.
      const roleCapabilities = siteRole
        ? role
          ? (role.capabilities ?? [])
          : capabilitiesFor(siteRole)
        : [];
      const resolved = resolveCapabilities({
        role: siteRole ?? '',
        roleCapabilities,
        protectedCapabilities: siteRole === 'ADMIN' ? ROLE_CAPABILITIES.ADMIN : [],
        grants: extras.filter((row) => row.granted).map((row) => row.capability),
        denies: extras.filter((row) => !row.granted).map((row) => row.capability),
      });
      return {
        role: siteRole ?? user.role,
        networkAdmin: user.networkAdmin,
        capabilities: withNetworkAdmin(resolved, user.networkAdmin),
      };
    } catch (error) {
      if (!isUndefinedTable(error) && !isUndefinedColumn(error)) throw error;
      return {
        role: user.role,
        networkAdmin: user.networkAdmin,
        capabilities: withNetworkAdmin(capabilitiesFor(user.role), user.networkAdmin),
      };
    }
  }

  private async readUser(userId: string) {
    try {
      return await this.db.one<{ role: string; networkAdmin: boolean }>(
        'SELECT role, "networkAdmin" FROM users WHERE id = $1',
        [userId],
      );
    } catch (error) {
      if (!isUndefinedColumn(error)) throw error;
      const row = await this.db.one<{ role: string }>('SELECT role FROM users WHERE id = $1', [userId]);
      return row ? { role: row.role, networkAdmin: row.role === 'ADMIN' } : null;
    }
  }

  private async siteRole(userId: string, fallbackRole: string) {
    return this.siteRoleFor(userId, fallbackRole, currentSiteId());
  }

  private async siteRoleFor(userId: string, fallbackRole: string, siteId: string) {
    try {
      const row = await this.db.one<{ role: string }>(
        'SELECT role FROM site_users WHERE "siteId" = $1 AND "userId" = $2',
        [siteId, userId],
      );
      if (row?.role) return row.role;
    } catch (error) {
      if (!isUndefinedTable(error)) throw error;
      return fallbackRole;
    }
    return siteId === PRIMARY_SITE_ID ? fallbackRole : null;
  }

  private async safeExtras(userId: string) {
    return this.safeExtrasFor(userId, currentSiteId());
  }

  private async safeExtrasFor(userId: string, siteId: string) {
    try {
      return await this.db.query<{ capability: string; granted: boolean }>(
        'SELECT capability, granted FROM user_capabilities WHERE "userId" = $1 AND "siteId" = $2',
        [userId, siteId],
      );
    } catch (error) {
      if (!isUndefinedTable(error) && !isUndefinedColumn(error)) throw error;
      if (isUndefinedColumn(error)) {
        return this.db.query<{ capability: string; granted: boolean }>(
          'SELECT capability, granted FROM user_capabilities WHERE "userId" = $1',
          [userId],
        );
      }
      return [];
    }
  }
}

export type { Capability };
