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
import { isSafeAvatarUrl } from './auth-policy';
import { currentSiteId } from '../sites/site-context';
import {
  filterAvatarUrl,
  filterHookMail,
  hookDenied,
  hookText,
  mergeHookErrors,
  safeRedirectPath,
} from './user-hooks';
import { normalizeAvatarRating } from '../comments/comment-policy';
import { authorSlugBase, normalizeWebsite } from '../users/profile-policy';
import {
  normalizeGraceDays,
  normalizeRequiredRoles,
  twoFactorDecision,
  type TwoFactorDecision,
} from './two-factor-policy';
import {
  firstWebOrigin,
  lockoutMs,
  normalizeEmail,
  refreshTtlSeconds,
  resolveDefaultRole,
  sessionExpired,
} from './auth-policy';

const PUBLIC_USER = `id, email, name, "displayName", nickname, "firstName", "lastName",
  website, slug, role, "avatarUrl", "avatarRating", bio, "emailVerifiedAt", "pendingEmail", "createdAt"`;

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
  pendingEmail: string | null;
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
    // registration.errors: core errors are a floor (a plugin may add
    // errors, never waive core validation). The dto in the payload
    // never carries the password.
    const coreErrors: string[] = [];
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizeEmail(dto.email))) {
      coreErrors.push('Enter a valid email address');
    }
    if (!dto.name?.trim() || dto.name.trim().length < 2) {
      coreErrors.push('Enter your name');
    }
    if (!dto.password || dto.password.length < 8) {
      coreErrors.push('Password must be at least 8 characters');
    }
    const safeDto = { email: normalizeEmail(dto.email), name: dto.name?.trim() ?? '' };
    const errors = mergeHookErrors(
      coreErrors,
      await this.hooks.applyFilters('registration.errors', {
        errors: [...coreErrors],
        dto: { ...safeDto },
      }),
    );
    if (errors.length) throw new BadRequestException(errors.join('; '));
    // user.before_register: dto (no password) -> dto | false veto.
    // A returned dto may adjust email/name; both are re-validated and
    // anything malformed keeps the original value.
    const before: unknown = await this.hooks.applyFilters('user.before_register', {
      ...safeDto,
    });
    if (before === false) {
      throw new ForbiddenException('Registration was blocked');
    }
    if (before && typeof before === 'object') {
      const record = before as Record<string, unknown>;
      if (typeof record.email === 'string') {
        const nextEmail = normalizeEmail(record.email);
        if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(nextEmail)) safeDto.email = nextEmail;
      }
      if (typeof record.name === 'string' && record.name.trim().length >= 2) {
        safeDto.name = record.name.trim().slice(0, 80);
      }
    }
    const email = safeDto.email;
    const name = safeDto.name;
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

        const verifySetting = await sql.one<{ value: unknown }>(
          'SELECT value FROM settings WHERE key = $1',
          ['registrationEmailVerification'],
        );
        const needsVerification = userCount > 0 && verifySetting?.value === true;
        const slug = await this.allocateAuthorSlug(sql, name);
        const created = await sql.one<AuthUser & { needsVerification: boolean }>(
          `INSERT INTO users (id, email, name, slug, "passwordHash", role, "networkAdmin", "emailVerifiedAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
           RETURNING id, email, role`,
          [
            newId(),
            email,
            name.trim().slice(0, 80),
            slug,
            passwordHash,
            role,
            // The first account owns the network; without this the
            // network features are unreachable on a fresh install.
            userCount === 0,
            needsVerification ? null : new Date(),
          ],
        );
        return created ? { ...created, needsVerification } : created;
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
    await this.hooks.doAction('user.registered', { id: user.id, email: user.email, role: user.role });
    if ((user as { needsVerification?: boolean }).needsVerification) {
      await this.sendEmailVerification(user.id, user.email);
      return {
        verificationRequired: true as const,
        message: 'Check your email to verify your account before signing in.',
      };
    }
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
    const user = await this.db.one<AuthUser & { emailVerifiedAt: Date | null }>(
      'SELECT id, email, role, "passwordHash", "emailVerifiedAt" FROM users WHERE lower(email) = $1',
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
    if (!user.emailVerifiedAt) {
      const verifySetting = await this.db.one<{ value: unknown }>(
        'SELECT value FROM settings WHERE key = $1',
        ['registrationEmailVerification'],
      );
      if (verifySetting?.value === true) {
        throw new ForbiddenException(
          'Verify your email address before signing in. Use the link we sent, or request a new one.',
        );
      }
    }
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
    const tokens = await this.issueTokens(user.id, user.email, user.role, meta);
    // Enforced-2FA policy: login is never refused (the user must sign
    // in to enroll); the decision drives warn/grace/setup-redirect.
    const twoFactor = await this.twoFactorStatus(user.id, user.role);
    const redirectUrl = await this.loginRedirectUrl({
      id: user.id,
      email: user.email,
      role: user.role,
    });
    return { ...tokens, twoFactor, redirectUrl };
  }

  /**
   * login_redirect {url, user} -> url. Only a site-relative path (or
   * a same-origin URL reduced to its path) is accepted, so a plugin
   * cannot turn sign-in into an open redirect.
   */
  async loginRedirectUrl(user: { id: string; email: string; role: string }) {
    const fallback = '/admin';
    const result = await this.hooks.applyFilters('login_redirect', {
      url: fallback,
      user,
    });
    return safeRedirectPath(result, fallback);
  }

  /** logout_redirect {url, userId} -> url, same open-redirect guard. */
  async logoutRedirectUrl(userId: string | null) {
    const fallback = '/admin/login';
    const result = await this.hooks.applyFilters('logout_redirect', {
      url: fallback,
      userId,
    });
    return safeRedirectPath(result, fallback);
  }

  /** login_message {message} -> message, for the public login screen. */
  async loginMessage() {
    const result = await this.hooks.applyFilters('login_message', { message: '' });
    return { message: hookText(result, 'message', '', 1000) };
  }

  /**
   * Enforced two-factor policy status for a user. Enrollment = TOTP
   * enabled or a registered passkey. The grace deadline is recorded in
   * user_meta the first time the policy applies and cleared once the
   * user enrolls or the policy no longer covers their role.
   */
  async twoFactorStatus(userId: string, role: string): Promise<TwoFactorDecision> {
    try {
      const rows = await this.db.query<{ key: string; value: unknown }>(
        'SELECT key, value FROM settings WHERE key = ANY($1::text[])',
        [['require2faRoles', 'require2faGraceDays']],
      );
      const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
      const requiredRoles = normalizeRequiredRoles(stored.require2faRoles);
      if (!requiredRoles.includes(role.toUpperCase())) {
        return twoFactorDecision(requiredRoles, 7, {
          role,
          enrolled: true,
          graceUntil: null,
          soleAdmin: false,
        });
      }
      const [totp, passkeys, admins, grace] = await Promise.all([
        this.db.one<{ enabled: boolean }>(
          'SELECT enabled FROM user_totp WHERE "userId" = $1',
          [userId],
        ),
        this.db
          .one<{ count: number }>(
            'SELECT count(*)::int AS count FROM webauthn_credentials WHERE "userId" = $1',
            [userId],
          )
          .catch(() => ({ count: 0 })),
        this.db.one<{ count: number }>(
          "SELECT count(*)::int AS count FROM users WHERE role = 'ADMIN'",
        ),
        this.db
          .one<{ metaValue: unknown }>(
            'SELECT "metaValue" FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2',
            [userId, 'two_factor_grace_until'],
          )
          .catch(() => null),
      ]);
      const enrolled = Boolean(totp?.enabled) || (passkeys?.count ?? 0) > 0;
      const graceUntil =
        typeof grace?.metaValue === 'string' ? grace.metaValue : null;
      const decision = twoFactorDecision(
        requiredRoles,
        normalizeGraceDays(stored.require2faGraceDays),
        {
          role,
          enrolled,
          graceUntil,
          soleAdmin: role.toUpperCase() === 'ADMIN' && (admins?.count ?? 0) <= 1,
        },
      );
      if (enrolled) {
        if (graceUntil) {
          await this.db
            .query('DELETE FROM user_meta WHERE "userId" = $1 AND "metaKey" = $2', [
              userId,
              'two_factor_grace_until',
            ])
            .catch(() => undefined);
        }
      } else if (decision.graceUntil && decision.graceUntil !== graceUntil) {
        await this.db
          .query(
            `INSERT INTO user_meta (id, "userId", "metaKey", "metaValue")
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT ("userId", "metaKey")
             DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
            [newId(), userId, 'two_factor_grace_until', JSON.stringify(decision.graceUntil)],
          )
          .catch(() => undefined);
      }
      return decision;
    } catch {
      // Policy lookup must never break sign-in.
      return {
        required: false,
        enrolled: false,
        graceUntil: null,
        setupRequired: false,
        warning: false,
      };
    }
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
    const tokens = await this.issueTokens(payload.sub, payload.email, payload.role, meta);
    const redirectUrl = await this.loginRedirectUrl({
      id: payload.sub,
      email: payload.email,
      role: payload.role,
    });
    return { ...tokens, redirectUrl };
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

  /** Returns the signed-out user id (for logout_redirect), or null. */
  async revokePresented(tokens: Array<string | undefined>): Promise<string | null> {
    await ensureAuthSchema(this.db).catch(() => undefined);
    let signedOutUserId: string | null = null;
    for (const token of tokens) {
      if (!token) continue;
      // Only a still-valid token may end its session; an expired one
      // proves nothing and must not force-logout anyone.
      const access = this.readValidToken(token);
      if (access?.purpose === 'access' && access.sid && access.sub) {
        if (await this.revokeSessionRow(access.sid, access.sub)) {
          signedOutUserId = access.sub;
        }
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
        if (session && (await this.revokeSessionRow(refresh.sid, refresh.sub))) {
          signedOutUserId = refresh.sub;
        }
      }
    }
    return signedOutUserId;
  }

  private async revokeSessionRow(sid: string, userId: string): Promise<boolean> {
    const revoked = await this.db.one<{ id: string }>(
      `UPDATE user_sessions SET "revokedAt" = now()
       WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
       RETURNING id`,
      [sid, userId],
    );
    if (revoked) {
      await this.audit.record('auth.logout', { sessionId: sid }, userId);
      await this.hooks.doAction('wp_logout', { userId });
      return true;
    }
    return false;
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
      const slug = await this.allocateAuthorSlug(sql, profile.name);
      const created = await sql.one<AuthUser>(
        `INSERT INTO users (id, email, name, slug, "passwordHash", role, "networkAdmin", "emailVerifiedAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now())
         RETURNING id, email, role`,
        [newId(), email, profile.name.slice(0, 80), slug, passwordHash, role, userCount === 0],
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
    // Fired unconditionally, before the account lookup result is
    // known to the caller, so listeners cannot be used to enumerate
    // registered emails from the response.
    await this.hooks.doAction('user.password_reset_requested', { email });
    const user = await this.db.one<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE lower(email) = $1',
      [email],
    );
    if (!user) return generic;
    // allow_password_reset is deny-only: an explicit false blocks
    // token creation, but the response stays the generic one, and a
    // true can never create a reset for an account that does not
    // exist (the filter is not consulted for unknown emails).
    const allow = await this.hooks.applyFilters('allow_password_reset', {
      allow: true,
      userId: user.id,
    });
    if (hookDenied(allow)) return generic;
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
        `UPDATE users SET "passwordHash" = $2,
           "emailVerifiedAt" = COALESCE("emailVerifiedAt", now()), "updatedAt" = now()
         WHERE id = $1 RETURNING id, email`,
        [row.userId, passwordHash],
      );
      if (!updated) throw new BadRequestException('That reset link is invalid or has expired');
      await sql.query('DELETE FROM password_reset_tokens WHERE "userId" = $1', [updated.id]);
      await this.revokeCredentialsWith(sql, updated.id);
      return updated;
    });
    await this.audit.record('auth.password_reset', { email: user.email }, user.id);
    await this.hooks.doAction('user.password_reset', { userId: user.id });
    await this.notify(
      user.email,
      'Your OpenPress password was changed',
      'Your password was just reset and all sessions, API keys, and application passwords were revoked. If this was not you, contact an administrator immediately.',
    );
    return { ok: true };
  }

  async updateProfile(
    userId: string,
    input: {
      name?: string;
      bio?: string;
      password?: string;
      displayName?: string | null;
      nickname?: string | null;
      firstName?: string | null;
      lastName?: string | null;
      website?: string | null;
      avatarUrl?: string | null;
      avatarRating?: string;
    },
    options: { currentSessionId?: string } = {},
  ) {
    // user.profile_errors: core errors are a floor; the input in the
    // payload never carries the password.
    const coreErrors: string[] = [];
    if (input.website?.trim() && !normalizeWebsite(input.website)) {
      coreErrors.push('Website must be an http(s) URL');
    }
    if (input.avatarUrl && !isSafeAvatarUrl(input.avatarUrl)) {
      coreErrors.push('avatarUrl must be an http(s) URL or a site-relative path');
    }
    const { password: _password, ...safeInput } = input;
    const profileErrors = mergeHookErrors(
      coreErrors,
      await this.hooks.applyFilters('user.profile_errors', {
        errors: [...coreErrors],
        userId,
        input: safeInput,
      }),
    );
    if (profileErrors.length) throw new BadRequestException(profileErrors.join('; '));
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.name) add('name', input.name.trim().slice(0, 80));
    if (input.bio !== undefined) add('bio', input.bio.slice(0, 1000));
    if (input.displayName !== undefined) add('"displayName"', input.displayName?.trim().slice(0, 80) || null);
    if (input.nickname !== undefined) add('nickname', input.nickname?.trim().slice(0, 80) || null);
    if (input.firstName !== undefined) add('"firstName"', input.firstName?.trim().slice(0, 80) || null);
    if (input.lastName !== undefined) add('"lastName"', input.lastName?.trim().slice(0, 80) || null);
    if (input.website !== undefined) {
      const website = normalizeWebsite(input.website);
      if (input.website?.trim() && !website) {
        throw new BadRequestException('Website must be an http(s) URL');
      }
      add('website', website);
    }
    if (input.avatarUrl !== undefined) {
      if (input.avatarUrl && !isSafeAvatarUrl(input.avatarUrl)) {
        throw new BadRequestException('avatarUrl must be an http(s) URL or a site-relative path');
      }
      add('"avatarUrl"', input.avatarUrl?.trim() || null);
    }
    if (input.avatarRating !== undefined) {
      add('"avatarRating"', normalizeAvatarRating(input.avatarRating));
    }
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
    return {
      ...user,
      avatarUrl: await filterAvatarUrl(this.hooks, user.id, user.avatarUrl),
    };
  }


  /** First free author slug for a display name (base, base-2, ...). */
  async allocateAuthorSlug(sql: Db, name: string): Promise<string> {
    const base = authorSlugBase(name);
    for (let suffix = 1; suffix <= 1000; suffix += 1) {
      const candidate = suffix === 1 ? base : `${base}-${suffix}`;
      const taken = await sql.one<{ id: string }>(
        'SELECT id FROM users WHERE slug = $1',
        [candidate],
      );
      if (!taken) return candidate;
    }
    return `${base}-${randomBytes(4).toString('hex')}`;
  }

  private async createEmailToken(
    userId: string,
    kind: 'verify' | 'change',
    newEmail: string | null,
    ttlMs: number,
  ): Promise<string> {
    await ensureAuthSchema(this.db);
    const token = randomBytes(32).toString('base64url');
    await this.db.query(
      'DELETE FROM user_email_tokens WHERE "userId" = $1 AND kind = $2',
      [userId, kind],
    );
    await this.db.query(
      `INSERT INTO user_email_tokens (id, "userId", kind, "tokenHash", "newEmail", "expiresAt")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [newId(), userId, kind, hashResetToken(token), newEmail, new Date(Date.now() + ttlMs)],
    );
    return token;
  }

  /** Send (or resend) the registration verification link. */
  async sendEmailVerification(userId: string, email: string) {
    const token = await this.createEmailToken(userId, 'verify', null, 24 * 60 * 60 * 1000);
    const link = `${firstWebOrigin(process.env.WEB_ORIGIN)}/admin/verify-email?token=${encodeURIComponent(token)}`;
    const sent = await this.sendFilteredMail(
      'user.welcome_email',
      {
        to: email,
        subject: 'Verify your OpenPress account',
        text: `Confirm this email address to finish creating your account:\n${link}\n\nThe link works for 24 hours. If you did not sign up, ignore this email.`,
      },
      { userId },
      link,
    );
    if (sent.status === 'SENT') {
      await this.db.query('DELETE FROM mail_queue WHERE id = $1', [sent.id]).catch(() => undefined);
    }
    return sent;
  }

  /** Enumeration-safe resend: same response whether or not it applies. */
  async resendEmailVerification(emailInput: string) {
    const generic = {
      ok: true,
      message: 'If that account still needs verification, a new link is on its way.',
    };
    const email = normalizeEmail(emailInput);
    const user = await this.db.one<{ id: string; email: string; emailVerifiedAt: Date | null }>(
      'SELECT id, email, "emailVerifiedAt" FROM users WHERE lower(email) = $1',
      [email],
    );
    if (!user || user.emailVerifiedAt) return generic;
    try {
      await this.sendEmailVerification(user.id, user.email);
      await this.audit.record('auth.email_verification_resent', { email: user.email }, user.id);
    } catch {
      // Never reveal account state to the caller.
    }
    return generic;
  }

  async confirmEmailVerification(token: string) {
    await ensureAuthSchema(this.db);
    const user = await this.db.tx(async (sql) => {
      const row = await sql.one<{ userId: string }>(
        `DELETE FROM user_email_tokens
         WHERE "tokenHash" = $1 AND kind = 'verify' AND "expiresAt" > now()
         RETURNING "userId"`,
        [hashResetToken(token)],
      );
      if (!row) throw new BadRequestException('That verification link is invalid or has expired');
      const updated = await sql.one<{ id: string; email: string }>(
        `UPDATE users SET "emailVerifiedAt" = COALESCE("emailVerifiedAt", now()), "updatedAt" = now()
         WHERE id = $1 RETURNING id, email`,
        [row.userId],
      );
      if (!updated) throw new BadRequestException('That verification link is invalid or has expired');
      return updated;
    });
    await this.audit.record('auth.email_verified', { email: user.email }, user.id);
    return { ok: true };
  }

  /**
   * Start an email change (step-up is enforced by the controller). The
   * confirmation link goes to the NEW address; the old address is told a
   * change was requested. Response is generic when the address is taken,
   * so signed-in probing cannot enumerate registered emails.
   */
  async requestEmailChange(userId: string, emailInput: string) {
    const email = normalizeEmail(emailInput);
    const generic = {
      ok: true,
      message: 'If that address can be used, a confirmation link is on its way to it.',
    };
    const me = await this.db.one<{ email: string }>(
      'SELECT email FROM users WHERE id = $1',
      [userId],
    );
    if (!me) throw new UnauthorizedException();
    if (email === me.email.toLowerCase()) {
      throw new BadRequestException('That is already your email address');
    }
    const taken = await this.db.one<{ id: string }>(
      'SELECT id FROM users WHERE lower(email) = $1 AND id <> $2',
      [email, userId],
    );
    if (taken) return generic;
    const token = await this.createEmailToken(userId, 'change', email, 24 * 60 * 60 * 1000);
    await this.db.query(
      'UPDATE users SET "pendingEmail" = $2, "updatedAt" = now() WHERE id = $1',
      [userId, email],
    );
    const link = `${firstWebOrigin(process.env.WEB_ORIGIN)}/admin/verify-email?token=${encodeURIComponent(token)}&change=1`;
    const sent = await this.mail.send(
      email,
      'Confirm your new OpenPress email address',
      `Confirm this address to finish changing your account email:\n${link}\n\nThe link works for 24 hours. If you did not ask for this, ignore this email and your address stays unchanged.`,
    );
    if (sent.status === 'SENT') {
      await this.db.query('DELETE FROM mail_queue WHERE id = $1', [sent.id]).catch(() => undefined);
    }
    // The notice to the OLD address is filterable; the confirmation
    // mail to the new address is not routed through the filter, so
    // its token link never reaches plugin code.
    await this.notifyFiltered(
      'user.email_change_notice',
      {
        to: me.email,
        subject: 'Email change requested for your OpenPress account',
        text: `A change of your account email to ${email} was requested. It only takes effect when the confirmation link sent to the new address is opened. If this was not you, change your password now.`,
      },
      { userId },
    );
    await this.audit.record('auth.email_change_requested', { email: me.email, pendingEmail: email }, userId);
    return generic;
  }

  async confirmEmailChange(token: string) {
    await ensureAuthSchema(this.db);
    const result = await this.db.tx(async (sql) => {
      const row = await sql.one<{ userId: string; newEmail: string }>(
        `DELETE FROM user_email_tokens
         WHERE "tokenHash" = $1 AND kind = 'change' AND "expiresAt" > now()
         RETURNING "userId", "newEmail"`,
        [hashResetToken(token)],
      );
      if (!row?.newEmail) {
        throw new BadRequestException('That confirmation link is invalid or has expired');
      }
      const taken = await sql.one<{ id: string }>(
        'SELECT id FROM users WHERE lower(email) = $1 AND id <> $2',
        [row.newEmail, row.userId],
      );
      if (taken) throw new ConflictException('That email address is no longer available');
      const before = await sql.one<{ email: string }>(
        'SELECT email FROM users WHERE id = $1',
        [row.userId],
      );
      const updated = await sql.one<{ id: string; email: string }>(
        `UPDATE users SET email = $2, "pendingEmail" = NULL,
           "emailVerifiedAt" = now(), "updatedAt" = now()
         WHERE id = $1 RETURNING id, email`,
        [row.userId, row.newEmail],
      );
      if (!updated) throw new BadRequestException('That confirmation link is invalid or has expired');
      return { ...updated, previousEmail: before?.email ?? null };
    });
    await this.audit.record(
      'auth.email_changed',
      { email: result.email, previousEmail: result.previousEmail },
      result.id,
    );
    if (result.previousEmail && result.previousEmail !== result.email) {
      await this.notifyFiltered(
        'user.email_change_notice',
        {
          to: result.previousEmail,
          subject: 'Your OpenPress email address was changed',
          text: `Your account email is now ${result.email}. If this was not you, contact an administrator immediately.`,
        },
        { userId: result.id },
      );
    }
    return { ok: true, email: result.email };
  }

  /**
   * Admin invite: a set-password link (reset-token machinery, longer TTL).
   * Opening it proves the mailbox, so redeeming also verifies the email.
   */
  async sendSetPasswordLink(userId: string, email: string, invitedBy?: string, invitedRole?: string) {
    await ensureAuthSchema(this.db);
    const token = randomBytes(32).toString('base64url');
    await this.db.query('DELETE FROM password_reset_tokens WHERE "userId" = $1', [userId]);
    await this.db.query(
      `INSERT INTO password_reset_tokens (id, "userId", "tokenHash", "expiresAt")
       VALUES ($1, $2, $3, $4)`,
      [newId(), userId, hashResetToken(token), new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)],
    );
    const link = `${firstWebOrigin(process.env.WEB_ORIGIN)}/admin/reset-password?token=${encodeURIComponent(token)}`;
    const sent = await this.sendFilteredMail(
      'user.welcome_email',
      {
        to: email,
        subject: 'You have been invited to OpenPress',
        text: `An administrator created an account for you. Choose your password here:\n${link}\n\nThe link works for 7 days.`,
      },
      { userId },
      link,
    );
    if (sent.status === 'SENT') {
      await this.db.query('DELETE FROM mail_queue WHERE id = $1', [sent.id]).catch(() => undefined);
    }
    await this.audit.record('user.invited', { userId, email }, invitedBy);
    const invited = await this.db
      .one<{ role: string }>('SELECT role FROM users WHERE id = $1', [userId])
      .catch(() => null);
    await this.hooks.doAction('user.invited', {
      email,
      siteId: currentSiteId(),
      role: invitedRole ?? invited?.role ?? null,
    });
    return sent;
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

  /**
   * Send account mail through a content filter (user.welcome_email /
   * user.email_change_notice). The recipient always stays the
   * original address and a secret link reaches the filter only as a
   * {{link}} placeholder — see filterHookMail.
   */
  private async sendFilteredMail(
    hook: string,
    mail: { to: string; subject: string; text: string },
    extra: Record<string, unknown> = {},
    secretLink?: string,
  ) {
    const filtered = await filterHookMail(this.hooks, hook, mail, extra, secretLink);
    return this.mail.send(filtered.to, filtered.subject, filtered.text);
  }

  private async notifyFiltered(
    hook: string,
    mail: { to: string; subject: string; text: string },
    extra: Record<string, unknown> = {},
  ) {
    try {
      await this.sendFilteredMail(hook, mail, extra);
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
    const role = membership?.siteRole ?? user.role;
    const twoFactor = await this.twoFactorStatus(userId, role);
    return {
      ...user,
      avatarUrl: await filterAvatarUrl(this.hooks, user.id, user.avatarUrl),
      role,
      networkAdmin: membership?.networkAdmin ?? false,
      capabilities: await this.caps.list(userId),
      twoFactor,
      twoFactorSetupRequired: twoFactor.setupRequired,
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
