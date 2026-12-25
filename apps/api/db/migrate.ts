import { readdirSync, readFileSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';
import { Pool } from 'pg';
import { loadEnv } from './env';
import '../src/db/pg-types';

loadEnv();

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set. Copy apps/api/.env.example to apps/api/.env');
  process.exit(1);
}

const pool = new Pool({ connectionString, options: '-c timezone=UTC' });
const dir = join(__dirname, 'migrations');

async function main() {
  // Serialize concurrent deploy replicas; only one migrates at a time.
  const lockClient = await pool.connect();
  await lockClient.query('SELECT pg_advisory_lock(727272)');
  try {
    await runMigrations();
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(727272)').catch(() => undefined);
    lockClient.release();
  }
}

async function runMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');

  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const sqlText = readFileSync(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sqlText).digest('hex');
    const applied = await pool.query<{ checksum: string | null }>(
      'SELECT checksum FROM schema_migrations WHERE id = $1',
      [file],
    );
    if (applied.rowCount) {
      const stored = applied.rows[0]?.checksum;
      if (stored && stored !== checksum) {
        throw new Error(
          `Migration ${file} was edited after being applied (checksum mismatch). Add a new migration instead.`,
        );
      }
      if (!stored) {
        await pool.query('UPDATE schema_migrations SET checksum = $2 WHERE id = $1', [file, checksum]);
      }
      console.log(`skip ${file}`);
      continue;
    }

    if (file === '001_init.sql') {
      const existing = await pool.query(
        `SELECT to_regclass('public.users') AS name`,
      );
      if (existing.rows[0]?.name) {
        await pool.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [file, checksum]);
        console.log(`skip ${file} (tables already exist)`);
        continue;
      }
    }

    const sql = sqlText;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [file, checksum]);
      await client.query('COMMIT');
      console.log(`applied ${file}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => pool.end());
