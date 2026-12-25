import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { HooksService } from '../hooks/hooks.service';
import { SettingsService } from '../settings/settings.service';
import { decryptTotpSecret } from '../auth/totp';
import { mailHtml } from '../p10/p10-helpers';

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
    try {
      const user = String(settings.smtpUser || process.env.SMTP_USER || '');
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
      const transport = nodemailer.createTransport({
        host,
        port: Number(settings.smtpPort || process.env.SMTP_PORT || 587),
        secure: settings.smtpSecure === true || process.env.SMTP_SECURE === 'true',
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        auth: user && pass ? { user, pass } : undefined,
      });
      const fromAddress = String(
        settings.mailFromAddress || process.env.SMTP_FROM || user || 'openpress@localhost',
      );
      const fromName = String(settings.mailFromName ?? '').replace(/[<>"\r\n]/g, '').slice(0, 120);
      await transport.sendMail({
        from: fromName ? `"${fromName}" <${fromAddress}>` : fromAddress,
        to: nextTo,
        subject: nextSubject,
        text: nextBody,
        html,
      });
      await this.db.query(`UPDATE mail_queue SET status = 'SENT' WHERE id = $1`, [id]);
      await this.db
        .query(`UPDATE mail_queue SET "sentAt" = now() WHERE id = $1`, [id])
        .catch(() => undefined);
      return { id, status: 'SENT' as const };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'send failed';
      this.logger.warn(message);
      await this.db.query(`UPDATE mail_queue SET status = 'FAILED' WHERE id = $1`, [id]);
      await this.db
        .query(`UPDATE mail_queue SET error = $2 WHERE id = $1`, [id, message.slice(0, 1000)])
        .catch(() => undefined);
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
    const body = `Status: ${row.status ?? 'PENDING'}\n\n${row.body ?? ''}`;
    await Promise.all([...recipients].map((to) => this.send(to, subject, body)));
  }
}
