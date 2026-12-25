import type { DbService } from '../db/db.service';

/**
 * Auth tables and columns added after the shipped migrations.
 *
 * Each statement is idempotent, so this is a no-op once the equivalent
 * migration has run; it exists so the password-reset, lockout, MFA
 * ticket, pending-TOTP, and credential-expiry features work on an
 * install that has not picked up migration 012 yet (which now contains
 * these statements verbatim). It stays as a harmless no-op safety net
 * for unmigrated installs; migrated installs pay one cached promise.
 */
const STATEMENTS = [
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS "networkAdmin" BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS "prevRefreshHash" TEXT`,
  `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS "rotatedAt" TIMESTAMPTZ`,
  `ALTER TABLE user_totp ADD COLUMN IF NOT EXISTS "pendingSecret" TEXT`,
  `ALTER TABLE user_totp ADD COLUMN IF NOT EXISTS "lastCounter" BIGINT`,
  `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMPTZ`,
  `ALTER TABLE application_passwords ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS password_reset_tokens (
     id TEXT NOT NULL,
     "userId" TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
     "tokenHash" TEXT NOT NULL UNIQUE,
     "expiresAt" TIMESTAMPTZ NOT NULL,
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
     CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id)
   )`,
  `CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens ("userId")`,
  `CREATE TABLE IF NOT EXISTS auth_login_attempts (
     key TEXT NOT NULL,
     failures INTEGER NOT NULL DEFAULT 0,
     "lockedUntil" TIMESTAMPTZ,
     "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
     CONSTRAINT auth_login_attempts_pkey PRIMARY KEY (key)
   )`,
  `CREATE TABLE IF NOT EXISTS auth_mfa_tickets (
     jti TEXT NOT NULL,
     "userId" TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
     attempts INTEGER NOT NULL DEFAULT 0,
     "expiresAt" TIMESTAMPTZ NOT NULL,
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
     CONSTRAINT auth_mfa_tickets_pkey PRIMARY KEY (jti)
   )`,
];

const ensured = new WeakMap<object, Promise<void>>();

export function ensureAuthSchema(db: Pick<DbService, 'query'>): Promise<void> {
  let pending = ensured.get(db);
  if (!pending) {
    pending = (async () => {
      for (const statement of STATEMENTS) {
        try {
          await db.query(statement);
        } catch {
          // Best effort: on a migrated install these are no-ops, and
          // a database user without DDL rights must not break auth.
          // If a table or column is genuinely missing, the feature
          // query that needs it fails visibly instead.
        }
      }
    })();
    ensured.set(db, pending);
  }
  return pending;
}
