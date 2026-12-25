import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { CapabilitiesService } from '../auth/capabilities.service';
import { CronService } from '../cron/cron.service';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { HooksService } from '../hooks/hooks.service';
import { AuditService } from '../platform/audit.service';
import { currentSiteId, runWithSite } from '../sites/site-context';
import { sanitizeChangesetChanges, validateScheduleTime } from './changeset-policy';
import { SettingsService } from './settings.service';

export interface ChangesetRow {
  id: string;
  siteId: string;
  authorId: string | null;
  title: string;
  changes: Record<string, unknown>;
  status: string;
  scheduledAt: Date | null;
  appliedAt: Date | null;
  cronEventId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const COLUMNS = `id, "siteId", "authorId", title, changes, status,
  "scheduledAt", "appliedAt", "cronEventId", "createdAt", "updatedAt"`;

/**
 * Customizer changesets with scheduled publish. Saving requires the
 * customize/edit_theme_options capability on the primary site (customizer
 * settings are global, like core settings). A scheduled changeset gets
 * a one-off cron event; the cron handler applies it through the same
 * SettingsService.updateMany sanitizers as a manual publish, with no
 * actor (authorization happened at save time and the key whitelist in
 * changeset-policy bounds what can ever apply).
 */
@Injectable()
export class ChangesetsService implements OnModuleInit {
  private readonly logger = new Logger('Changesets');

  constructor(
    private db: DbService,
    private settings: SettingsService,
    private caps: CapabilitiesService,
    private cron: CronService,
    private hooks: HooksService,
    private audit: AuditService,
  ) {}

  onModuleInit() {
    this.hooks.addAction('openpress.apply_changeset', (id: unknown) =>
      this.applyDue(typeof id === 'string' ? id : undefined),
    );
    this.hooks.addAction('openpress.apply_changesets', () => this.applyDue());
  }

  async list(actorId: string) {
    await this.assertCanCustomize(actorId);
    // customize_register equivalent: the changeset list is the customizer
    // data endpoint the admin customize screen loads first (after the
    // customize capability check, never for anonymous callers).
    // Notification only — plugin settings register via the plugin API,
    // no registry object is passed to handlers.
    await this.hooks.doAction('customizer.register', { siteId: currentSiteId() });
    return this.db.query<ChangesetRow>(
      `SELECT ${COLUMNS} FROM customizer_changesets
       WHERE "siteId" = $1 ORDER BY "createdAt" DESC LIMIT 100`,
      [currentSiteId()],
    );
  }

