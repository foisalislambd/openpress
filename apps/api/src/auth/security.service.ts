import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { DbService } from '../db/db.service';
import { isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { AuditService } from '../platform/audit.service';
import { AuthService } from './auth.service';
import { SESSION_ABSOLUTE_MAX_MS, firstWebOrigin, normalizeEmail } from './auth-policy';
import { ensureAuthSchema } from './auth-schema';
import { verifyPassword } from './password';
import { safeEqual } from './session-cookie';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  matchTotpCounter,
  otpauthUrl,
} from './totp';

@Injectable()
export class SecurityService {
  private readonly keyMaterial: string;

  constructor(
    private db: DbService,
    private jwt: JwtService,
    private auth: AuthService,
    private audit: AuditService,
    config: ConfigService,
  ) {
    this.keyMaterial = config.get<string>('JWT_SECRET') ?? 'openpress-dev-secret';
  }

  /**
   * Start (or restart) authenticator setup. The new secret is stored
   * as pending and only replaces the active one after a successful
   * confirm, so merely calling setup never disables existing 2FA.
   */
  async setupTotp(userId: string, email: string) {
    await ensureAuthSchema(this.db);
    const secret = generateTotpSecret();
    const encrypted = encryptTotpSecret(secret, this.keyMaterial);
    await this.db.query(
      `INSERT INTO user_totp ("userId", secret, enabled, "pendingSecret")
       VALUES ($1, $2, false, $2)
       ON CONFLICT ("userId") DO UPDATE SET "pendingSecret" = EXCLUDED."pendingSecret"`,
      [userId, encrypted],
    );
    await this.audit.record('auth.totp_setup_started', { email }, userId);
    return { secret, otpauth: otpauthUrl(secret, email) };
  }

  async confirmTotp(userId: string, code: string) {
    await ensureAuthSchema(this.db);
    const row = await this.db.one<{
      secret: string;
      pendingSecret: string | null;
      enabled: boolean;
    }>('SELECT secret, "pendingSecret", enabled FROM user_totp WHERE "userId" = $1', [userId]);
    if (!row) throw new BadRequestException('Start authenticator setup first');
    // Legacy rows from before pending secrets kept the candidate in
    // the secret column with enabled=false; those still confirm.
    const candidate = row.pendingSecret ?? (row.enabled ? null : row.secret);
    if (!candidate) throw new BadRequestException('Authenticator is already enabled');
    const secret = decryptTotpSecret(candidate, this.keyMaterial);
    const counter = matchTotpCounter(secret, code);
    if (counter === null) throw new UnauthorizedException('That code did not match');
    await this.db.query(
      `UPDATE user_totp
       SET secret = $2, "pendingSecret" = NULL, enabled = true, "lastCounter" = $3
       WHERE "userId" = $1`,
      [userId, candidate, counter],
    );
    await this.audit.record('auth.totp_enabled', {}, userId);
    return { enabled: true };
  }

  async disableTotp(userId: string) {
    await this.db.query('DELETE FROM user_totp WHERE "userId" = $1', [userId]);
    await this.audit.record('auth.totp_disabled', {}, userId);
    return { enabled: false };
  }

  async totpEnabled(userId: string) {
    const row = await this.db.one<{ enabled: boolean }>('SELECT enabled FROM user_totp WHERE "userId" = $1', [userId]);
    return Boolean(row?.enabled);
  }

  /**
   * Verify a login/step-up code exactly once: the matched time-step
   * counter must be newer than every previously accepted counter.
   */
  async verifyUserCode(userId: string, code: string) {
    await ensureAuthSchema(this.db);
    const row = await this.db.one<{ secret: string; enabled: boolean }>(
      'SELECT secret, enabled FROM user_totp WHERE "userId" = $1',
      [userId],
    );
    if (!row?.enabled) return false;
    const counter = matchTotpCounter(decryptTotpSecret(row.secret, this.keyMaterial), code);
    if (counter === null) return false;
    const claimed = await this.db.one<{ userId: string }>(
      `UPDATE user_totp SET "lastCounter" = $2
       WHERE "userId" = $1 AND enabled = true
         AND ("lastCounter" IS NULL OR "lastCounter" < $2)
       RETURNING "userId"`,
      [userId, counter],
    );
    return Boolean(claimed);
  }

  /**
   * Re-authentication for sensitive account changes: the current
   * password, or a fresh authenticator code when TOTP is enabled
   * (which also covers OAuth-only accounts with no known password).
   */
  async assertStepUp(userId: string, input: { currentPassword?: string; code?: string }) {
    if (input.currentPassword) {
      const user = await this.db.one<{ passwordHash: string }>(
        'SELECT "passwordHash" FROM users WHERE id = $1',
        [userId],
      );
      if (user && (await verifyPassword(input.currentPassword, user.passwordHash))) return;
      if (!input.code) throw new UnauthorizedException('Current password did not match');
    }
    if (input.code && (await this.verifyUserCode(userId, input.code))) return;
    throw new UnauthorizedException(
      'Confirm your current password (or an authenticator code) to make this change',
    );
  }

