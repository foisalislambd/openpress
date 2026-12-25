import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Db, DbService } from '../db/db.service';
import { isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { AuditService } from '../platform/audit.service';
import { CapabilitiesService } from './capabilities.service';
import { HooksService } from '../hooks/hooks.service';
import { MailService } from '../jobs/mail.service';
import { LoginDto, RegisterDto } from './auth.dto';
import { hashRefreshToken } from './refresh-token';
import { hashPassword, hashResetToken, verifyPasswordUpgradable } from './password';
import { ensureAuthSchema } from './auth-schema';
import {
  firstWebOrigin,
  lockoutMs,
  normalizeEmail,
  refreshTtlSeconds,
  resolveDefaultRole,
  sessionExpired,
} from './auth-policy';

const PUBLIC_USER = `id, email, name, role, "avatarUrl", bio, "createdAt"`;

/** Compared against when the account does not exist, so login timing
 * does not reveal whether an email is registered. */
const DUMMY_PASSWORD_HASH = '$2b$10$FkYLKPTnCHkKVxhIWStQkODsD5w/RvMnlxhVGMwSelPm5.CDckaXq';

/** A just-rotated refresh token presented again inside this window is
 * a concurrent-tab race, not reuse; outside it, reuse revokes. */
const REFRESH_GRACE_MS = 30_000;
const MFA_MAX_ATTEMPTS = 5;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

type PublicUser = {
  id: string;
  email: string;
  name: string;
  role: string;
  avatarUrl: string | null;
  bio: string | null;
  createdAt: Date;
};

type AuthUser = PublicUser & { passwordHash: string };

@Injectable()
export class AuthService {
  private readonly refreshSecret: string;
  /** Fallback lockout counters when the attempts table is unavailable. */
  private readonly memoryAttempts = new Map<string, { failures: number; lockedUntil: number }>();

  constructor(
    private db: DbService,
    private jwt: JwtService,
    private audit: AuditService,
    private caps: CapabilitiesService,
    private hooks: HooksService,
    private mail: MailService,
    config: ConfigService,
  ) {
    this.refreshSecret =
      config.get<string>('JWT_REFRESH_SECRET') ?? 'openpress-dev-refresh';
  }

  async register(dto: RegisterDto, meta?: SessionMeta) {
    const email = normalizeEmail(dto.email);
    const passwordHash = await hashPassword(dto.password);
    await ensureAuthSchema(this.db);
    let user: AuthUser | null;
    try {
      user = await this.db.tx(async (sql) => {
        // One registration at a time, so two first signups cannot both become admin.
        await sql.query('SELECT pg_advisory_xact_lock($1::bigint)', [84215045]);
        const counted = await sql.one<{ count: number }>(
          'SELECT count(*)::int AS count FROM users',
        );
        const userCount = counted?.count ?? 0;

        // After the first (admin) account, public registration must be
        // explicitly enabled in settings.
        let role = 'ADMIN';
        if (userCount > 0) {
          const setting = await sql.one<{ value: unknown }>(
            'SELECT value FROM settings WHERE key = $1',
            ['allowRegistration'],
          );
          if (setting?.value !== true) {
            throw new ForbiddenException(
              'Registration is disabled. Ask an administrator to create your account.',
            );
          }
          role = await this.defaultRole(sql);
        }

        const existing = await sql.one<{ id: string }>(
          'SELECT id FROM users WHERE lower(email) = $1',
          [email],
        );
        if (existing) throw new ConflictException('Email already registered');

        return sql.one<AuthUser>(
          `INSERT INTO users (id, email, name, "passwordHash", role, "networkAdmin", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, now())
           RETURNING id, email, role`,
          [
            newId(),
            email,
            dto.name.trim().slice(0, 80),
            passwordHash,
            role,
            // The first account owns the network; without this the
            // network features are unreachable on a fresh install.
            userCount === 0,
          ],
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Email already registered');
      }
      throw error;
    }
    if (!user) throw new ConflictException('Email already registered');
    await this.audit.record('auth.register', { email: user.email, role: user.role }, user.id);
    await this.hooks.doAction('user_register', { id: user.id, email: user.email, role: user.role });
    return this.issueTokens(user.id, user.email, user.role, meta);
  }

  async login(dto: LoginDto, meta?: SessionMeta) {
    const email = normalizeEmail(dto.email);
    await this.assertNotLockedOut(email);
    const gate = await this.hooks.applyFilters('authenticate', { email, ok: true });
    if (gate && typeof gate === 'object' && (gate as { ok?: unknown }).ok === false) {
      await this.audit.record('auth.login_failed', { email, ip: meta?.ip, userAgent: meta?.userAgent });
      await this.hooks.doAction('wp_login_failed', { email });
      throw new UnauthorizedException('Invalid credentials');
    }
    const user = await this.db.one<AuthUser>(
      'SELECT id, email, role, "passwordHash" FROM users WHERE lower(email) = $1',
      [email],
    );
    const checked = await verifyPasswordUpgradable(
      dto.password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !checked.ok) {
      await this.recordLoginFailure(email);
      await this.audit.record('auth.login_failed', { email, ip: meta?.ip, userAgent: meta?.userAgent });
      await this.hooks.doAction('wp_login_failed', { email });
      throw new UnauthorizedException('Invalid credentials');
    }
    await this.clearLoginFailures(email);
    if (checked.upgrade) {
      await this.db.query('UPDATE users SET "passwordHash" = $2 WHERE id = $1', [
        user.id,
        await hashPassword(dto.password),
      ]);
    }
    const totp = await this.db.one<{ enabled: boolean }>(
      'SELECT enabled FROM user_totp WHERE "userId" = $1',
      [user.id],
    );
    if (totp?.enabled) {
      await ensureAuthSchema(this.db);
      const jti = randomBytes(16).toString('hex');
      await this.db.query(
        `INSERT INTO auth_mfa_tickets (jti, "userId", "expiresAt")
         VALUES ($1, $2, now() + interval '5 minutes')`,
        [jti, user.id],
      );
      const ticket = this.jwt.sign(
        { sub: user.id, email: user.email, role: user.role, purpose: 'mfa', jti },
        { expiresIn: '5m' },
      );
      return { mfaRequired: true as const, ticket };
    }
    await this.audit.record('auth.login', { email: user.email, ip: meta?.ip }, user.id);
    await this.hooks.doAction('wp_login', { id: user.id, email: user.email, role: user.role });
    return this.issueTokens(user.id, user.email, user.role, meta);
  }

  async confirmMfa(ticket: string, code: string, verify: (userId: string, code: string) => Promise<boolean>, meta?: SessionMeta) {
    let payload: { sub: string; email: string; role: string; purpose?: string; jti?: string };
    try {
      payload = this.jwt.verify(ticket);
    } catch {
      throw new UnauthorizedException('Sign-in expired. Enter your password again.');
    }
    if (payload.purpose !== 'mfa' || !payload.jti) {
      throw new UnauthorizedException('Sign-in expired. Enter your password again.');
    }
    await ensureAuthSchema(this.db);
    const row = await this.db.one<{ attempts: number }>(
      `SELECT attempts FROM auth_mfa_tickets
       WHERE jti = $1 AND "userId" = $2 AND "expiresAt" > now()`,
      [payload.jti, payload.sub],
    );
    if (!row || row.attempts >= MFA_MAX_ATTEMPTS) {
      throw new UnauthorizedException('Sign-in expired. Enter your password again.');
    }
    if (!(await verify(payload.sub, code))) {
      const updated = await this.db.one<{ attempts: number }>(
        'UPDATE auth_mfa_tickets SET attempts = attempts + 1 WHERE jti = $1 RETURNING attempts',
        [payload.jti],
      );
      if ((updated?.attempts ?? MFA_MAX_ATTEMPTS) >= MFA_MAX_ATTEMPTS) {
        await this.db.query('DELETE FROM auth_mfa_tickets WHERE jti = $1', [payload.jti]);
      }
      await this.audit.record('auth.mfa_failed', { email: payload.email, ip: meta?.ip }, payload.sub);
      throw new UnauthorizedException('That code did not match');
    }
    // Single use: only the request that deletes the ticket proceeds.
    const consumed = await this.db.one<{ jti: string }>(
      'DELETE FROM auth_mfa_tickets WHERE jti = $1 AND "userId" = $2 RETURNING jti',
      [payload.jti, payload.sub],
    );
    if (!consumed) throw new UnauthorizedException('Sign-in expired. Enter your password again.');
    await this.audit.record('auth.login', { email: payload.email, mfa: true, ip: meta?.ip }, payload.sub);
    await this.hooks.doAction('wp_login', { id: payload.sub, email: payload.email, role: payload.role });
    return this.issueTokens(payload.sub, payload.email, payload.role, meta);
  }

  async refresh(refreshToken: string, meta?: SessionMeta) {
    let payload: { sub: string; sid?: string; purpose?: string };
    try {
      payload = this.jwt.verify(refreshToken, { secret: this.refreshSecret });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (!payload.sid || payload.purpose !== 'refresh') {
      throw new UnauthorizedException('Invalid refresh token');
    }
    await ensureAuthSchema(this.db);
    const session = await this.db.one<{
      id: string;
      userId: string;
      createdAt: Date;
      refreshHash: string | null;
      prevRefreshHash: string | null;
      rotatedAt: Date | null;
      revokedAt: Date | null;
    }>(
      `SELECT id, "userId", "createdAt", "refreshHash", "prevRefreshHash", "rotatedAt", "revokedAt"
       FROM user_sessions WHERE id = $1`,
      [payload.sid],
    );
    const user = await this.db.one<AuthUser>(
      'SELECT id, email, role FROM users WHERE id = $1',
      [payload.sub],
    );
    if (!session || !user || session.userId !== user.id || session.revokedAt) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (sessionExpired(session.createdAt)) {
      await this.db.query(
        'UPDATE user_sessions SET "revokedAt" = now() WHERE id = $1 AND "revokedAt" IS NULL',
        [session.id],
      );
      throw new UnauthorizedException('Session expired. Sign in again.');
    }
    const presented = hashRefreshToken(refreshToken);
    const tokens = this.signSession(
      user.id,
      user.email,
      user.role,
      payload.sid,
      refreshTtlSeconds(session.createdAt),
    );
    const nextHash = hashRefreshToken(tokens.refreshToken);
    let rotated: { id: string } | null = null;
    if (session.refreshHash && presented === session.refreshHash) {
      rotated = await this.db.one<{ id: string }>(
        `UPDATE user_sessions
         SET "prevRefreshHash" = "refreshHash", "refreshHash" = $3,
             "rotatedAt" = now(), "lastSeenAt" = now()
         WHERE id = $1 AND "refreshHash" = $2 AND "revokedAt" IS NULL
         RETURNING id`,
        [session.id, presented, nextHash],
      );
    } else if (
      session.prevRefreshHash &&
      presented === session.prevRefreshHash &&
      session.rotatedAt &&
      Date.now() - new Date(session.rotatedAt).getTime() <= REFRESH_GRACE_MS
    ) {
      // Concurrent refresh from another tab holding the previous
      // token: rotate again instead of treating it as theft.
      rotated = await this.db.one<{ id: string }>(
        `UPDATE user_sessions
         SET "prevRefreshHash" = "refreshHash", "refreshHash" = $3,
             "rotatedAt" = now(), "lastSeenAt" = now()
         WHERE id = $1 AND "prevRefreshHash" = $2 AND "revokedAt" IS NULL
         RETURNING id`,
        [session.id, presented, nextHash],
      );
    }
    if (!rotated) {
      // A validly signed refresh token that is neither current nor in
      // the grace window was rotated out earlier: treat presentation
      // as token reuse and kill the whole session.
      await this.db.query(
        'UPDATE user_sessions SET "revokedAt" = now() WHERE id = $1 AND "revokedAt" IS NULL',
        [session.id],
      );
      await this.audit.record('auth.session_reuse', { sessionId: session.id, ip: meta?.ip }, user.id);
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (meta?.userAgent || meta?.ip) {
      await this.db.query(
        `UPDATE user_sessions
         SET "userAgent" = COALESCE($2, "userAgent"), ip = COALESCE($3, ip)
         WHERE id = $1`,
        [payload.sid, meta.userAgent?.slice(0, 300) ?? null, meta.ip?.slice(0, 64) ?? null],
      );
    }
    return tokens;
  }

  async revokePresented(tokens: Array<string | undefined>) {
    await ensureAuthSchema(this.db).catch(() => undefined);
    for (const token of tokens) {
      if (!token) continue;
      // Only a still-valid token may end its session; an expired one
      // proves nothing and must not force-logout anyone.
      const access = this.readValidToken(token);
      if (access?.purpose === 'access' && access.sid && access.sub) {
        await this.revokeSessionRow(access.sid, access.sub);
        continue;
      }
      const refresh = this.readValidToken(token, this.refreshSecret);
      if (refresh?.purpose === 'refresh' && refresh.sid && refresh.sub) {
        const presented = hashRefreshToken(token);
        const session = await this.db.one<{ id: string }>(
          `SELECT id FROM user_sessions
           WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
             AND ("refreshHash" = $3 OR "prevRefreshHash" = $3)`,
          [refresh.sid, refresh.sub, presented],
        ).catch(() => null);
        if (session) await this.revokeSessionRow(refresh.sid, refresh.sub);
      }
    }
  }

  private async revokeSessionRow(sid: string, userId: string) {
    const revoked = await this.db.one<{ id: string }>(
      `UPDATE user_sessions SET "revokedAt" = now()
       WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
       RETURNING id`,
      [sid, userId],
    );
    if (revoked) {
      await this.audit.record('auth.logout', { sessionId: sid }, userId);
      await this.hooks.doAction('wp_logout', { userId });
    }
  }

  /**
   * Resolve an OAuth profile to a local account.
   *
   * - An already-linked identity signs in as its owner.
   * - With linkUserId (a signed-in user started the flow), the
   *   identity attaches to that account and no other.
   * - An email match auto-links only to an unprivileged account, with
   *   an audit record and a notification email. Privileged accounts
   *   must link explicitly while signed in.
   * - A brand-new email honours allowRegistration and defaultRole,
   *   except on an empty install where it becomes the first
   *   administrator (and network admin), like first registration.
   */
  async linkExternalUser(
    provider: string,
    profile: { id: string; email: string; name: string },
    linkUserId?: string,
  ) {
    const email = normalizeEmail(profile.email);
    await ensureAuthSchema(this.db);
    const linked = await this.db.one<{ userId: string }>(
      'SELECT "userId" FROM oauth_identities WHERE provider = $1 AND "providerUserId" = $2',
      [provider, profile.id],
    );
    if (linked) {
      if (linkUserId && linked.userId !== linkUserId) {
        throw new ConflictException('That provider account is already linked to another user');
      }
      const user = await this.db.one<AuthUser>('SELECT id, email, role FROM users WHERE id = $1', [linked.userId]);
      if (!user) throw new UnauthorizedException();
      return user;
    }

    if (linkUserId) {
      const user = await this.db.one<AuthUser>('SELECT id, email, role FROM users WHERE id = $1', [linkUserId]);
      if (!user) throw new UnauthorizedException();
      await this.insertIdentity(provider, profile.id, user.id, email);
      await this.audit.record('auth.oauth_linked', { provider, email }, user.id);
      return user;
    }

    const existing = await this.db.one<AuthUser & { networkAdmin: boolean; siteAdmin: boolean }>(
      `SELECT u.id, u.email, u.role, u."networkAdmin",
              EXISTS (SELECT 1 FROM site_users su WHERE su."userId" = u.id AND su.role = 'ADMIN') AS "siteAdmin"
       FROM users u WHERE lower(u.email) = $1`,
      [email],
    );
    if (existing) {
      if (existing.networkAdmin || existing.role === 'ADMIN' || existing.siteAdmin) {
        throw new ForbiddenException(
          'An administrator account uses this email. Sign in with your password first, then link this provider from your profile.',
        );
      }
      await this.insertIdentity(provider, profile.id, existing.id, email);
      await this.audit.record('auth.oauth_linked', { provider, email, auto: true }, existing.id);
      await this.notify(
        existing.email,
        'A sign-in provider was linked to your account',
        `A ${provider} account with this email address was just linked to your OpenPress account and used to sign in. If this was not you, change your password and contact an administrator.`,
      );
      return existing;
    }

    const passwordHash = await hashPassword(newId());
    const user = await this.db.tx(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock($1::bigint)', [84215045]);
      const counted = await sql.one<{ count: number }>('SELECT count(*)::int AS count FROM users');
      const userCount = counted?.count ?? 0;
      let role = 'ADMIN';
      if (userCount > 0) {
        const setting = await sql.one<{ value: unknown }>(
          'SELECT value FROM settings WHERE key = $1',
          ['allowRegistration'],
        );
        if (setting?.value !== true) {
          throw new ForbiddenException(
            'Registration is disabled. Ask an administrator to create your account.',
          );
        }
        role = await this.defaultRole(sql);
      }
      const created = await sql.one<AuthUser>(
        `INSERT INTO users (id, email, name, "passwordHash", role, "networkAdmin", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, now())
         RETURNING id, email, role`,
        [newId(), email, profile.name.slice(0, 80), passwordHash, role, userCount === 0],
      );
      if (!created) throw new UnauthorizedException();
      await sql.query(
        `INSERT INTO oauth_identities (id, "userId", provider, "providerUserId", email)
         VALUES ($1, $2, $3, $4, $5)`,
        [newId(), created.id, provider, profile.id, email],
      );
      return created;
    });
    await this.audit.record('auth.register', { email: user.email, role: user.role, provider }, user.id);
    await this.audit.record('auth.oauth', { provider, email: user.email }, user.id);
    return user;
  }

  private async insertIdentity(provider: string, providerUserId: string, userId: string, email: string) {
    await this.db.query(
      `INSERT INTO oauth_identities (id, "userId", provider, "providerUserId", email)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider, "providerUserId") DO NOTHING`,
      [newId(), userId, provider, providerUserId, email],
    );
    const owner = await this.db.one<{ userId: string }>(
      'SELECT "userId" FROM oauth_identities WHERE provider = $1 AND "providerUserId" = $2',
      [provider, providerUserId],
    );
    if (!owner || owner.userId !== userId) {
      throw new ConflictException('That provider account is already linked to another user');
    }
  }

  /**
   * Enumeration-safe password reset request: the response is the same
   * whether or not the account exists. The token is stored hashed,
   * expires in an hour, and is single-use.
   */
  async forgotPassword(emailInput: string) {
    const email = normalizeEmail(emailInput);
    const generic = {
      ok: true,
      message: 'If an account uses that email, a password reset link is on its way.',
    };
    const user = await this.db.one<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE lower(email) = $1',
      [email],
    );
    if (!user) return generic;
    try {
      await ensureAuthSchema(this.db);
      const token = randomBytes(32).toString('base64url');
      await this.db.query('DELETE FROM password_reset_tokens WHERE "userId" = $1', [user.id]);
      await this.db.query(
        `INSERT INTO password_reset_tokens (id, "userId", "tokenHash", "expiresAt")
         VALUES ($1, $2, $3, $4)`,
        [newId(), user.id, hashResetToken(token), new Date(Date.now() + RESET_TOKEN_TTL_MS)],
      );
      const link = `${firstWebOrigin(process.env.WEB_ORIGIN)}/admin/reset-password?token=${token}`;
      const sent = await this.mail.send(
        user.email,
        'Reset your OpenPress password',
        `Someone asked to reset the password for this account.\n\nOpen this link within one hour to choose a new password:\n${link}\n\nIf this was not you, ignore this email; your password stays unchanged.`,
      );
      // The queued copy contains the live reset link; once the mail
      // is actually sent it must not linger in the queue table. A
      // still-queued mail (no SMTP yet) is kept for delivery.
      if (sent.status === 'SENT') {
        await this.db.query('DELETE FROM mail_queue WHERE id = $1', [sent.id]).catch(() => undefined);
      }
      await this.audit.record('auth.password_reset_requested', { email: user.email }, user.id);
    } catch {
      // Never reveal account existence or mail state to the caller.
      await this.audit
        .record('auth.password_reset_failed', { email: user.email }, user.id)
        .catch(() => undefined);
    }
    return generic;
  }

  async resetPassword(token: string, password: string) {
    await ensureAuthSchema(this.db);
    const passwordHash = await hashPassword(password);
    const user = await this.db.tx(async (sql) => {
      const row = await sql.one<{ userId: string }>(
        `DELETE FROM password_reset_tokens
         WHERE "tokenHash" = $1 AND "expiresAt" > now()
         RETURNING "userId"`,
        [hashResetToken(token)],
      );
      if (!row) throw new BadRequestException('That reset link is invalid or has expired');
      const updated = await sql.one<{ id: string; email: string }>(
        `UPDATE users SET "passwordHash" = $2, "updatedAt" = now()
         WHERE id = $1 RETURNING id, email`,
        [row.userId, passwordHash],
      );
      if (!updated) throw new BadRequestException('That reset link is invalid or has expired');
      await sql.query('DELETE FROM password_reset_tokens WHERE "userId" = $1', [updated.id]);
      await this.revokeCredentialsWith(sql, updated.id);
      return updated;
    });
    await this.audit.record('auth.password_reset', { email: user.email }, user.id);
    await this.notify(
      user.email,
      'Your OpenPress password was changed',
      'Your password was just reset and all sessions, API keys, and application passwords were revoked. If this was not you, contact an administrator immediately.',
    );
    return { ok: true };
  }

  async updateProfile(
    userId: string,
    input: { name?: string; bio?: string; password?: string },
    options: { currentSessionId?: string } = {},
  ) {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.name) add('name', input.name.trim().slice(0, 80));
    if (input.bio !== undefined) add('bio', input.bio.slice(0, 1000));
    if (input.password) add('"passwordHash"', await hashPassword(input.password));
    sets.push('"updatedAt" = now()');
    params.push(userId);
    const user = await this.db.one<PublicUser>(
      `UPDATE users SET ${sets.join(', ')}
       WHERE id = $${params.length}
       RETURNING ${PUBLIC_USER}`,
      params,
    );
    if (!user) throw new UnauthorizedException();
    if (input.password) {
      // A password change must evict anyone who got in with the old
      // one: other sessions, API keys, and application passwords die.
      await this.revokeAllCredentials(userId, options.currentSessionId);
      await this.audit.record('auth.password_changed', { email: user.email }, userId);
      await this.notify(
        user.email,
        'Your OpenPress password was changed',
        'Your password was just changed and other sessions, API keys, and application passwords were revoked. If this was not you, contact an administrator immediately.',
      );
    } else {
      await this.audit.record('auth.profile_updated', { email: user.email }, userId);
    }
    return user;
  }

  /** Revoke sessions (except keepSessionId), API keys, app passwords. */
  async revokeAllCredentials(userId: string, keepSessionId?: string) {
    await this.revokeCredentialsWith(this.db, userId, keepSessionId);
  }

  private async revokeCredentialsWith(sql: Db, userId: string, keepSessionId?: string) {
    if (keepSessionId) {
      await sql.query(
        `UPDATE user_sessions SET "revokedAt" = now()
         WHERE "userId" = $1 AND id <> $2 AND "revokedAt" IS NULL`,
        [userId, keepSessionId],
      );
    } else {
      await sql.query(
        `UPDATE user_sessions SET "revokedAt" = now()
         WHERE "userId" = $1 AND "revokedAt" IS NULL`,
        [userId],
      );
    }
    await sql.query('DELETE FROM api_keys WHERE "userId" = $1', [userId]);
    await sql.query('DELETE FROM application_passwords WHERE "userId" = $1', [userId]);
  }

  async notifyPasswordChanged(email: string) {
    await this.notify(
      email,
      'Your OpenPress password was changed',
      'An administrator changed your password and revoked your sessions, API keys, and application passwords. If you did not expect this, contact an administrator.',
    );
  }

  private async notify(to: string, subject: string, body: string) {
    try {
      await this.mail.send(to, subject, body);
    } catch {
      // Notification is best-effort; the security action already happened.
    }
  }

  async me(userId: string) {
    const user = await this.db.one<PublicUser>(
      `SELECT ${PUBLIC_USER} FROM users WHERE id = $1`,
      [userId],
    );
    if (!user) throw new UnauthorizedException();
    const membership = await this.caps.membership(userId);
    return {
      ...user,
      role: membership?.siteRole ?? user.role,
      networkAdmin: membership?.networkAdmin ?? false,
      capabilities: await this.caps.list(userId),
    };
  }

  async issueTokens(sub: string, email: string, role: string, meta?: SessionMeta) {
    await ensureAuthSchema(this.db);
    await this.ensureNetworkAdminExists();
    const sid = newId();
    const tokens = this.signSession(sub, email, role, sid);
    await this.db.query(
      `INSERT INTO user_sessions (id, "userId", "userAgent", ip, "refreshHash")
       VALUES ($1, $2, $3, $4, $5)`,
      [
        sid,
        sub,
        meta?.userAgent?.slice(0, 300) ?? null,
        meta?.ip?.slice(0, 64) ?? null,
        hashRefreshToken(tokens.refreshToken),
      ],
    );
    return tokens;
  }

  private signSession(
    sub: string,
    email: string,
    role: string,
    sid: string,
    refreshTtl = 7 * 24 * 60 * 60,
  ) {
    const payload = { sub, email, role, sid, purpose: 'access' as const };
    return {
      accessToken: this.jwt.sign(payload),
      refreshToken: this.jwt.sign(
        { ...payload, purpose: 'refresh' as const, jti: randomBytes(16).toString('hex') },
        {
          secret: this.refreshSecret,
          expiresIn: refreshTtl,
        },
      ),
      user: { id: sub, email, role },
    };
  }

  private readValidToken(token: string, secret?: string) {
    try {
      return this.jwt.verify<{ sub?: string; sid?: string; purpose?: string }>(
        token,
        secret ? { secret } : undefined,
      );
    } catch {
      return null;
    }
  }

  private async defaultRole(sql: Db) {
    const setting = await sql.one<{ value: unknown }>(
      'SELECT value FROM settings WHERE key = $1',
      ['defaultRole'],
    );
    let known: string[] = [];
    try {
      const rows = await sql.query<{ slug: string }>('SELECT slug FROM roles');
      known = rows.map((row) => row.slug);
    } catch {
      known = [];
    }
    if (!known.length) known = ['ADMIN', 'EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'];
    return resolveDefaultRole(setting?.value, known);
  }

  /**
   * Installs created before networkAdmin was set on the first account
   * can have zero network admins, which makes every network feature
   * unreachable. Promote the earliest administrator, once.
   */
  private async ensureNetworkAdminExists() {
    try {
      await ensureAuthSchema(this.db);
      await this.db.query(
        `UPDATE users SET "networkAdmin" = true
         WHERE id = (
           SELECT id FROM users WHERE role = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1
         )
         AND NOT EXISTS (SELECT 1 FROM users WHERE "networkAdmin" = true)`,
      );
    } catch {
      // Best-effort backfill; login must not fail because of it.
    }
  }

  private async assertNotLockedOut(email: string) {
    const lockedUntil = await this.lockedUntil(email);
    if (lockedUntil && lockedUntil > Date.now()) {
      throw new HttpException(
        'Too many failed sign-in attempts. Wait a few minutes and try again.',
        429,
      );
    }
  }

  private async lockedUntil(email: string): Promise<number | null> {
    try {
      await ensureAuthSchema(this.db);
      const row = await this.db.one<{ lockedUntil: Date | null }>(
        'SELECT "lockedUntil" FROM auth_login_attempts WHERE key = $1',
        [email],
      );
      return row?.lockedUntil ? new Date(row.lockedUntil).getTime() : null;
    } catch {
      return this.memoryAttempts.get(email)?.lockedUntil ?? null;
    }
  }

  private async recordLoginFailure(email: string) {
    try {
      await ensureAuthSchema(this.db);
      const row = await this.db.one<{ failures: number }>(
        `INSERT INTO auth_login_attempts (key, failures, "updatedAt")
         VALUES ($1, 1, now())
         ON CONFLICT (key) DO UPDATE
           SET failures = auth_login_attempts.failures + 1, "updatedAt" = now()
         RETURNING failures`,
        [email],
      );
      const lock = lockoutMs(row?.failures ?? 1);
      if (lock > 0) {
        await this.db.query(
          'UPDATE auth_login_attempts SET "lockedUntil" = $2 WHERE key = $1',
          [email, new Date(Date.now() + lock)],
        );
      }
    } catch {
      const entry = this.memoryAttempts.get(email) ?? { failures: 0, lockedUntil: 0 };
      entry.failures += 1;
      const lock = lockoutMs(entry.failures);
      if (lock > 0) entry.lockedUntil = Date.now() + lock;
      this.memoryAttempts.set(email, entry);
    }
  }

  private async clearLoginFailures(email: string) {
    this.memoryAttempts.delete(email);
    try {
      await this.db.query('DELETE FROM auth_login_attempts WHERE key = $1', [email]);
    } catch {
      // The in-memory copy is already clear.
    }
  }
}


export interface SessionMeta {
  userAgent?: string;
  ip?: string;
}
