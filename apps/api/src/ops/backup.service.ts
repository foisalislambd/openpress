import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import AdmZip from 'adm-zip';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { basename, join, resolve } from 'path';
import { DbService } from '../db/db.service';
import { OPENPRESS_VERSION } from '../extensions/plugin-manifest';
import { AuditService } from '../platform/audit.service';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { sanitizeCounts } from '../hooks/h4c-hooks';
import {
  BACKUP_TABLES,
  BackupDocument,
  buildBackup,
  parseBackup,
  sortByParentDepth,
  summarizeBackup,
} from './backup-format';

export const BACKUP_DIR = resolve(process.cwd(), process.env.BACKUP_DIR ?? 'backups');
const UPLOAD_DIR = resolve(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads');
/** Refuse to build a media zip larger than this in memory. */
const MAX_MEDIA_ZIP_BYTES = 512 * 1024 * 1024;
export const RESTORE_CONFIRMATION = 'RESTORE';

export interface StoredBackup {
  id: string;
  kind: string;
  createdAt: string;
  sizeBytes: number;
  checksum: string;
  summary: unknown;
}

@Injectable()
export class BackupService implements OnModuleInit {
  private readonly logger = new Logger(BackupService.name);
  private timer: NodeJS.Timeout | null = null;

  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    private audit: AuditService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  onModuleInit() {
    // Scheduled backups: hourly tick, due-check against the settings.
    // The worker process runs the same module; a file lock is overkill
    // because createStored is idempotent per due window via the
    // last-backup timestamp check below.
    this.timer = setInterval(() => void this.runScheduledIfDue().catch((error) => {
      this.logger.error(`Scheduled backup failed: ${error instanceof Error ? error.message : error}`);
    }), 60 * 60 * 1000);
    this.timer.unref?.();
  }

  /** Tables that actually exist on this install, in backup order. */
  private async existingTables(): Promise<string[]> {
    const rows = await this.db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [[...BACKUP_TABLES]],
    );
    const present = new Set(rows.map((row) => row.table_name));
    return BACKUP_TABLES.filter((table) => present.has(table));
  }

  async exportDocument(): Promise<BackupDocument> {
    const tables: BackupDocument['tables'] = {};
    for (const table of await this.existingTables()) {
      tables[table] = await this.db.query(`SELECT * FROM "${table}"`);
    }
    const doc = buildBackup({ openpressVersion: OPENPRESS_VERSION, tables });
    // Counts only: the backup payload itself never reaches a hook.
    const summary = summarizeBackup(doc);
    await this.hooks.doAction('export.generated', {
      kind: 'backup',
      counts: sanitizeCounts({
        tables: summary.tables.length,
        rows: summary.totalRows,
        mediaFiles: summary.mediaFiles,
      }),
    });
    return doc;
  }

  /**
   * Zip download: backup.json plus the local media files the manifest
   * references (S3-backed media stays a manifest entry only). Paths are
   * confined to UPLOAD_DIR by basename.
   */
  async exportZip(): Promise<{ filename: string; buffer: Buffer }> {
    const doc = await this.exportDocument();
    const zip = new AdmZip();
    zip.addFile('backup.json', Buffer.from(JSON.stringify(doc, null, 2)));
    let total = 0;
    const included: string[] = [];
    for (const item of doc.mediaManifest) {
      const name = basename(item.filename);
      if (!name || name !== item.filename) continue;
      const path = join(UPLOAD_DIR, name);
      if (!existsSync(path)) continue;
      total += statSync(path).size;
      if (total > MAX_MEDIA_ZIP_BYTES) {
        throw new BadRequestException('Media library is too large for a zip download; use the JSON backup plus your uploads volume');
      }
      zip.addLocalFile(path, 'uploads');
      included.push(name);
    }
    zip.addFile(
      'MEDIA.txt',
      Buffer.from(
        `Media files included under uploads/: ${included.length}\n` +
          `Manifest entries without a local file (remote storage or missing): ${doc.mediaManifest.length - included.length}\n`,
      ),
    );
    return { filename: `openpress-backup-${doc.createdAt.slice(0, 10)}.zip`, buffer: zip.toBuffer() };
  }

  async createStored(kind: 'manual' | 'scheduled' | 'pre-restore', actorId?: string): Promise<StoredBackup> {
    const doc = await this.exportDocument();
    mkdirSync(BACKUP_DIR, { recursive: true });
    const id = randomUUID();
    const storagePath = join(BACKUP_DIR, `${id}.json`);
    const payload = JSON.stringify(doc);
    writeFileSync(storagePath, payload, { mode: 0o600 });
    const summary = summarizeBackup(doc);
    await this.db.query(
      `INSERT INTO backups (id, kind, "sizeBytes", checksum, "storagePath", "createdBy", summary)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [id, kind, Buffer.byteLength(payload), doc.checksum, storagePath, actorId ?? null, JSON.stringify(summary)],
    );
    await this.audit.record('backup.created', { id, kind, totalRows: summary.totalRows }, actorId ?? null);
    await this.pruneRetention();
    const row = await this.getStored(id);
    return row!;
  }

  async listStored(): Promise<StoredBackup[]> {
    const rows = await this.db.query<StoredBackup & { sizeBytes: string }>(
      `SELECT id, kind, "createdAt", "sizeBytes", checksum, summary
       FROM backups ORDER BY "createdAt" DESC LIMIT 100`,
    );
    return rows.map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes) }));
  }

  async getStored(id: string): Promise<StoredBackup | null> {
    const row = await this.db.one<StoredBackup & { sizeBytes: string }>(
      `SELECT id, kind, "createdAt", "sizeBytes", checksum, summary FROM backups WHERE id = $1`,
      [id],
    );
    return row ? { ...row, sizeBytes: Number(row.sizeBytes) } : null;
  }

  async readStored(id: string): Promise<BackupDocument> {
    const row = await this.db.one<{ storagePath: string }>(
      'SELECT "storagePath" FROM backups WHERE id = $1',
      [id],
    );
    if (!row || !existsSync(row.storagePath)) throw new NotFoundException('Backup not found');
    return parseBackup(JSON.parse(readFileSync(row.storagePath, 'utf8')));
  }

  async deleteStored(id: string, actorId?: string) {
    const row = await this.db.one<{ storagePath: string }>(
      'DELETE FROM backups WHERE id = $1 RETURNING "storagePath"',
      [id],
    );
    if (!row) throw new NotFoundException('Backup not found');
    rmSync(row.storagePath, { force: true });
    await this.audit.record('backup.deleted', { id }, actorId ?? null);
    return { id, deleted: true };
  }

  /** Keep the newest `backupRetention` stored backups (pre-restore included). */
  async pruneRetention() {
    const setting = await this.db.one<{ value: unknown }>(
      `SELECT value FROM settings WHERE key = 'backupRetention'`,
    );
    const retention = Math.min(100, Math.max(1, Number(setting?.value) || 5));
    const rows = await this.db.query<{ id: string; storagePath: string }>(
      `SELECT id, "storagePath" FROM backups ORDER BY "createdAt" DESC OFFSET $1`,
      [retention],
    );
    for (const row of rows) {
      await this.db.query('DELETE FROM backups WHERE id = $1', [row.id]);
      rmSync(row.storagePath, { force: true });
    }
    // Orphan payload files with no metadata row (crash between write and
    // insert) are swept once they are a day old.
    try {
      const known = new Set(
        (await this.db.query<{ storagePath: string }>('SELECT "storagePath" FROM backups')).map(
          (row) => row.storagePath,
        ),
      );
      for (const name of readdirSync(BACKUP_DIR)) {
        const path = join(BACKUP_DIR, name);
        if (!known.has(path) && Date.now() - statSync(path).mtimeMs > 24 * 60 * 60 * 1000) {
          rmSync(path, { force: true });
        }
      }
    } catch {
      // BACKUP_DIR may not exist yet; housekeeping only.
    }
  }

  async runScheduledIfDue(now = new Date()): Promise<boolean> {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM settings WHERE key IN ('backupSchedule')`,
    );
    const schedule = String(rows.find((row) => row.key === 'backupSchedule')?.value ?? 'off');
    if (schedule !== 'daily' && schedule !== 'weekly') return false;
    const intervalMs = schedule === 'daily' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
    const last = await this.db.one<{ createdAt: Date }>(
      `SELECT "createdAt" FROM backups WHERE kind = 'scheduled' ORDER BY "createdAt" DESC LIMIT 1`,
    );
    if (last && now.getTime() - new Date(last.createdAt).getTime() < intervalMs) return false;
    await this.createStored('scheduled');
    return true;
  }

  /**
   * Restore replaces every table present in the backup, in one
   * transaction, after taking a pre-restore snapshot of the current
   * state. Dry-run returns the summary without touching anything.
   */
  async restore(
    doc: BackupDocument,
    options: { dryRun: boolean; confirm?: string; actorId?: string },
  ) {
    const summary = summarizeBackup(doc);
    if (options.dryRun) return { dryRun: true, summary };
    if (options.confirm !== RESTORE_CONFIRMATION) {
      throw new BadRequestException(`Send { "confirm": "${RESTORE_CONFIRMATION}" } to replace the current site data`);
    }
    const snapshot = await this.createStored('pre-restore', options.actorId);
    const present = new Set(await this.existingTables());
    const tables = BACKUP_TABLES.filter((table) => present.has(table) && Array.isArray(doc.tables[table]));
    await this.db.tx(async (sql) => {
      for (const table of [...tables].reverse()) {
        await sql.query(`DELETE FROM "${table}"`);
      }
      for (const table of tables) {
        const rows = sortByParentDepth(doc.tables[table]);
        if (rows.length === 0) continue;
        // jsonb_populate_recordset maps JSON keys onto real columns and
        // casts types (enums, timestamps, jsonb) the way Postgres does.
        await sql.query(
          `INSERT INTO "${table}" SELECT * FROM jsonb_populate_recordset(NULL::"${table}", $1::jsonb)`,
          [JSON.stringify(rows)],
        );
      }
    });
    await this.audit.record(
      'backup.restored',
      { totalRows: summary.totalRows, preRestoreBackupId: snapshot.id, backupCreatedAt: doc.createdAt },
      options.actorId ?? null,
    );
    return { dryRun: false, summary, preRestoreBackupId: snapshot.id };
  }
}
