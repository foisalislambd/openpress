import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { AuditService } from '../platform/audit.service';
import { MAX_APP_PASSWORDS_PER_USER, credentialExpiry, normalizeEmail } from './auth-policy';
import { ensureAuthSchema } from './auth-schema';
import { JwtPayload } from './jwt.strategy';

const PREFIX_LEN = 8;

@Injectable()
export class AppPasswordService {
  constructor(
    private db: DbService,
    private audit: AuditService,
  ) {}

  async list(userId: string) {
    await ensureAuthSchema(this.db);
    return this.db.query(
      `SELECT id, name, "lastUsedAt", "createdAt", "expiresAt"
       FROM application_passwords
       WHERE "userId" = $1
       ORDER BY "createdAt" DESC`,
      [userId],
    );
  }

  async create(userId: string, name: string, expiresInDays?: number) {
    await ensureAuthSchema(this.db);
    let expiresAt: Date | null;
    try {
      expiresAt = credentialExpiry(expiresInDays);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid expiry');
    }
    const counted = await this.db.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM application_passwords WHERE "userId" = $1',
      [userId],
    );
    if ((counted?.count ?? 0) >= MAX_APP_PASSWORDS_PER_USER) {
      throw new BadRequestException(
        `You can have at most ${MAX_APP_PASSWORDS_PER_USER} application passwords`,
      );
    }
    const password = randomBytes(18).toString('base64url');
    const prefix = password.slice(0, PREFIX_LEN);
    const row = await this.db.one<{ id: string; name: string; createdAt: Date; expiresAt: Date | null }>(
      `INSERT INTO application_passwords (id, "userId", name, prefix, "passwordHash", "expiresAt")
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, "createdAt", "expiresAt"`,
      [newId(), userId, name.trim(), prefix, await bcrypt.hash(password, 10), expiresAt],
    );
    await this.audit.record('app_password.created', { name: name.trim() }, userId);
    return { ...row, password };
  }

  async remove(userId: string, id: string) {
    const row = await this.db.one<{ id: string }>(
      'DELETE FROM application_passwords WHERE id = $1 AND "userId" = $2 RETURNING id',
      [id, userId],
    );
    if (!row) throw new NotFoundException('Application password not found');
    await this.audit.record('app_password.deleted', { id }, userId);
    return row;
  }

  async authenticate(header: string): Promise<JwtPayload | null> {
    const encoded = header.slice('Basic '.length).trim();
    let decoded: string;
    try {
      decoded = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
      return null;
    }
    const split = decoded.indexOf(':');
    if (split <= 0) return null;
    const email = normalizeEmail(decoded.slice(0, split));
    const password = decoded.slice(split + 1);
    if (!email || password.length < PREFIX_LEN) return null;
    await ensureAuthSchema(this.db);
    const user = await this.db.one<{ id: string; email: string; role: string }>(
      'SELECT id, email, role FROM users WHERE lower(email) = $1',
      [email],
    );
    if (!user) return null;
    const rows = await this.db.query<{ id: string; passwordHash: string }>(
      `SELECT id, "passwordHash" FROM application_passwords
       WHERE "userId" = $1 AND prefix = $2
         AND ("expiresAt" IS NULL OR "expiresAt" > now())`,
      [user.id, password.slice(0, PREFIX_LEN)],
    );
    for (const row of rows) {
      if (await bcrypt.compare(password, row.passwordHash)) {
        await this.db.query(
          `UPDATE application_passwords SET "lastUsedAt" = now()
           WHERE id = $1 AND ("lastUsedAt" IS NULL OR "lastUsedAt" < now() - interval '5 minutes')`,
          [row.id],
        );
        return { sub: user.id, email: user.email, role: user.role };
      }
    }
    return null;
  }
}
