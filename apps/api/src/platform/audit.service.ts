import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DbService } from '../db/db.service';

@Injectable()
export class AuditService {
  constructor(private db: DbService) {}

  async record(action: string, detail: Record<string, unknown>, actorId?: string | null) {
    await this.db.query(
      `INSERT INTO audit_log (id, "actorId", action, detail) VALUES ($1, $2, $3, $4::jsonb)`,
      [randomUUID(), actorId ?? null, action.slice(0, 80), JSON.stringify(detail)],
    );
  }

  async list(options: { page?: number; perPage?: number; action?: string; actorId?: string } = {}) {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.action?.trim()) {
      params.push(options.action.trim().slice(0, 80));
      clauses.push(`action = $${params.length}`);
    }
    if (options.actorId?.trim()) {
      params.push(options.actorId.trim().slice(0, 100));
      clauses.push(`"actorId" = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const paginated = options.page !== undefined || options.perPage !== undefined;
    const perPage = Math.min(200, Math.max(1, Math.floor(options.perPage ?? 100) || 100));
    const page = Math.min(1000, Math.max(1, Math.floor(options.page ?? 1) || 1));
    const items = await this.db.query(
      `SELECT id, "actorId", action, detail, "createdAt" FROM audit_log ${where}
       ORDER BY "createdAt" DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    if (!paginated) return items;
    const row = await this.db.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log ${where}`,
      params,
    );
    const total = row?.count ?? 0;
    return { items, total, page, perPage, totalPages: Math.max(1, Math.ceil(total / perPage)) };
  }
}
