import { BadRequestException, Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { currentSiteId } from './site-context';
import { ObjectCacheService } from '../p10/object-cache.service';

const KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

@Injectable()
export class TransientsService {
  constructor(
    private db: DbService,
    private cache: ObjectCacheService,
  ) {}

  async get(key: string, scope: 'site' | 'network' = 'site') {
    const safe = cleanKey(key);
    const cached = await this.cache.get('transients', `${scopeId(scope)}:${safe}`);
    if (cached !== null) return cached;
    const row = await this.db.one<{ value: unknown; expiresAt: Date | null }>(
      `SELECT value, "expiresAt" FROM transients WHERE "siteId" = $1 AND key = $2`,
      [scopeId(scope), safe],
    );
    if (!row) return null;
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
      await this.delete(safe, scope);
      return null;
    }
    const ttl = row.expiresAt
      ? Math.max(1, Math.floor((row.expiresAt.getTime() - Date.now()) / 1000))
      : undefined;
    await this.cache.set('transients', `${scopeId(scope)}:${safe}`, row.value, ttl);
    return row.value;
  }

  async set(key: string, value: unknown, ttlSeconds?: number, scope: 'site' | 'network' = 'site') {
    const safe = cleanKey(key);
    const ttl = ttlSeconds === undefined ? null : Math.floor(ttlSeconds);
    if (ttl !== null && (!Number.isFinite(ttl) || ttl < 1 || ttl > 60 * 60 * 24 * 365)) {
      throw new BadRequestException('Transient TTL is out of range');
    }
    const expires = ttl === null ? null : new Date(Date.now() + ttl * 1000);
    await this.db.query(
      `INSERT INTO transients ("siteId", key, value, "expiresAt")
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT ("siteId", key) DO UPDATE SET value = EXCLUDED.value, "expiresAt" = EXCLUDED."expiresAt"`,
      [scopeId(scope), safe, JSON.stringify(value ?? null), expires],
    );
    await this.cache.set('transients', `${scopeId(scope)}:${safe}`, value ?? null, ttl ?? undefined);
    return true;
  }

  async delete(key: string, scope: 'site' | 'network' = 'site') {
    await this.db.query('DELETE FROM transients WHERE "siteId" = $1 AND key = $2', [scopeId(scope), cleanKey(key)]);
    await this.cache.delete('transients', `${scopeId(scope)}:${cleanKey(key)}`);
    return true;
  }
}

export function cleanTransientKey(key: string) {
  return cleanKey(key);
}

function cleanKey(key: string) {
  if (!KEY.test(key)) throw new BadRequestException('Invalid transient key');
  return key;
}

function scopeId(scope: 'site' | 'network') {
  return scope === 'network' ? 'network' : currentSiteId();
}
