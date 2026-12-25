import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { decryptTotpSecret, encryptTotpSecret } from '../auth/totp';
import { signWebhookBody } from '../cms/publishing';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { isPublicHostname, requestPublic } from '../security/outbound-url';
import { HooksService } from '../hooks/hooks.service';

const EVENTS = ['content.published', 'content.created', 'comment.created'];
export const WEBHOOK_LIMITS = {
  maxWebhooks: 50,
  concurrency: 5,
  /** Total delivery attempts (first try + durable retries). */
  attempts: 5,
  timeoutMs: 8000,
  deliveriesKeptPerWebhook: 1000,
  allowedPorts: [80, 443, 8080, 8443] as readonly number[],
} as const;

const SECRET_PREFIX = 'enc:v1:';

/** Bounded exponential backoff between durable delivery attempts. */
export function webhookRetryDelayMs(attempt: number): number {
  const step = Math.max(1, Math.floor(attempt) || 1);
  return Math.min(30_000 * 2 ** (step - 1), 30 * 60_000);
}

/** 2xx succeeds; 408/429 and 5xx/network errors retry; other 4xx do not. */
export function webhookRetryable(status: number | null): boolean {
  if (status === null) return true;
  if (status >= 200 && status < 300) return false;
  if (status >= 400 && status < 500) return status === 408 || status === 429;
  return true;
}

function keyMaterial() {
  return process.env.WEBHOOK_SECRET_KEY || process.env.JWT_SECRET || 'openpress-dev-secret';
}

/**
 * Secrets are encrypted at rest (AES-256-GCM via the existing TOTP crypto
 * helper) because HMAC signing needs the plaintext at delivery time, so a
 * one-way hash cannot work. Legacy plaintext rows still verify and are
 * re-encrypted on first delivery.
 */
export function encryptWebhookSecret(secret: string) {
  return SECRET_PREFIX + encryptTotpSecret(secret, keyMaterial());
}

export function decryptWebhookSecret(stored: string) {
  if (!stored.startsWith(SECRET_PREFIX)) return stored;
  return decryptTotpSecret(stored.slice(SECRET_PREFIX.length), keyMaterial());
}

const PRIVATE_PAYLOAD_KEYS = new Set([
  'guestEmail', 'authorIp', 'userAgent', 'passwordHash', 'password', 'email',
]);

/** Webhook bodies leave the site; strip guest PII and credential fields. */
export function sanitizeWebhookPayload(payload: unknown): unknown {
  if (Array.isArray(payload)) return payload.slice(0, 100).map(sanitizeWebhookPayload);
  if (!payload || typeof payload !== 'object') return payload;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (PRIVATE_PAYLOAD_KEYS.has(key)) continue;
    out[key] =
      value && typeof value === 'object' ? sanitizeWebhookPayload(value) : value;
  }
  return out;
}

export function validateWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BadRequestException('Enter a valid webhook URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('Webhook URL must be http(s)');
  }
  if (url.username || url.password) {
    throw new BadRequestException('Webhook URL must not contain credentials');
  }
  if (!isPublicHostname(url.hostname)) {
    throw new BadRequestException('Webhook URL must be a public host');
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!WEBHOOK_LIMITS.allowedPorts.includes(port)) {
    throw new BadRequestException(`Webhook port must be one of ${WEBHOOK_LIMITS.allowedPorts.join(', ')}`);
  }
  return url;
}

