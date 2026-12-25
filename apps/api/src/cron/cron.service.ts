import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { isUndefinedTable, isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { HooksService } from '../hooks/hooks.service';
import { CRON_HOOK, failureDelaySeconds, nextRun, skippedIntervals } from './cron-schedule';

export interface CronScheduleEvent {
  hook: string;
  runAt: string;
  intervalSeconds: number | null;
  args: unknown[];
}

/**
 * Resolve a cron.before_schedule filter result. `false` vetoes the
 * schedule. Otherwise the plugin may adjust runAt/intervalSeconds/
 * args within the same limits core enforces; the hook name is
 * immutable (a plugin cannot retarget an event at another hook) and
 * any invalid field falls back to the core value.
 */
export function resolveCronScheduleEvent(
  core: CronScheduleEvent,
  result: unknown,
): { vetoed: boolean; event: CronScheduleEvent } {
  if (result === false) return { vetoed: true, event: core };
  const candidate =
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    'event' in (result as Record<string, unknown>) &&
    typeof (result as { event: unknown }).event === 'object'
      ? ((result as { event: Record<string, unknown> }).event)
      : result;
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { vetoed: false, event: core };
  }
  const record = candidate as Record<string, unknown>;
  const event = { ...core };
  if (typeof record.runAt === 'string') {
    const when = new Date(record.runAt);
    if (
      !Number.isNaN(when.getTime()) &&
      when.getTime() <= Date.now() + 10 * 366 * 24 * 3600 * 1000
    ) {
      event.runAt = when.toISOString();
    }
  }
  if (record.intervalSeconds === null) {
    event.intervalSeconds = null;
  } else if (record.intervalSeconds !== undefined) {
    const interval = Math.floor(Number(record.intervalSeconds));
    if (Number.isFinite(interval) && interval >= 15 && interval <= 366 * 24 * 3600) {
      event.intervalSeconds = interval;
    }
  }
  if (Array.isArray(record.args)) {
    const args = record.args.slice(0, 8);
    try {
      if (JSON.stringify(args).length <= 4000) event.args = args;
    } catch {
      // Unserializable args keep the core args.
    }
  }
  return { vetoed: false, event };
}

/**
 * cron.tick result clamp: a plugin may run fewer of the due events
 * this tick (0..dueCount) but can never invent extra work beyond
 * what is actually due. Invalid results run everything due.
 */
export function clampCronTickCount(dueCount: number, result: unknown): number {
  const candidate =
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    'dueCount' in (result as Record<string, unknown>)
      ? (result as { dueCount: unknown }).dueCount
      : result;
  const count = Number(candidate);
  if (!Number.isFinite(count)) return dueCount;
  return Math.max(0, Math.min(dueCount, Math.floor(count)));
}

const DEFAULTS: { hook: string; intervalSeconds: number }[] = [
  { hook: 'openpress.publish_due', intervalSeconds: 30 },
  { hook: 'openpress.purge_stale', intervalSeconds: 3600 },
  { hook: 'openpress.health_beat', intervalSeconds: 300 },
  { hook: 'openpress.retention', intervalSeconds: 86400 },
];

