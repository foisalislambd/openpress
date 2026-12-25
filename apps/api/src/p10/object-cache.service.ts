import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import IORedis from 'ioredis';

/**
 * Object cache (WP Object Cache equivalent, own design): in-memory LRU-ish
 * map always, plus Redis when REDIS_URL is configured. Groups namespace
 * keys; flush(group) drops one group, flush() drops everything. Redis
 * failures degrade to memory-only and never throw into callers — cache is
 * an optimization, not a dependency.
 */
@Injectable()
export class ObjectCacheService implements OnModuleDestroy {
  private readonly logger = new Logger('ObjectCache');
  private memory = new Map<string, { value: unknown; expiresAt: number | null }>();
  private redis: IORedis | null = null;
  private redisBroken = false;
  private readonly maxEntries = 5000;

  constructor() {
    const url = process.env.REDIS_URL;
    if (url) {
      try {
        this.redis = new IORedis(url, {
          maxRetriesPerRequest: 1,
          connectTimeout: 2000,
          lazyConnect: true,
          enableOfflineQueue: false,
        });
        this.redis.on('error', () => {
          this.redisBroken = true;
        });
      } catch {
        this.redis = null;
      }
    }
  }

  get backend(): 'redis+memory' | 'memory' {
    return this.redis && !this.redisBroken ? 'redis+memory' : 'memory';
  }

  private fullKey(group: string, key: string) {
    return `op:${group}:${key}`;
  }

  async get<T = unknown>(group: string, key: string): Promise<T | null> {
    const full = this.fullKey(group, key);
    const hit = this.memory.get(full);
    if (hit) {
      if (hit.expiresAt === null || hit.expiresAt > Date.now()) return hit.value as T;
      this.memory.delete(full);
    }
    if (this.redis && !this.redisBroken) {
      try {
        const raw = await this.redis.get(full);
        if (raw !== null) {
          const value = JSON.parse(raw) as T;
          this.setMemory(full, value, null);
          return value;
        }
      } catch {
        this.redisBroken = true;
      }
    }
    return null;
  }

  async set(group: string, key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const full = this.fullKey(group, key);
    const ttl = ttlSeconds && ttlSeconds > 0 ? Math.floor(ttlSeconds) : null;
    this.setMemory(full, value, ttl);
    if (this.redis && !this.redisBroken) {
      try {
        if (ttl) await this.redis.set(full, JSON.stringify(value ?? null), 'EX', ttl);
        else await this.redis.set(full, JSON.stringify(value ?? null));
      } catch {
        this.redisBroken = true;
      }
    }
    return true;
  }

  async delete(group: string, key: string): Promise<boolean> {
    const full = this.fullKey(group, key);
    this.memory.delete(full);
    if (this.redis && !this.redisBroken) {
      try {
        await this.redis.del(full);
      } catch {
        this.redisBroken = true;
      }
    }
    return true;
  }

  /** Flush one group, or everything when no group is given. */
  async flush(group?: string): Promise<{ flushed: string }> {
    const prefix = group ? `op:${group}:` : 'op:';
    for (const key of [...this.memory.keys()]) {
      if (key.startsWith(prefix)) this.memory.delete(key);
    }
    if (this.redis && !this.redisBroken) {
      try {
        const keys = await this.redis.keys(`${prefix}*`);
        if (keys.length) await this.redis.del(...keys.slice(0, 1000));
      } catch {
        this.redisBroken = true;
        this.logger.warn('Redis cache flush failed; memory cache flushed only');
      }
    }
    return { flushed: group ?? 'all' };
  }

  stats() {
    return { backend: this.backend, memoryEntries: this.memory.size };
  }

  private setMemory(full: string, value: unknown, ttlSeconds: number | null) {
    if (this.memory.size >= this.maxEntries && !this.memory.has(full)) {
      const oldest = this.memory.keys().next().value;
      if (oldest) this.memory.delete(oldest);
    }
    this.memory.set(full, {
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
    });
  }

  onModuleDestroy() {
    this.redis?.disconnect();
  }
}
