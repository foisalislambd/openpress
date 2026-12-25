import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { existsSync, readFileSync, readdirSync, statSync, accessSync, constants } from 'fs';
import { join, resolve } from 'path';
import { adminCatalog, normalizeLocale } from '../i18n/admin-catalog';
import { hashPassword } from '../auth/password';
import { decryptTotpSecret, encryptTotpSecret } from '../auth/totp';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { HooksService } from '../hooks/hooks.service';
import { denyOnlyBoolean } from '../hooks/h4c-hooks';
import { currentSiteId } from '../sites/site-context';
import { MailService } from '../jobs/mail.service';
import { SettingsService } from '../settings/settings.service';
import { ToolsService } from '../tools/tools.service';
import { ObjectCacheService } from './object-cache.service';
import {
  DebugLog,
  clampRetentionDays,
  evaluateRequirements,
  hashToken,
  mailDnsGuidance,
  newToken,
  parsePackageCatalog,
  privacyPolicyText,
  redact,
  retentionCutoff,
} from './p10-helpers';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const debugLog = new DebugLog(200);

function smtpKeyMaterial() {
  return process.env.WEBHOOK_SECRET_KEY || process.env.JWT_SECRET || 'openpress-dev-secret';
}

/**
 * P10 services: install wizard, recovery mode, privacy requests, email
 * settings/log, retention, debug log, admin i18n catalog.
 */
@Injectable()
export class P10Service implements OnModuleInit {
  private readonly logger = new Logger('P10');

  constructor(
    private db: DbService,
    private settings: SettingsService,
    private hooks: HooksService,
    private mail: MailService,
    private tools: ToolsService,
    private cache: ObjectCacheService,
  ) {}

  onModuleInit() {
    // Retention runs on the existing cron heartbeat hook; cheap deletes,
    // settings-gated (0 days = keep forever).
    this.hooks.addAction('openpress.retention', () => this.runRetention().catch(() => undefined));
  }

  // ---- Install wizard -------------------------------------------------