@Injectable()
export class CronService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Cron');
  private timer?: NodeJS.Timeout;

  constructor(
    private db: DbService,
    private hooks: HooksService,
  ) {}

  onModuleInit() {
    this.hooks.addAction('openpress.health_beat', () => this.beat());
    void this.ensureDefaults().catch((error) => this.logger.warn(String(error)));
    this.timer = setInterval(() => {
      void this.tick().catch((error) => this.logger.error(String(error)));
    }, 15_000);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async list() {
    return this.db.query(
      `SELECT id, hook, args, "nextRunAt", "intervalSeconds", attempts, "lastError", "createdAt"
       FROM cron_events ORDER BY "nextRunAt" ASC LIMIT 500`,
    );
  }

  async schedule(input: { hook: string; args?: unknown[]; runAt?: string; intervalSeconds?: number | null }) {
    const hook = input.hook.trim();
    if (!CRON_HOOK.test(hook)) throw new BadRequestException('Invalid cron hook');
    let interval = input.intervalSeconds == null ? null : Math.floor(input.intervalSeconds);
    if (interval !== null && (interval < 15 || interval > 366 * 24 * 3600)) {
      throw new BadRequestException('Recurring events need between 15 seconds and one year');
    }
    let args = Array.isArray(input.args) ? input.args.slice(0, 8) : [];
    if (JSON.stringify(args).length > 4000) throw new BadRequestException('Cron args are too large');
    let when = input.runAt ? new Date(input.runAt) : new Date();
    if (Number.isNaN(when.getTime())) throw new BadRequestException('Invalid runAt');
    if (when.getTime() > Date.now() + 10 * 366 * 24 * 3600 * 1000) {
      throw new BadRequestException('That run date is too far in the future');
    }
    // cron.before_schedule: false vetoes (including core default
    // events); a returned event may adjust runAt/interval/args within
    // core limits, never the hook name.
    const filtered = resolveCronScheduleEvent(
      { hook, runAt: when.toISOString(), intervalSeconds: interval, args },
      await this.hooks.applyFilters('cron.before_schedule', {
        event: { hook, runAt: when.toISOString(), intervalSeconds: interval, args },
      }),
    );
    if (filtered.vetoed) throw new BadRequestException('Scheduling vetoed by a plugin');
    when = new Date(filtered.event.runAt);
    interval = filtered.event.intervalSeconds;
    args = filtered.event.args;
    if (interval) {
      const existing = await this.db.query<{ id: string; args: unknown; nextRunAt: Date }>(
        'SELECT id, args, "nextRunAt" FROM cron_events WHERE hook = $1 AND "intervalSeconds" = $2',
        [hook, interval],
      );
      const match = existing.find((row) => JSON.stringify(row.args ?? []) === JSON.stringify(args));
      if (match) return { id: match.id, hook, nextRunAt: new Date(match.nextRunAt).toISOString(), intervalSeconds: interval, duplicate: true };
    }
    const id = newId();
    try {
      await this.db.query(
        `INSERT INTO cron_events (id, hook, args, "nextRunAt", "intervalSeconds")
         VALUES ($1, $2, $3::jsonb, $4, $5)`,
        [id, hook, JSON.stringify(args), when.toISOString(), interval],
      );
    } catch (error) {
      if (interval && isUniqueViolation(error)) {
        const existing = await this.db.one<{ id: string; nextRunAt: Date }>(
          'SELECT id, "nextRunAt" FROM cron_events WHERE hook = $1 AND "intervalSeconds" = $2 AND args::text = $3',
          [hook, interval, JSON.stringify(args)],
        );
        if (existing) {
          return { id: existing.id, hook, nextRunAt: new Date(existing.nextRunAt).toISOString(), intervalSeconds: interval, duplicate: true };
        }
      }
      throw error;
    }
    // cron.scheduled fires only on an actual insert, not when an
    // identical recurring event already existed (duplicate return).
    await this.hooks.doAction('cron.scheduled', {
      hook,
      runAt: when.toISOString(),
      intervalSeconds: interval,
    });
    return { id, hook, nextRunAt: when.toISOString(), intervalSeconds: interval };
  }

  async unschedule(id: string) {
    const existing = await this.db.one<{ id: string; hook: string }>(
      'SELECT id, hook FROM cron_events WHERE id = $1',
      [id],
    );
    if (!existing) throw new NotFoundException('Scheduled event not found');
    // cron.before_unschedule: returning false vetoes the removal.
    const verdict = await this.hooks.applyFilters<unknown>('cron.before_unschedule', {
      id,
      hook: existing.hook,
    });
    const ok =
      verdict !== null && typeof verdict === 'object' && 'ok' in (verdict as object)
        ? (verdict as { ok: unknown }).ok
        : verdict;
    if (ok === false) throw new BadRequestException('Unscheduling vetoed by a plugin');
    const removed = await this.db.one('DELETE FROM cron_events WHERE id = $1 RETURNING id', [id]);
    if (!removed) throw new NotFoundException('Scheduled event not found');
    await this.hooks.doAction('cron.unscheduled', { id, hook: existing.hook });
    return removed;
  }

  async tick(now = new Date()) {
    let due: {
      id: string;
      hook: string;
      args: unknown[];
      intervalSeconds: number | null;
      attempts: number;
    }[] = [];
    try {
      due = await this.db.query(
        `WITH claimed AS (
           SELECT id FROM cron_events
           WHERE "nextRunAt" <= $1
             AND ("lockedUntil" IS NULL OR "lockedUntil" <= $1)
           ORDER BY "nextRunAt" ASC
           LIMIT 20
           FOR UPDATE SKIP LOCKED
         )
         UPDATE cron_events AS event
         SET "lockedUntil" = $1::timestamptz + interval '5 minutes'
         FROM claimed
         WHERE event.id = claimed.id
         RETURNING event.id, event.hook, event.args, event."intervalSeconds", event.attempts`,
        [now.toISOString()],
      );
    } catch (error) {
      if (isUndefinedTable(error)) return { ran: 0 };
      throw error;
    }
    // cron.tick filter: plugins may defer some due events this tick
    // (clamped to 0..dueCount, never more than actually due). Deferred
    // events are unlocked so the next tick can claim them again.
    if (due.length > 0) {
      const allowed = clampCronTickCount(
        due.length,
        await this.hooks.applyFilters('cron.tick', { dueCount: due.length }),
      );
      if (allowed < due.length) {
        const deferred = due.splice(allowed);
        await this.db
          .query('UPDATE cron_events SET "lockedUntil" = NULL WHERE id = ANY($1::text[])', [
            deferred.map((event) => event.id),
          ])
          .catch(() => undefined);
      }
    }
    let ran = 0;
    const runOne = async (event: (typeof due)[number]) => {
      // Renew the claim while the handler runs so a slow hook is not
      // re-claimed and run concurrently by another replica.
      const heartbeat = setInterval(() => {
        void this.db
          .query(`UPDATE cron_events SET "lockedUntil" = now() + interval '5 minutes' WHERE id = $1`, [event.id])
          .catch(() => undefined);
      }, 60_000);
      heartbeat.unref?.();
      try {
        const args = Array.isArray(event.args) ? event.args : [];
        await this.hooks.doActionStrict(event.hook, ...args);
        if (event.intervalSeconds) {
          const row = await this.db.one<{ nextRunAt: Date }>('SELECT "nextRunAt" FROM cron_events WHERE id = $1', [event.id]);
          const skipped = row ? skippedIntervals(new Date(row.nextRunAt), event.intervalSeconds, now) : 0;
          if (skipped > 0) this.logger.warn(`${event.hook} skipped ${skipped} interval(s); scheduling the next one only`);
          await this.db.query(
            `UPDATE cron_events
             SET "nextRunAt" = $2, "lockedUntil" = NULL, attempts = 0, "lastError" = NULL
             WHERE id = $1`,
            [event.id, nextRun(now, event.intervalSeconds).toISOString()],
          );
        } else {
          await this.db.query('DELETE FROM cron_events WHERE id = $1', [event.id]);
        }
        ran += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const attempts = event.attempts + 1;
        if (!event.intervalSeconds && attempts >= 5) {
          await this.db.query('DELETE FROM cron_events WHERE id = $1', [event.id]);
          this.logger.error(`Dropping cron ${event.hook} after ${attempts} failures: ${message}`);
          return;
        }
        const delay = failureDelaySeconds(attempts, event.intervalSeconds);
        await this.db.query(
          `UPDATE cron_events
           SET "nextRunAt" = $2, "lockedUntil" = NULL, attempts = $3, "lastError" = $4
           WHERE id = $1`,
          [event.id, new Date(now.getTime() + delay * 1000).toISOString(), attempts, message.slice(0, 500)],
        );
      } finally {
        clearInterval(heartbeat);
      }
    };
    // Bounded parallelism: one slow hook must not delay publish_due.
    const queue = [...due];
    const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
      for (;;) {
        const event = queue.shift();
        if (!event) return;
        await runOne(event);
      }
    });
    await Promise.all(workers);
    return { ran };
  }

  private async ensureDefaults() {
    // Collapse duplicates created by racing replicas before ensuring defaults.
    await this.db.query(
      `DELETE FROM cron_events a USING cron_events b
       WHERE a.hook = b.hook AND a."intervalSeconds" IS NOT NULL
         AND b."intervalSeconds" IS NOT NULL AND a.id > b.id
         AND a.hook = ANY($1::text[])`,
      [DEFAULTS.map((event) => event.hook)],
    ).catch(() => undefined);
    for (const event of DEFAULTS) {
      const existing = await this.db.one('SELECT id FROM cron_events WHERE hook = $1 AND "intervalSeconds" IS NOT NULL', [
        event.hook,
      ]);
      if (existing) continue;
      await this.schedule({ hook: event.hook, intervalSeconds: event.intervalSeconds });
    }
  }

  private async beat() {
    await this.db.query(
      `INSERT INTO settings (key, value, autoload, "updatedAt")
       VALUES ('cronHeartbeat', $1::jsonb, false, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, autoload = false, "updatedAt" = now()`,
      [JSON.stringify(new Date().toISOString())],
    );
  }
}