  async create(
    actorId: string,
    input: { title?: string; changes: unknown; scheduledAt?: string | null },
  ) {
    await this.assertCanCustomize(actorId);
    const sanitized = sanitizeChangesetChanges(input.changes);
    if (!sanitized.ok) throw new BadRequestException(sanitized.error);
    let scheduledAt: Date | null = null;
    if (input.scheduledAt) {
      const checked = validateScheduleTime(input.scheduledAt);
      if (!checked.ok) throw new BadRequestException(checked.error);
      scheduledAt = checked.at;
    }
    const id = newId();
    const status = scheduledAt ? 'scheduled' : 'draft';
    await this.db.query(
      `INSERT INTO customizer_changesets
         (id, "siteId", "authorId", title, changes, status, "scheduledAt")
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        id,
        currentSiteId(),
        actorId,
        String(input.title ?? '').trim().slice(0, 120),
        JSON.stringify(sanitized.changes),
        status,
        scheduledAt,
      ],
    );
    if (scheduledAt) await this.scheduleCron(id, scheduledAt);
    await this.audit.record('customizer.changeset_created', { id, status }, actorId);
    return this.get(id);
  }

  /** Schedule (or reschedule) a draft/scheduled changeset. */
  async schedule(actorId: string, id: string, scheduledAt: string) {
    await this.assertCanCustomize(actorId);
    const row = await this.get(id);
    if (row.status === 'applied' || row.status === 'cancelled') {
      throw new BadRequestException(`A ${row.status} changeset cannot be scheduled`);
    }
    const checked = validateScheduleTime(scheduledAt);
    if (!checked.ok) throw new BadRequestException(checked.error);
    await this.unscheduleCron(row);
    await this.db.query(
      `UPDATE customizer_changesets
       SET status = 'scheduled', "scheduledAt" = $2, "updatedAt" = now()
       WHERE id = $1 AND "siteId" = $3`,
      [id, checked.at, currentSiteId()],
    );
    await this.scheduleCron(id, checked.at);
    await this.audit.record('customizer.changeset_scheduled', { id }, actorId);
    return this.get(id);
  }

  async cancel(actorId: string, id: string) {
    await this.assertCanCustomize(actorId);
    const row = await this.get(id);
    if (row.status === 'applied') {
      throw new BadRequestException('An applied changeset cannot be cancelled');
    }
    await this.unscheduleCron(row);
    await this.db.query(
      `UPDATE customizer_changesets
       SET status = 'cancelled', "cronEventId" = NULL, "updatedAt" = now()
       WHERE id = $1 AND "siteId" = $2`,
      [id, currentSiteId()],
    );
    await this.audit.record('customizer.changeset_cancelled', { id }, actorId);
    return this.get(id);
  }

  /** Publish a draft/scheduled changeset right now. */
  async publishNow(actorId: string, id: string) {
    await this.assertCanCustomize(actorId);
    const row = await this.get(id);
    if (row.status === 'applied' || row.status === 'cancelled') {
      throw new BadRequestException(`A ${row.status} changeset cannot be published`);
    }
    await this.unscheduleCron(row);
    await this.apply(row);
    await this.audit.record('customizer.changeset_published', { id }, actorId);
    return this.get(id);
  }

  /**
   * Cron entry point: apply one due changeset by id, or sweep every
   * due scheduled changeset. Idempotent — the status transition is
   * claimed atomically so a double fire cannot apply twice.
   */
  async applyDue(id?: string) {
    const rows = id
      ? await this.db.query<ChangesetRow>(
          `SELECT ${COLUMNS} FROM customizer_changesets
           WHERE id = $1 AND status = 'scheduled' AND "scheduledAt" <= now()`,
          [id],
        )
      : await this.db.query<ChangesetRow>(
          `SELECT ${COLUMNS} FROM customizer_changesets
           WHERE status = 'scheduled' AND "scheduledAt" <= now()
           ORDER BY "scheduledAt" ASC LIMIT 20`,
        );
    let applied = 0;
    for (const row of rows) {
      try {
        await runWithSite(row.siteId, () => this.apply(row));
        applied += 1;
      } catch (error) {
        this.logger.error(`Changeset ${row.id} failed to apply: ${error}`);
        throw error;
      }
    }
    return { applied };
  }

  private async apply(row: ChangesetRow) {
    const claimed = await this.db.one<{ id: string }>(
      `UPDATE customizer_changesets
       SET status = 'applied', "appliedAt" = now(), "cronEventId" = NULL, "updatedAt" = now()
       WHERE id = $1 AND status IN ('draft', 'scheduled')
       RETURNING id`,
      [row.id],
    );
    if (!claimed) return;
    const sanitized = sanitizeChangesetChanges(row.changes);
    if (!sanitized.ok) throw new BadRequestException(sanitized.error);
    try {
      await this.settings.updateMany(sanitized.changes);
    } catch (error) {
      // Roll the claim back so cron retry/backoff can try again.
      await this.db.query(
        `UPDATE customizer_changesets
         SET status = $2, "appliedAt" = NULL, "updatedAt" = now() WHERE id = $1`,
        [row.id, row.scheduledAt ? 'scheduled' : 'draft'],
      );
      throw error;
    }
    await this.hooks.doAction('customizer.changeset_applied', { id: row.id });
    // customizer.saved: a changeset publish (manual or scheduled) is
    // the customizer save path; changedKeys only, never values.
    await this.hooks.doAction('customizer.saved', {
      siteId: row.siteId,
      changedKeys: Object.keys(sanitized.changes),
    });
  }

  private async get(id: string): Promise<ChangesetRow> {
    const row = await this.db.one<ChangesetRow>(
      `SELECT ${COLUMNS} FROM customizer_changesets WHERE id = $1 AND "siteId" = $2`,
      [id, currentSiteId()],
    );
    if (!row) throw new NotFoundException('Changeset not found');
    return row;
  }

  private async scheduleCron(id: string, at: Date) {
    const event = await this.cron.schedule({
      hook: 'openpress.apply_changeset',
      args: [id],
      runAt: at.toISOString(),
    });
    await this.db.query(
      'UPDATE customizer_changesets SET "cronEventId" = $2 WHERE id = $1',
      [id, event.id],
    );
  }

  private async unscheduleCron(row: ChangesetRow) {
    if (!row.cronEventId) return;
    await this.cron.unschedule(row.cronEventId).catch(() => undefined);
  }

  private async assertCanCustomize(actorId: string) {
    const allowed = await this.caps.allowsAny(actorId, ['customize', 'edit_theme_options']);
    if (!allowed) {
      throw new ForbiddenException('You cannot use the customizer');
    }
    await this.caps.assertGlobalSurface(actorId);
  }
}
