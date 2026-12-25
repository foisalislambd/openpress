import { createHash, randomBytes } from 'crypto';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { AuditService } from '../platform/audit.service';
import { normalizeScopes } from '../cms/publishing';
import {
  MAX_API_KEYS_PER_USER,
  canCreateApiKeyScopes,
  credentialExpiry,
} from './auth-policy';
import { ensureAuthSchema } from './auth-schema';
import { CapabilitiesService } from './capabilities.service';

@Injectable()
export class ApiKeyService {
  constructor(
    private db: DbService,
    private caps: CapabilitiesService,
    private audit: AuditService,
  ) {}

  async list(userId: string) {
    await ensureAuthSchema(this.db);
    return this.db.query(
      `SELECT id, name, prefix, scopes, "lastUsedAt", "createdAt", "expiresAt"
       FROM api_keys WHERE "userId" = $1 ORDER BY "createdAt" DESC`,
      [userId],
    );
  }

  async create(userId: string, name: string, scopes: unknown, expiresInDays?: number) {
    await ensureAuthSchema(this.db);
    const saved = normalizeScopes(scopes);
    const effective = saved.length ? saved : ['content:read' as const];
    const decision = canCreateApiKeyScopes(await this.caps.list(userId), effective);
    if (!decision.allowed) throw new ForbiddenException(decision.reason);
    let expiresAt: Date | null;
    try {
      expiresAt = credentialExpiry(expiresInDays);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid expiry');
    }
    const counted = await this.db.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM api_keys WHERE "userId" = $1',
      [userId],
    );
    if ((counted?.count ?? 0) >= MAX_API_KEYS_PER_USER) {
      throw new BadRequestException(`You can have at most ${MAX_API_KEYS_PER_USER} API keys`);
    }
    const secret = randomBytes(24).toString('base64url');
    const token = `opk_${secret}`;
    const prefix = token.slice(0, 12);
    const keyHash = createHash('sha256').update(token).digest('hex');
    const row = await this.db.one(
      `INSERT INTO api_keys (id, "userId", name, prefix, "keyHash", scopes, "expiresAt")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       RETURNING id, name, prefix, scopes, "createdAt", "expiresAt"`,
      [newId(), userId, name.trim(), prefix, keyHash, JSON.stringify(effective), expiresAt],
    );
    await this.audit.record('api_key.created', { name: name.trim(), scopes: effective }, userId);
    return { ...row, token };
  }

  async remove(userId: string, id: string) {
    const row = await this.db.one(
      'DELETE FROM api_keys WHERE id = $1 AND "userId" = $2 RETURNING id',
      [id, userId],
    );
    if (!row) throw new NotFoundException('API key not found');
    await this.audit.record('api_key.deleted', { id }, userId);
    return row;
  }

  async authenticate(header: string) {
    const token = header.replace(/^Bearer\s+/i, '').trim();
    if (!token.startsWith('opk_')) return null;
    await ensureAuthSchema(this.db);
    const prefix = token.slice(0, 12);
    const keyHash = createHash('sha256').update(token).digest('hex');
    const row = await this.db.one<{
      id: string;
      userId: string;
      scopes: string[];
      email: string;
      role: string;
    }>(
      `SELECT k.id, k."userId", k.scopes, u.email, u.role
       FROM api_keys k
       JOIN users u ON u.id = k."userId"
       WHERE k.prefix = $1 AND k."keyHash" = $2
         AND (k."expiresAt" IS NULL OR k."expiresAt" > now())`,
      [prefix, keyHash],
    );
    if (!row) return null;
    // Throttle the bookkeeping write: at most once per five minutes.
    await this.db.query(
      `UPDATE api_keys SET "lastUsedAt" = now()
       WHERE id = $1 AND ("lastUsedAt" IS NULL OR "lastUsedAt" < now() - interval '5 minutes')`,
      [row.id],
    );
    return {
      sub: row.userId,
      email: row.email,
      role: row.role,
      scopes: Array.isArray(row.scopes) ? row.scopes : [],
    };
  }
}