  async listSessions(userId: string, currentSessionId?: string) {
    const rows = await this.db.query<{
      id: string;
      userAgent: string | null;
      ip: string | null;
      createdAt: Date;
      lastSeenAt: Date;
    }>(
      `SELECT id, "userAgent", ip, "createdAt", "lastSeenAt"
       FROM user_sessions
       WHERE "userId" = $1 AND "revokedAt" IS NULL
         AND "createdAt" > now() - ($2::bigint * interval '1 millisecond')
       ORDER BY "createdAt" DESC
       LIMIT 100`,
      [userId, SESSION_ABSOLUTE_MAX_MS],
    );
    return rows.map((row) => ({ ...row, current: row.id === currentSessionId }));
  }

  async revokeSession(userId: string, id: string) {
    const revoked = await this.db.one<{ id: string }>(
      `UPDATE user_sessions SET "revokedAt" = now()
       WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
       RETURNING id`,
      [id, userId],
    );
    if (revoked) await this.audit.record('auth.session_revoked', { sessionId: id }, userId);
    return { id };
  }

  async listPasskeys(userId: string) {
    return this.db.query(
      `SELECT id, transports, counter, "createdAt"
       FROM webauthn_credentials
       WHERE "userId" = $1
       ORDER BY "createdAt" DESC`,
      [userId],
    );
  }

  async deletePasskey(userId: string, id: string) {
    const removed = await this.db.one<{ id: string }>(
      'DELETE FROM webauthn_credentials WHERE id = $1 AND "userId" = $2 RETURNING id',
      [id, userId],
    );
    if (!removed) throw new NotFoundException('Passkey not found');
    await this.audit.record('auth.passkey_deleted', { id }, userId);
    return removed;
  }

