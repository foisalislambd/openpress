import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { HooksService } from '../hooks/hooks.service';
import { SettingsService } from '../settings/settings.service';
import { decryptTotpSecret } from '../auth/totp';
import { mailHtml } from '../p10/p10-helpers';
import {
  isValidMailFrom,
  mergeMailTransportConfig,
  normalizeMailContentType,
  redactMailTransportConfig,
  sanitizeMailFromName,
  scrubMailError,
} from './mail-hooks';

@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger('Mail');

  constructor(
    private db: DbService,
    private hooks: HooksService,
    private settings: SettingsService,
  ) {}

  onModuleInit() {
    // Fire-and-forget: commenting must never wait on SMTP.
    this.hooks.addAction('comment.created', (comment: unknown) => {
      void this.notifyComment(comment).catch((error: unknown) => {
        this.logger.warn(`Comment notification failed: ${String(error)}`);
      });
    });
  }

  async send(to: string, subject: string, body: string) {
    const filtered = await this.hooks.applyFilters('wp_mail', { to, subject, text: body });
    const mail = filtered && typeof filtered === 'object' ? (filtered as { to?: unknown; subject?: unknown; text?: unknown }) : {};
    const nextTo = typeof mail.to === 'string' ? mail.to : to;
    const nextSubject = typeof mail.subject === 'string' ? mail.subject : subject;
    const nextBody = typeof mail.text === 'string' ? mail.text : body;
    const id = newId();
    const settings = await this.settings.getAll().catch(() => ({} as Record<string, unknown>));
    // mail.from / mail.from_name / mail.content_type filters. Core
    // sends text + HTML, so the core content type is 'html'; a plugin
    // returning 'text' drops the HTML part. Invalid results keep core.
    const smtpUser = String(settings.smtpUser || process.env.SMTP_USER || '');
    let fromAddress = String(
      settings.mailFromAddress || process.env.SMTP_FROM || smtpUser || 'openpress@localhost',
    );
    const fromResult = await this.hooks.applyFilters('mail.from', { from: fromAddress });
    const fromCandidate =
      fromResult !== null && typeof fromResult === 'object' && 'from' in (fromResult as object)
        ? (fromResult as { from: unknown }).from
        : fromResult;
    if (isValidMailFrom(fromCandidate)) fromAddress = fromCandidate.trim();
    let fromName = sanitizeMailFromName(settings.mailFromName) ?? '';
    const nameResult = await this.hooks.applyFilters('mail.from_name', { name: fromName });
    const nameCandidate =
      nameResult !== null && typeof nameResult === 'object' && 'name' in (nameResult as object)
        ? (nameResult as { name: unknown }).name
        : nameResult;
    const filteredName = sanitizeMailFromName(nameCandidate);
    if (filteredName !== null) fromName = filteredName;
    const typeResult = await this.hooks.applyFilters('mail.content_type', { type: 'html' });
    const typeCandidate =
      typeResult !== null && typeof typeResult === 'object' && 'type' in (typeResult as object)
        ? (typeResult as { type: unknown }).type
        : typeResult;
    const contentType = normalizeMailContentType(typeCandidate) ?? 'html';
    const html = mailHtml({
      siteTitle: String(settings.siteTitle ?? 'OpenPress'),
      subject: nextSubject,
      text: nextBody,
    });
    await this.db.query(
      `INSERT INTO mail_queue (id, "toAddress", subject, body, status) VALUES ($1, $2, $3, $4, 'QUEUED')`,
      [id, nextTo, nextSubject, nextBody],
    );
    await this.db
      .query(`UPDATE mail_queue SET html = $2 WHERE id = $1`, [id, html])
      .catch(() => undefined);
    // Settings UI wins over env; env remains the deploy-time fallback.
    const host = String(settings.smtpHost || process.env.SMTP_HOST || '');
    if (!host || !nextTo) {
      return { id, status: 'QUEUED' as const };
    }
    let smtpPass = '';
    try {
      const user = smtpUser;
      let pass = process.env.SMTP_PASSWORD ?? '';
      const enc = await this.db
        .one<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'smtpPasswordEnc'`)
        .catch(() => null);
      if (typeof enc?.value === 'string' && enc.value) {
        try {
          pass = decryptTotpSecret(
            enc.value,
            process.env.WEBHOOK_SECRET_KEY || process.env.JWT_SECRET || 'openpress-dev-secret',
          );
        } catch {
          pass = '';
        }
      }
      smtpPass = pass;
      // mail.transport filter over a redacted config (host/port/
      // secure/from only). The SMTP user/password never enter the
      // payload and a filter result can never supply them; core
      // credentials below always win.
      const coreConfig = redactMailTransportConfig({
        host,
        port: Number(settings.smtpPort || process.env.SMTP_PORT || 587),
        secure: settings.smtpSecure === true || process.env.SMTP_SECURE === 'true',
        from: fromAddress,
      });
      const transportResult = await this.hooks.applyFilters('mail.transport', {
        config: { ...coreConfig },
      });
      const config = mergeMailTransportConfig(coreConfig, transportResult);
      fromAddress = config.from;
      const transport = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        auth: user && pass ? { user, pass } : undefined,
      });
      await transport.sendMail({
        from: fromName ? `"${fromName}" <${fromAddress}>` : fromAddress,
        to: nextTo,
        subject: nextSubject,
        text: nextBody,
        ...(contentType === 'html' ? { html } : {}),
      });
      await this.db.query(`UPDATE mail_queue SET status = 'SENT' WHERE id = $1`, [id]);
      await this.db
        .query(`UPDATE mail_queue SET "sentAt" = now() WHERE id = $1`, [id])
        .catch(() => undefined);
      // mail.sent: recipient + subject only, never the body.
      await this.hooks.doAction('mail.sent', { to: nextTo, subject: nextSubject });
      return { id, status: 'SENT' as const };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'send failed';
      this.logger.warn(message);
      await this.db.query(`UPDATE mail_queue SET status = 'FAILED' WHERE id = $1`, [id]);
      await this.db
        .query(`UPDATE mail_queue SET error = $2 WHERE id = $1`, [id, message.slice(0, 1000)])
        .catch(() => undefined);
      // mail.failed: no body, and the error is scrubbed of the SMTP
      // credentials in case the transport echoed them.
      await this.hooks.doAction('mail.failed', {
        to: nextTo,
        subject: nextSubject,
        error: scrubMailError(error, [smtpPass, smtpUser]),
      });
      return { id, status: 'FAILED' as const };
    }
  }

  private async notifyComment(comment: unknown) {
    const row = comment as { contentId?: string; body?: string; status?: string };
    if (!row?.contentId) return;
    const settings = await this.settings.getAll();
    if (settings.commentNotify === false) return;
    const content = await this.db.one<{ title: string; email: string }>(
      `SELECT c.title, u.email
       FROM contents c
       JOIN users u ON u.id = c."authorId"
       WHERE c.id = $1`,
      [row.contentId],
    );
    const recipients = new Set<string>();
    if (content?.email) recipients.add(content.email);
    if (typeof settings.adminEmail === 'string' && settings.adminEmail.includes('@')) {
      recipients.add(settings.adminEmail);
    }
    const subject = `New comment on ${content?.title ?? 'a post'}`;
    let body = `Status: ${row.status ?? 'PENDING'}\n\n${row.body ?? ''}`;
    let toList = [...recipients];
    if ((row.status ?? 'PENDING') === 'PENDING') {
      const filteredText = await this.hooks.applyFilters('comment.moderation_text', body, {
        comment: { contentId: row.contentId, status: row.status },
      });
      if (typeof filteredText === 'string' && filteredText) body = filteredText.slice(0, 5000);
      // Narrow-only: plugins may drop recipients, never add new addresses.
      const filteredRecipients = await this.hooks.applyFilters(
        'comment.moderation_recipients',
        toList,
        { comment: { contentId: row.contentId, status: row.status } },
      );
      if (Array.isArray(filteredRecipients)) {
        const allowed = new Set(toList.map((email) => email.toLowerCase()));
        toList = filteredRecipients.filter(
          (email): email is string => typeof email === 'string' && allowed.has(email.toLowerCase()),
        );
      }
    }
    await Promise.all(toList.map((to) => this.send(to, subject, body)));
  }
}