@Injectable()
export class WebhooksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Webhooks');
  private drainTimer?: NodeJS.Timeout;
  private draining = false;
  private schemaReady?: Promise<boolean>;

  constructor(
    private db: DbService,
    private hooks: HooksService,
  ) {}

  onModuleInit() {
    for (const event of EVENTS) {
      // Fire-and-forget: publishing must never wait on webhook endpoints.
      this.hooks.addAction(event, (payload: unknown) => {
        void this.dispatch(event, payload).catch((error: unknown) => {
          this.logger.warn(`Webhook dispatch for ${event} failed: ${String(error)}`);
        });
      });
    }
    // Durable retries: drain anything a previous process left pending,
    // then keep draining on a timer. Publishing never waits on this.
    void this.drainDue().catch((error: unknown) =>
      this.logger.warn(`Webhook retry drain failed: ${String(error)}`),
    );
    this.drainTimer = setInterval(() => {
      void this.drainDue().catch((error: unknown) =>
        this.logger.warn(`Webhook retry drain failed: ${String(error)}`),
      );
    }, 30_000);
    this.drainTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.drainTimer) clearInterval(this.drainTimer);
  }

  list() {
    return this.db.query(
      `SELECT id, name, url, events, active, "createdAt" FROM webhooks ORDER BY "createdAt" DESC LIMIT 100`,
    );
  }

  async create(input: { name: string; url: string; events?: string[] }) {
    const name = input.name.trim().slice(0, 100);
    if (!name) throw new BadRequestException('Enter a webhook name');
    const url = validateWebhookUrl(input.url);
    const events = (input.events?.length ? input.events : ['content.published']).filter((event) =>
      EVENTS.includes(event),
    );
    if (!events.length) throw new BadRequestException('Choose at least one known event');
    const count = await this.db.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM webhooks',
    );
    if ((count?.count ?? 0) >= WEBHOOK_LIMITS.maxWebhooks) {
      throw new BadRequestException(`At most ${WEBHOOK_LIMITS.maxWebhooks} webhooks are allowed`);
    }
    const secret = newId() + newId();
    const row = await this.db.one(
      `INSERT INTO webhooks (id, name, url, secret, events)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id, name, url, events, active, "createdAt"`,
      [newId(), name, url.toString(), encryptWebhookSecret(secret), JSON.stringify(events)],
    );
    return { ...row, secret };
  }

  async remove(id: string) {
    const row = await this.db.one('DELETE FROM webhooks WHERE id = $1 RETURNING id', [id]);
    return { id, deleted: Boolean(row) };
  }

  /**
   * Enqueue one durable delivery row per subscribed webhook, then drain.
   * The row carries the PII-stripped body, attempt count and next-run
   * time (migration 012), so a restart mid-backoff resumes the retry
   * instead of losing it. Returns once rows are queued; delivery itself
   * is fire-and-forget and never blocks publishing.
   */
  async dispatch(event: string, payload: unknown) {
    const hooks = await this.db.query<{ id: string; url: string; secret: string }>(
      `SELECT id, url, secret FROM webhooks
       WHERE active = true AND events ? $1
       ORDER BY "createdAt" ASC
       LIMIT $2`,
      [event, WEBHOOK_LIMITS.maxWebhooks],
    );
    if (!hooks.length) return;
    const sentAt = new Date().toISOString();
    let body = JSON.stringify({ event, payload: sanitizeWebhookPayload(payload), sentAt });
    if (body.length > 262_144) {
      body = JSON.stringify({ event, payload: { truncated: true }, sentAt });
    }
    const queued = await this.ensureQueueSchema();
    for (const hook of hooks) {
      if (!queued) {
        // Unmigrated database without DDL rights: fall back to bounded
        // in-memory retries rather than dropping the delivery.
        void this.deliverInMemory(hook, event, body, sentAt);
        continue;
      }
      await this.db.query(
        `INSERT INTO webhook_deliveries (id, "webhookId", event, body, "sentAt", attempts, "nextAttemptAt")
         VALUES ($1, $2, $3, $4, $5, 0, now())`,
        [newId(), hook.id, event, body, sentAt],
      );
    }
    if (queued) void this.drainDue();
  }

  /** Claim and attempt due deliveries. Safe to call concurrently. */
  async drainDue(): Promise<number> {
    if (this.draining) return 0;
    this.draining = true;
    try {
      if (!(await this.ensureQueueSchema())) return 0;
      // Claim with a lease so replicas never attempt the same row twice;
      // a crashed claimant's row becomes due again when the lease lapses.
      const rows = await this.db.query<{
        id: string;
        webhookId: string;
        event: string;
        body: string;
        sentAt: Date | string;
        attempts: number;
      }>(
        `UPDATE webhook_deliveries AS delivery
         SET "nextAttemptAt" = now() + interval '2 minutes'
         WHERE delivery.id IN (
           SELECT id FROM webhook_deliveries
           WHERE "nextAttemptAt" IS NOT NULL AND "nextAttemptAt" <= now() AND body IS NOT NULL
           ORDER BY "nextAttemptAt" ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING delivery.id, delivery."webhookId", delivery.event, delivery.body,
                   delivery."sentAt", delivery.attempts`,
        [WEBHOOK_LIMITS.concurrency],
      );
      await Promise.all(rows.map((row) => this.attemptQueued(row)));
      return rows.length;
    } finally {
      this.draining = false;
    }
  }

  private async attemptQueued(row: {
    id: string;
    webhookId: string;
    event: string;
    body: string;
    sentAt: Date | string;
    attempts: number;
  }) {
    const attempts = row.attempts + 1;
    const sentAt = new Date(row.sentAt).toISOString();
    const finish = async (status: number | null, error: string | null, retry: boolean) => {
      const again = retry && attempts < WEBHOOK_LIMITS.attempts;
      await this.db.query(
        `UPDATE webhook_deliveries
         SET status = $2, error = $3, attempts = $4, "lastAttemptAt" = now(),
             "nextAttemptAt" = $5, body = CASE WHEN $5::timestamptz IS NULL THEN NULL ELSE body END
         WHERE id = $1`,
        [
          row.id,
          status,
          error?.slice(0, 500) ?? null,
          attempts,
          again ? new Date(Date.now() + webhookRetryDelayMs(attempts)).toISOString() : null,
        ],
      );
      if (!again) await this.prune(row.webhookId);
    };
    const hook = await this.db.one<{ id: string; url: string; secret: string; active: boolean }>(
      'SELECT id, url, secret, active FROM webhooks WHERE id = $1',
      [row.webhookId],
    );
    if (!hook || !hook.active) {
      await finish(null, 'webhook removed or inactive', false);
      return;
    }
    const prepared = await this.prepare(hook);
    if (!prepared) {
      await finish(null, 'stored secret could not be decrypted or URL refused', false);
      return;
    }
    const { status, error } = await this.attemptOnce(
      prepared,
      row.event,
      row.body,
      sentAt,
      row.id,
      attempts,
    );
    if (error) this.logger.warn(`Webhook ${hook.id} attempt ${attempts} failed: ${error}`);
    await finish(status, error, webhookRetryable(status));
  }

  /** Decrypt/upgrade the secret and validate the target; null = refuse. */
  private async prepare(hook: { id: string; url: string; secret: string }) {
    let secret: string;
    try {
      secret = decryptWebhookSecret(hook.secret);
    } catch {
      return null;
    }
    if (!hook.secret.startsWith(SECRET_PREFIX)) {
      // Opportunistically upgrade a legacy plaintext secret at rest.
      await this.db
        .query('UPDATE webhooks SET secret = $2 WHERE id = $1', [hook.id, encryptWebhookSecret(secret)])
        .catch(() => undefined);
    }
    try {
      return { target: validateWebhookUrl(hook.url), secret };
    } catch {
      return null;
    }
  }

  private async attemptOnce(
    prepared: { target: URL; secret: string },
    event: string,
    body: string,
    sentAt: string,
    deliveryId: string,
    attempt: number,
  ): Promise<{ status: number | null; error: string | null }> {
    try {
      const response = await requestPublic(prepared.target.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openpress-event': event,
          'x-openpress-delivery': deliveryId,
          'x-openpress-timestamp': sentAt,
          'x-openpress-attempt': String(attempt),
          'x-openpress-signature': `sha256=${signWebhookBody(prepared.secret, body)}`,
        },
        body,
        timeoutMs: WEBHOOK_LIMITS.timeoutMs,
        maxBytes: 65_536,
        allowedPorts: WEBHOOK_LIMITS.allowedPorts,
      });
      const ok = response.status >= 200 && response.status < 300;
      return { status: response.status, error: ok ? null : `HTTP ${response.status}` };
    } catch (err) {
      return { status: null, error: err instanceof Error ? err.message : 'delivery failed' };
    }
  }

  /** Pre-migration fallback: bounded in-memory attempts, then history row. */
  private async deliverInMemory(
    hook: { id: string; url: string; secret: string },
    event: string,
    body: string,
    sentAt: string,
  ) {
    const deliveryId = newId();
    const prepared = await this.prepare(hook);
    if (!prepared) {
      await this.record(hook.id, event, null, 'stored secret could not be decrypted or URL refused');
      return;
    }
    let status: number | null = null;
    let error: string | null = null;
    for (let attempt = 1; attempt <= WEBHOOK_LIMITS.attempts; attempt += 1) {
      ({ status, error } = await this.attemptOnce(prepared, event, body, sentAt, deliveryId, attempt));
      if (!error || !webhookRetryable(status)) break;
      if (attempt < WEBHOOK_LIMITS.attempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * attempt * 1000));
      }
    }
    if (error) this.logger.warn(`Webhook ${hook.id} failed: ${error}`);
    await this.record(hook.id, event, status, error);
    await this.prune(hook.id);
  }

  /**
   * Migration 012 adds the queue columns; this best-effort bootstrap keeps
   * an unmigrated install working (same pattern as auth-schema). Returns
   * false when the columns are unavailable so dispatch can fall back.
   */
  private ensureQueueSchema(): Promise<boolean> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        try {
          await this.db.query(
            `ALTER TABLE webhook_deliveries
               ADD COLUMN IF NOT EXISTS body TEXT,
               ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMPTZ,
               ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
               ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMPTZ,
               ADD COLUMN IF NOT EXISTS "lastAttemptAt" TIMESTAMPTZ`,
          );
          await this.db.query(
            `CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
             ON webhook_deliveries ("nextAttemptAt") WHERE "nextAttemptAt" IS NOT NULL`,
          );
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.schemaReady;
  }

  private async record(webhookId: string, event: string, status: number | null, error: string | null) {
    await this.db.query(
      `INSERT INTO webhook_deliveries (id, "webhookId", event, status, error)
       VALUES ($1, $2, $3, $4, $5)`,
      [newId(), webhookId, event, status, error?.slice(0, 500) ?? null],
    );
  }

  private async prune(webhookId: string) {
    // Keep the newest completed deliveries; pending rows are never pruned.
    await this.db
      .query(
        `DELETE FROM webhook_deliveries
         WHERE "webhookId" = $1
           AND "nextAttemptAt" IS NULL
           AND id NOT IN (
             SELECT id FROM webhook_deliveries
             WHERE "webhookId" = $1 AND "nextAttemptAt" IS NULL
             ORDER BY "createdAt" DESC
             LIMIT $2
           )`,
        [webhookId, WEBHOOK_LIMITS.deliveriesKeptPerWebhook],
      )
      .catch(() => undefined);
  }
}