  async registrationOptions(userId: string, email: string) {
    const existing = await this.db.query<{ credentialId: string; transports: string[] }>(
      'SELECT "credentialId", transports FROM webauthn_credentials WHERE "userId" = $1',
      [userId],
    );
    const options = await generateRegistrationOptions({
      rpName: 'OpenPress',
      rpID: this.rpId(),
      userName: email,
      userID: Buffer.from(userId),
      attestationType: 'none',
      excludeCredentials: existing.map((row) => ({
        id: row.credentialId,
        transports: row.transports as AuthenticatorTransport[],
      })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    await this.storeChallenge(options.challenge, 'register', userId);
    return options;
  }

  async verifyRegistration(userId: string, response: RegistrationResponseJSON) {
    const expectedChallenge = await this.takeChallenge(
      'register',
      clientDataChallenge(response.response.clientDataJSON),
      { userId },
    );
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.origin(),
      expectedRPID: this.rpId(),
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw new UnauthorizedException('Passkey was not verified');
    }
    const credential = verification.registrationInfo.credential;
    try {
      await this.db.query(
        `INSERT INTO webauthn_credentials (id, "userId", "credentialId", "publicKey", counter, transports)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          newId(),
          userId,
          credential.id,
          Buffer.from(credential.publicKey),
          credential.counter,
          JSON.stringify(credential.transports ?? []),
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('That passkey is already registered');
      }
      throw error;
    }
    await this.audit.record('auth.passkey_registered', {}, userId);
    return { verified: true };
  }

  async loginOptions(email?: string) {
    let allow: { id: string; transports?: string[] }[] | undefined;
    let userId: string | undefined;
    const normalized = email ? normalizeEmail(email) : undefined;
    if (normalized) {
      const user = await this.db.one<{ id: string }>(
        'SELECT id FROM users WHERE lower(email) = $1',
        [normalized],
      );
      // Unknown accounts get the same shape as known ones with no
      // passkeys; the response must not confirm registration.
      userId = user?.id;
      allow = user
        ? await this.db.query('SELECT "credentialId" AS id, transports FROM webauthn_credentials WHERE "userId" = $1', [
            user.id,
          ])
        : [];
    }
    const options = await generateAuthenticationOptions({
      rpID: this.rpId(),
      userVerification: 'required',
      allowCredentials: allow?.map((row) => ({ id: row.id, transports: row.transports as AuthenticatorTransport[] })),
    });
    await this.storeChallenge(options.challenge, 'login', userId, normalized);
    return options;
  }

  async verifyLogin(response: AuthenticationResponseJSON, meta?: { userAgent?: string; ip?: string }) {
    const credential = await this.db.one<{
      userId: string;
      credentialId: string;
      publicKey: Buffer;
      counter: number;
      transports: string[];
      email: string;
      role: string;
    }>(
      `SELECT c."userId", c."credentialId", c."publicKey", c.counter, c.transports, u.email, u.role
       FROM webauthn_credentials c
       JOIN users u ON u.id = c."userId"
       WHERE c."credentialId" = $1`,
      [response.id],
    );
    if (!credential) throw new UnauthorizedException('Unknown passkey');
    const expectedChallenge = await this.takeChallenge(
      'login',
      clientDataChallenge(response.response.clientDataJSON),
      { userId: credential.userId, email: normalizeEmail(credential.email) },
    );
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.origin(),
      expectedRPID: this.rpId(),
      requireUserVerification: true,
      credential: {
        id: credential.credentialId,
        publicKey: new Uint8Array(credential.publicKey),
        counter: Number(credential.counter),
        transports: credential.transports as AuthenticatorTransport[],
      },
    });
    if (!verification.verified) throw new UnauthorizedException('Passkey was not verified');
    await this.db.query('UPDATE webauthn_credentials SET counter = $2 WHERE "credentialId" = $1', [
      credential.credentialId,
      verification.authenticationInfo.newCounter,
    ]);
    await this.audit.record('auth.login', { email: credential.email, passkey: true, ip: meta?.ip }, credential.userId);
    const tokens = await this.auth.issueTokens(credential.userId, credential.email, credential.role, meta);
    const redirectUrl = await this.auth.loginRedirectUrl({
      id: credential.userId,
      email: credential.email,
      role: credential.role,
    });
    return { ...tokens, redirectUrl };
  }

  providers() {
    return {
      google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
      github: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
    };
  }

  /**
   * Begin OAuth. The state token carries a nonce that the controller
   * also sets as an HttpOnly cookie; the callback must present both,
   * which binds the flow to the browser that started it (login CSRF).
   * With linkUserId the flow links the provider to that signed-in
   * account instead of resolving by email.
   */
  async beginOAuth(provider: 'google' | 'github', linkUserId?: string) {
    if (!this.providers()[provider]) throw new BadRequestException(`${provider} login is not configured`);
    const nonce = randomBytes(16).toString('hex');
    const state = this.jwt.sign(
      { provider, purpose: 'oauth', nonce, ...(linkUserId ? { linkUserId } : {}) },
      { expiresIn: '10m' },
    );
    const redirect = `${this.apiBase()}/api/auth/oauth/${provider}/callback`;
    if (provider === 'google') {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID ?? '');
      url.searchParams.set('redirect_uri', redirect);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      return { url: url.toString(), nonce };
    }
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', process.env.GITHUB_CLIENT_ID ?? '');
    url.searchParams.set('redirect_uri', redirect);
    url.searchParams.set('scope', 'read:user user:email');
    url.searchParams.set('state', state);
    return { url: url.toString(), nonce };
  }

  async finishOAuth(
    provider: 'google' | 'github',
    code: string,
    state: string,
    nonceCookie: string | undefined,
    meta?: { userAgent?: string; ip?: string },
  ) {
    let payload: { provider?: string; purpose?: string; nonce?: string; linkUserId?: string };
    try {
      payload = this.jwt.verify(state);
    } catch {
      throw new UnauthorizedException('OAuth state expired');
    }
    if (payload.purpose !== 'oauth' || payload.provider !== provider) {
      throw new UnauthorizedException('OAuth state did not match');
    }
    if (!payload.nonce || !nonceCookie || !safeEqual(payload.nonce, nonceCookie)) {
      throw new UnauthorizedException('OAuth state did not match this browser');
    }
    const profile = provider === 'google' ? await this.googleProfile(code) : await this.githubProfile(code);
    const user = await this.auth.linkExternalUser(provider, profile, payload.linkUserId);
    const exchange = randomBytes(32).toString('base64url');
    await this.db.query(
      `INSERT INTO oauth_codes (id, "userId", "expiresAt") VALUES ($1, $2, now() + interval '2 minutes')`,
      [hashExchangeCode(exchange), user.id],
    );
    const web = firstWebOrigin(process.env.WEB_ORIGIN);
    // Fragment, not query: the code stays out of server logs and the
    // Referer header. The login page reads location.hash.
    return { redirect: `${web}/admin/login#oauth=${exchange}` };
  }

  async exchangeOAuth(code: string, meta?: { userAgent?: string; ip?: string }) {
    const row = await this.db.one<{ userId: string }>(
      `DELETE FROM oauth_codes WHERE id = $1 AND "expiresAt" > now() RETURNING "userId"`,
      [hashExchangeCode(code)],
    );
    if (!row) throw new UnauthorizedException('Login code expired');
    const user = await this.db.one<{ id: string; email: string; role: string }>(
      'SELECT id, email, role FROM users WHERE id = $1',
      [row.userId],
    );
    if (!user) throw new UnauthorizedException();
    await this.audit.record('auth.login', { email: user.email, oauth: true, ip: meta?.ip }, user.id);
    const tokens = await this.auth.issueTokens(user.id, user.email, user.role, meta);
    const redirectUrl = await this.auth.loginRedirectUrl(user);
    return { ...tokens, redirectUrl };
  }

  private async googleProfile(code: string) {
    const redirect = `${this.apiBase()}/api/auth/oauth/google/callback`;
    const body = new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID ?? '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      redirect_uri: redirect,
      grant_type: 'authorization_code',
    });
    const token = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!token.ok) throw new UnauthorizedException('Google did not return a token');
    const tokenJson = (await token.json()) as { access_token?: string };
    const profile = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (!profile.ok) throw new UnauthorizedException('Google profile was unreadable');
    const json = (await profile.json()) as { sub?: string; email?: string; name?: string; email_verified?: boolean };
    if (!json.sub || !json.email || json.email_verified !== true) {
      throw new UnauthorizedException('Google account has no verified email');
    }
    return { id: json.sub, email: json.email, name: json.name || json.email };
  }

  private async githubProfile(code: string) {
    const redirect = `${this.apiBase()}/api/auth/oauth/github/callback`;
    const token = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirect,
      }),
    });
    if (!token.ok) throw new UnauthorizedException('GitHub did not return a token');
    const tokenJson = (await token.json()) as { access_token?: string };
    const profile = await fetch('https://api.github.com/user', {
      headers: { authorization: `Bearer ${tokenJson.access_token}`, accept: 'application/vnd.github+json' },
    });
    if (!profile.ok) throw new UnauthorizedException('GitHub profile was unreadable');
    const json = (await profile.json()) as { id?: number; login?: string; name?: string };
    let email: string | undefined;
    const emails = await fetch('https://api.github.com/user/emails', {
      headers: { authorization: `Bearer ${tokenJson.access_token}`, accept: 'application/vnd.github+json' },
    });
    if (emails.ok) {
      const list = (await emails.json()) as { email: string; primary?: boolean; verified?: boolean }[];
      email = list.find((item) => item.primary && item.verified)?.email || list.find((item) => item.verified)?.email;
    }
    if (!json.id || !email) throw new UnauthorizedException('GitHub account has no verified email');
    return { id: String(json.id), email, name: json.name || json.login || email };
  }

  private async storeChallenge(challenge: string, kind: string, userId?: string, email?: string) {
    await this.db.query('DELETE FROM webauthn_challenges WHERE "expiresAt" < now()');
    await this.db.query(
      `INSERT INTO webauthn_challenges (id, "userId", email, kind, challenge, "expiresAt")
       VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes')`,
      [newId(), userId ?? null, email ?? null, kind, challenge],
    );
  }

  /**
   * Consume a challenge and check it was issued for this user. A
   * challenge stored without a user (discoverable-credential login)
   * accepts whoever proves possession of a registered passkey.
   */
  private async takeChallenge(
    kind: string,
    challenge: string,
    binding: { userId?: string; email?: string },
  ) {
    if (!challenge) throw new UnauthorizedException('Passkey challenge expired');
    const row = await this.db.one<{ challenge: string; userId: string | null; email: string | null }>(
      `DELETE FROM webauthn_challenges
       WHERE kind = $1 AND challenge = $2 AND "expiresAt" > now()
       RETURNING challenge, "userId", email`,
      [kind, challenge],
    );
    if (!row) throw new UnauthorizedException('Passkey challenge expired');
    if (row.userId && binding.userId && row.userId !== binding.userId) {
      throw new UnauthorizedException('Passkey challenge did not match this account');
    }
    if (row.email && binding.email && normalizeEmail(row.email) !== binding.email) {
      throw new UnauthorizedException('Passkey challenge did not match this account');
    }
    return row.challenge;
  }

  private rpId() {
    return process.env.WEBAUTHN_RP_ID || 'localhost';
  }

  private origin() {
    return process.env.WEBAUTHN_ORIGIN || firstWebOrigin(process.env.WEB_ORIGIN);
  }

  private apiBase() {
    return (process.env.API_PUBLIC_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/$/, '');
  }
}

function hashExchangeCode(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

type AuthenticatorTransport = 'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb';

export function clientDataChallenge(clientDataJSON: string) {
  try {
    const json = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown };
    return typeof json.challenge === 'string' ? json.challenge : '';
  } catch {
    return '';
  }
}