  async setupStatus() {
    const admin = await this.db
      .one<{ count: number }>(`SELECT count(*)::int AS count FROM users WHERE role = 'ADMIN'`)
      .catch(() => null);
    let dbReachable = true;
    try {
      await this.db.query('SELECT 1');
    } catch {
      dbReachable = false;
    }
    const uploadsDir = resolve(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads');
    let uploadsWritable = false;
    try {
      accessSync(existsSync(uploadsDir) ? uploadsDir : process.cwd(), constants.W_OK);
      uploadsWritable = true;
    } catch {
      uploadsWritable = false;
    }
    const settings = await this.settings.getAll().catch(() => ({} as Record<string, unknown>));
    const requirements = evaluateRequirements({
      nodeVersion: process.version,
      databaseUrlSet: Boolean(process.env.DATABASE_URL),
      databaseReachable: dbReachable,
      jwtSecretSet: Boolean(process.env.JWT_SECRET),
      uploadsWritable,
      smtpConfigured: Boolean(process.env.SMTP_HOST || settings.smtpHost),
      redisConfigured: Boolean(process.env.REDIS_URL),
    });
    const coreInstalled = (admin?.count ?? 0) > 0;
    // pre_wp_is_site_initialized equivalent, deny-only: a plugin may
    // report not-initialized, but can never fake an installed site
    // when no admin exists.
    const initialized = denyOnlyBoolean(
      await this.hooks.applyFilters('site.initialized', coreInstalled, {
        initialized: coreInstalled,
        siteId: currentSiteId(),
      }),
      coreInstalled,
    );
    return {
      installed: initialized,
      requirements,
      ready: requirements.filter((r) => r.required).every((r) => r.ok),
    };
  }

  async setup(input: {
    siteTitle?: string;
    adminName?: string;
    adminEmail?: string;
    adminPassword?: string;
    permalinkStructure?: string;
    siteLanguage?: string;
  }) {
    const status = await this.setupStatus();
    if (status.installed) throw new ConflictException('OpenPress is already installed');
    const email = String(input.adminEmail ?? '').trim().toLowerCase();
    const password = String(input.adminPassword ?? '');
    if (!EMAIL_RE.test(email)) throw new BadRequestException('Enter a valid admin email');
    if (password.length < 10) throw new BadRequestException('Admin password must be at least 10 characters');
    const id = newId();
    await this.db.tx(async (sql) => {
      // Re-check inside the transaction under a lock on the users table
      // scan so two concurrent installs cannot both create admins.
      await sql.query(`SELECT id FROM users WHERE role = 'ADMIN' FOR UPDATE`);
      const existing = await sql.one<{ count: number }>(
        `SELECT count(*)::int AS count FROM users WHERE role = 'ADMIN'`,
      );
      if ((existing?.count ?? 0) > 0) throw new ConflictException('OpenPress is already installed');
      await sql.query(
        `INSERT INTO users (id, email, name, "passwordHash", role, "networkAdmin", "updatedAt")
         VALUES ($1, $2, $3, $4, 'ADMIN', true, now())`,
        [id, email, String(input.adminName ?? 'Admin').trim().slice(0, 120) || 'Admin', await hashPassword(password)],
      );
    });
    await this.settings.updateMany({
      siteTitle: String(input.siteTitle ?? 'OpenPress Site').trim().slice(0, 200) || 'OpenPress Site',
      adminEmail: email,
      permalinkStructure: ['/%postname%/', '/%year%/%monthnum%/%postname%/', '/archives/%post_id%'].includes(
        String(input.permalinkStructure),
      )
        ? String(input.permalinkStructure)
        : '/%postname%/',
      siteLanguage: normalizeLocale(input.siteLanguage ?? 'en'),
    });
    return { installed: true, adminId: id };
  }

  // ---- Admin i18n ------------------------------------------------------

  /**
   * Merged admin catalog for a locale: builtin (shared) < plugin/theme
   * `languages/<locale>.json` (auto-loaded from disk) < DB strings.
   */
  async adminCatalog(localeInput?: string) {
    const locale = normalizeLocale(localeInput ?? 'en');
    const fromPackages: Record<string, string> = {};
    for (const root of [resolve(process.cwd(), 'plugins'), resolve(process.cwd(), 'themes')]) {
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root, { withFileTypes: true }).slice(0, 200)) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        for (const candidate of [`${locale}.json`, `${locale}-${locale}.json`]) {
          const file = join(root, entry.name, 'languages', candidate);
          try {
            if (!existsSync(file) || statSync(file).size > 512_000) continue;
            Object.assign(fromPackages, parsePackageCatalog(JSON.parse(readFileSync(file, 'utf8'))));
          } catch {
            // A broken package catalog must never break the admin.
          }
        }
      }
    }
    const rows = await this.db
      .query<{ key: string; value: string }>(
        `SELECT "stringKey" AS key, value FROM i18n_strings WHERE locale = $1 LIMIT 5000`,
        [locale],
      )
      .catch(() => [] as { key: string; value: string }[]);
    const fromDb = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return { locale, messages: adminCatalog(locale, { ...fromPackages, ...fromDb }) };
  }

  // ---- Recovery mode ---------------------------------------------------

  async recordExtensionError(pluginId: string, message: string, context = 'load') {
    await this.db
      .query(
        `INSERT INTO extension_errors (id, "pluginId", message, context) VALUES ($1, $2, $3, $4)`,
        [newId(), pluginId.slice(0, 80), String(message).slice(0, 2000), context.slice(0, 40)],
      )
      .catch(() => undefined);
  }

  async recoveryStatus() {
    const [errors, paused, settings] = await Promise.all([
      this.db
        .query(
          `SELECT id, "pluginId", message, context, "createdAt" FROM extension_errors
           WHERE "resolvedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 100`,
        )
        .catch(() => []),
      this.db.query(`SELECT "pluginId", reason, "pausedAt" FROM paused_plugins ORDER BY "pausedAt" DESC`).catch(() => []),
      this.settings.getAll().catch(() => ({} as Record<string, unknown>)),
    ]);
    return { errors, paused, safeMode: settings.recoverySafeMode === true };
  }

  async pausePlugin(pluginId: string, reason = 'Paused from recovery screen') {
    await this.db.query(
      `INSERT INTO paused_plugins ("pluginId", reason) VALUES ($1, $2)
       ON CONFLICT ("pluginId") DO UPDATE SET reason = EXCLUDED.reason, "pausedAt" = now()`,
      [pluginId.slice(0, 80), reason.slice(0, 500)],
    );
    return { pluginId, paused: true, note: 'Takes effect on next API restart; the plugin is not loaded then.' };
  }

  async resumePlugin(pluginId: string) {
    await this.db.query(`DELETE FROM paused_plugins WHERE "pluginId" = $1`, [pluginId]);
    await this.db.query(
      `UPDATE extension_errors SET "resolvedAt" = now() WHERE "pluginId" = $1 AND "resolvedAt" IS NULL`,
      [pluginId],
    );
    return { pluginId, paused: false, note: 'Takes effect on next API restart.' };
  }

  async setSafeMode(enabled: boolean) {
    await this.settings.updateMany({ recoverySafeMode: enabled });
    return { safeMode: enabled, note: 'Safe mode applies on next API restart: non-must-use plugins are not loaded.' };
  }

  /** Email a single-use recovery link to the admin address. */
  async sendRecoveryLink() {
    const settings = await this.settings.getAll();
    const to = String(settings.adminEmail ?? '');
    if (!EMAIL_RE.test(to)) throw new BadRequestException('Set a valid admin email first');
    const token = newToken();
    await this.db.query(
      `INSERT INTO recovery_tokens (id, "tokenHash", "expiresAt") VALUES ($1, $2, now() + interval '1 hour')`,
      [newId(), hashToken(token)],
    );
    const origin = String(settings.siteUrl || settings.homeUrl || process.env.WEB_ORIGIN || '').replace(/\/$/, '');
    const link = `${origin}/admin/tools/recovery?token=${token}`;
    await this.mail.send(
      to,
      'OpenPress recovery link',
      `A recovery link was requested for ${String(settings.siteTitle ?? 'your site')}.\n\nOpen it within 1 hour to pause errored plugins and enter safe mode:\n${link}\n\nIf you did not request this, ignore this email.`,
    );
    return { sent: true, to };
  }

  /** Redeem a recovery token: pauses every plugin with unresolved errors. */
  async redeemRecoveryToken(token: string) {
    const row = await this.db.one<{ id: string }>(
      `UPDATE recovery_tokens SET "usedAt" = now()
       WHERE "tokenHash" = $1 AND "usedAt" IS NULL AND "expiresAt" > now()
       RETURNING id`,
      [hashToken(String(token ?? ''))],
    );
    if (!row) throw new BadRequestException('Recovery link is invalid or expired');
    const errored = await this.db.query<{ pluginId: string }>(
      `SELECT DISTINCT "pluginId" FROM extension_errors WHERE "resolvedAt" IS NULL`,
    );
    for (const { pluginId } of errored) await this.pausePlugin(pluginId, 'Paused via recovery link');
    await this.setSafeMode(true);
    return { recovered: true, paused: errored.map((r) => r.pluginId), safeMode: true };
  }

  // ---- Privacy ---------------------------------------------------------

  async createPrivacyRequest(emailInput: string, kindInput: string) {
    const email = String(emailInput ?? '').trim().toLowerCase();
    const kind = kindInput === 'ERASE' ? 'ERASE' : 'EXPORT';
    if (!EMAIL_RE.test(email)) throw new BadRequestException('Enter a valid email address');
    // Enumeration-safe: always answer the same, mail only goes to the
    // address itself, and only when an account/comment exists for it.
    const known = await this.db.one<{ id: string }>(
      `SELECT id FROM users WHERE lower(email) = $1
       UNION SELECT id FROM comments WHERE lower("guestEmail") = $1 LIMIT 1`,
      [email],
    );
    if (known) {
      const token = newToken();
      await this.db.query(
        `INSERT INTO privacy_requests (id, email, kind, "tokenHash", "expiresAt")
         VALUES ($1, $2, $3, $4, now() + interval '48 hours')`,
        [newId(), email, kind, hashToken(token)],
      );
      const settings = await this.settings.getAll();
      const origin = String(settings.siteUrl || settings.homeUrl || process.env.WEB_ORIGIN || '').replace(/\/$/, '');
      await this.mail.send(
        email,
        `Confirm your ${kind === 'ERASE' ? 'data erasure' : 'data export'} request`,
        `Someone requested a ${kind.toLowerCase()} of personal data for this email on ${String(settings.siteTitle ?? 'this site')}.\n\nConfirm within 48 hours:\n${origin}/privacy/confirm?token=${token}\n\nIf this was not you, ignore this email and nothing will happen.`,
      );
    }
    return { ok: true, message: 'If that email has data here, a confirmation link is on its way.' };
  }

  async confirmPrivacyRequest(token: string) {
    const row = await this.db.one<{ id: string; kind: string }>(
      `UPDATE privacy_requests SET status = 'CONFIRMED', "confirmedAt" = now()
       WHERE "tokenHash" = $1 AND status = 'PENDING_CONFIRM' AND "expiresAt" > now()
       RETURNING id, kind`,
      [hashToken(String(token ?? ''))],
    );
    if (!row) throw new BadRequestException('Confirmation link is invalid or expired');
    await this.hooks.doAction('privacy.request_confirmed', { requestId: row.id, kind: row.kind });
    return { confirmed: true, kind: row.kind };
  }

  async listPrivacyRequests() {
    return this.db.query(
      `SELECT id, email, kind, status, "createdAt", "confirmedAt", "completedAt", "resultSummary"
       FROM privacy_requests ORDER BY "createdAt" DESC LIMIT 200`,
    );
  }

  /**
   * Plugin exporter/eraser registries: plugins register descriptors via
   * the `privacy.exporters` / `privacy.erasers` filters and answer
   * `privacy.export.<id>` / `privacy.erase.<id>` filters with the email.
   */
  async privacyRegistries() {
    const [exporters, erasers] = await Promise.all([
      this.hooks.applyFilters('privacy.exporters', [] as unknown[]),
      this.hooks.applyFilters('privacy.erasers', [] as unknown[]),
    ]);
    const clean = (value: unknown) =>
      (Array.isArray(value) ? value : [])
        .filter((v) => v && typeof v === 'object')
        .map((v) => {
          const row = v as Record<string, unknown>;
          return { id: String(row.id ?? '').slice(0, 60), label: String(row.label ?? '').slice(0, 120) };
        })
        .filter((v) => /^[a-z0-9_-]+$/.test(v.id));
    return { exporters: clean(exporters), erasers: clean(erasers) };
  }

  async completePrivacyRequest(id: string) {
    const request = await this.db.one<{ id: string; email: string; kind: string; status: string }>(
      `SELECT id, email, kind, status FROM privacy_requests WHERE id = $1`,
      [id],
    );
    if (!request) throw new NotFoundException('Privacy request not found');
    if (request.status !== 'CONFIRMED') {
      throw new BadRequestException('Only confirmed requests can be completed');
    }
    const registries = await this.privacyRegistries();
    let summary: Record<string, unknown>;
    if (request.kind === 'EXPORT') {
      let core: unknown = null;
      try {
        core = await this.tools.exportPersonalData(request.email);
      } catch {
        core = { note: 'No account for this email; guest data only.' };
      }
      const guestComments = await this.db.query(
        `SELECT id, "contentId", body, status, "createdAt" FROM comments WHERE lower("guestEmail") = $1`,
        [request.email],
      );
      const pluginData: Record<string, unknown> = {};
      for (const exporter of registries.exporters) {
        pluginData[exporter.id] = redact(
          await this.hooks.applyFilters(`privacy.export.${exporter.id}`, null, request.email),
        );
      }
      const payload = { email: request.email, core, guestComments, pluginData };
      await this.mail.send(
        request.email,
        'Your personal data export',
        `Your requested data export is attached in JSON form below.\n\n${JSON.stringify(payload, null, 2).slice(0, 100_000)}`,
      );
      summary = { exported: true, guestComments: guestComments.length, exporters: registries.exporters.map((e) => e.id) };
    } else {
      summary = await this.erasePersonalData(request.email, registries.erasers.map((e) => e.id));
    }
    await this.db.query(
      `UPDATE privacy_requests SET status = 'COMPLETED', "completedAt" = now(), "resultSummary" = $2::jsonb WHERE id = $1`,
      [id, JSON.stringify(summary)],
    );
    await this.hooks.doAction(
      request.kind === 'EXPORT' ? 'privacy.export_created' : 'privacy.erased',
      { requestId: id },
    );
    return { id, status: 'COMPLETED', summary };
  }

  private async erasePersonalData(email: string, eraserIds: string[]) {
    const user = await this.db.one<{ id: string; role: string }>(
      `SELECT id, role FROM users WHERE lower(email) = $1`,
      [email],
    );
    const counts: Record<string, number> = {};
    const guest = await this.db.query<{ id: string }>(
      `UPDATE comments SET "guestName" = 'Anonymous', "guestEmail" = NULL, body = '[removed]'
       WHERE lower("guestEmail") = $1 RETURNING id`,
      [email],
    );
    counts.guestCommentsAnonymized = guest.length;
    if (user && user.role !== 'ADMIN') {
      await this.db.tx(async (sql) => {
        await sql.query(`UPDATE comments SET body = '[removed]' WHERE "authorId" = $1`, [user.id]);
        await sql.query(`DELETE FROM user_meta WHERE "userId" = $1`, [user.id]).catch(() => undefined);
        await sql.query(`DELETE FROM user_sessions WHERE "userId" = $1`, [user.id]).catch(() => undefined);
        // Content is reassigned to the first admin rather than deleted,
        // matching WP erase semantics (posts are site content).
        const admin = await sql.one<{ id: string }>(
          `SELECT id FROM users WHERE role = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1`,
        );
        if (admin) {
          await sql.query(`UPDATE contents SET "authorId" = $2 WHERE "authorId" = $1`, [user.id, admin.id]);
          await sql.query(`UPDATE media SET "uploaderId" = $2 WHERE "uploaderId" = $1`, [user.id, admin.id]).catch(() => undefined);
        }
        await sql.query(`DELETE FROM users WHERE id = $1`, [user.id]);
      });
      counts.accountDeleted = 1;
    } else if (user) {
      counts.accountKeptAdmin = 1;
    }
    for (const eraserId of eraserIds) {
      await this.hooks.applyFilters(`privacy.erase.${eraserId}`, null, email);
    }
    return { erased: true, counts, erasers: eraserIds };
  }

  async rejectPrivacyRequest(id: string) {
    await this.db.query(
      `UPDATE privacy_requests SET status = 'REJECTED' WHERE id = $1 AND status IN ('PENDING_CONFIRM', 'CONFIRMED')`,
      [id],
    );
    return { id, status: 'REJECTED' };
  }

  async privacyPolicy() {
    const s = await this.settings.getAll();
    return {
      text: privacyPolicyText({
        siteTitle: String(s.siteTitle ?? 'OpenPress Site'),
        siteUrl: String(s.siteUrl || s.homeUrl || ''),
        adminEmail: String(s.adminEmail ?? ''),
        commentsEnabled: s.allowComments !== false,
        registrationEnabled: s.allowRegistration === true,
        cookieConsentEnabled: s.cookieConsentEnabled === true,
        retentionCommentDays: clampRetentionDays(s.retentionCommentDays),
      }),
    };
  }

  async runRetention() {
    const s = await this.settings.getAll();
    const result: Record<string, number> = {};
    const commentCutoff = retentionCutoff(s.retentionCommentDays);
    if (commentCutoff) {
      const rows = await this.db.query<{ id: string }>(
        `DELETE FROM comments WHERE status IN ('SPAM', 'TRASHED') AND "createdAt" < $1 RETURNING id`,
        [commentCutoff],
      );
      result.commentsDeleted = rows.length;
    }
    const trashCutoff = retentionCutoff(s.retentionTrashDays);
    if (trashCutoff) {
      const rows = await this.db.query<{ id: string }>(
        `DELETE FROM contents WHERE status = 'TRASHED' AND "updatedAt" < $1 RETURNING id`,
        [trashCutoff],
      );
      result.trashedContentDeleted = rows.length;
    }
    const logCutoff = retentionCutoff(s.retentionLogDays);
    if (logCutoff) {
      const mail = await this.db.query<{ id: string }>(
        `DELETE FROM mail_queue WHERE "createdAt" < $1 RETURNING id`,
        [logCutoff],
      ).catch(() => []);
      result.mailLogDeleted = mail.length;
      const errors = await this.db.query<{ id: string }>(
        `DELETE FROM extension_errors WHERE "resolvedAt" IS NOT NULL AND "createdAt" < $1 RETURNING id`,
        [logCutoff],
      ).catch(() => []);
      result.extensionErrorsDeleted = errors.length;
    }
    await this.db.query(
      `UPDATE privacy_requests SET status = 'EXPIRED'
       WHERE status = 'PENDING_CONFIRM' AND "expiresAt" <= now()`,
    ).catch(() => undefined);
    return result;
  }

  // ---- Email settings / log ---------------------------------------------

  async emailSettings() {
    const s = await this.settings.getAll();
    const enc = await this.db
      .one<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'smtpPasswordEnc'`)
      .catch(() => null);
    const fromAddress = String(s.mailFromAddress || process.env.SMTP_FROM || '');
    return {
      mailFromName: String(s.mailFromName ?? ''),
      mailFromAddress: fromAddress,
      smtpHost: String(s.smtpHost || process.env.SMTP_HOST || ''),
      smtpPort: Number(s.smtpPort || process.env.SMTP_PORT || 587),
      smtpUser: String(s.smtpUser || process.env.SMTP_USER || ''),
      smtpSecure: s.smtpSecure === true || process.env.SMTP_SECURE === 'true',
      smtpPasswordSet: Boolean(enc?.value || process.env.SMTP_PASSWORD),
      dnsGuidance: mailDnsGuidance(fromAddress || String(s.adminEmail ?? '')),
    };
  }

  async updateEmailSettings(input: Record<string, unknown>) {
    const patch: Record<string, unknown> = {};
    if (typeof input.mailFromName === 'string') patch.mailFromName = input.mailFromName.slice(0, 120);
    if (typeof input.mailFromAddress === 'string') {
      const value = input.mailFromAddress.trim();
      if (value && !EMAIL_RE.test(value)) throw new BadRequestException('From address must be a valid email');
      patch.mailFromAddress = value;
    }
    if (typeof input.smtpHost === 'string') patch.smtpHost = input.smtpHost.trim().slice(0, 200);
    if (input.smtpPort !== undefined) {
      const port = Number(input.smtpPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequestException('SMTP port is invalid');
      patch.smtpPort = port;
    }
    if (typeof input.smtpUser === 'string') patch.smtpUser = input.smtpUser.trim().slice(0, 200);
    if (typeof input.smtpSecure === 'boolean') patch.smtpSecure = input.smtpSecure;
    if (Object.keys(patch).length) await this.settings.updateMany(patch);
    if (typeof input.smtpPassword === 'string' && input.smtpPassword) {
      // Encrypted at rest with the same AES-256-GCM helper as TOTP/webhook
      // secrets; stored under an internal key the settings API never exposes.
      await this.db.query(
        `INSERT INTO settings (key, value, autoload, "updatedAt") VALUES ('smtpPasswordEnc', $1::jsonb, false, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
        [JSON.stringify(encryptTotpSecret(input.smtpPassword, smtpKeyMaterial()))],
      );
    }
    return this.emailSettings();
  }

  /** Decrypted SMTP password for the mail transport (never via API). */
  async smtpPassword(): Promise<string> {
    const row = await this.db
      .one<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'smtpPasswordEnc'`)
      .catch(() => null);
    if (typeof row?.value === 'string' && row.value) {
      try {
        return decryptTotpSecret(row.value, smtpKeyMaterial());
      } catch {
        return '';
      }
    }
    return process.env.SMTP_PASSWORD ?? '';
  }

  async testEmail(toInput?: string) {
    const s = await this.settings.getAll();
    const to = String(toInput || s.adminEmail || '').trim();
    if (!EMAIL_RE.test(to)) throw new BadRequestException('Enter a valid test recipient');
    return this.mail.send(
      to,
      `Test email from ${String(s.siteTitle ?? 'OpenPress')}`,
      'This is a test email from your OpenPress site. If you received it, outgoing mail works.',
    );
  }

  async mailLog(limit = 50) {
    const rows = await this.db
      .query(
        `SELECT id, "toAddress", subject, status, error, "createdAt", "sentAt"
         FROM mail_queue ORDER BY "createdAt" DESC LIMIT $1`,
        [Math.min(Math.max(limit, 1), 200)],
      )
      .catch(() => []);
    return redact(rows);
  }

  // ---- Debug / cache -----------------------------------------------------

  async debugStatus() {
    const s = await this.settings.getAll();
    return {
      debugMode: s.debugMode === true,
      cache: this.cache.stats(),
      entries: s.debugMode === true ? debugLog.list(100) : [],
      note: s.debugMode === true ? undefined : 'Enable debug mode to collect recent API errors.',
    };
  }

  async setDebugMode(enabled: boolean) {
    await this.settings.updateMany({ debugMode: enabled });
    if (!enabled) debugLog.clear();
    return { debugMode: enabled };
  }
}
