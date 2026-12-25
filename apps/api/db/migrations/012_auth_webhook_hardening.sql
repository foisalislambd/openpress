-- Auth hardening (folded from the runtime bootstrap in
-- src/auth/auth-schema.ts) plus the durable webhook retry queue.
-- Every statement is idempotent so installs that already applied the
-- runtime bootstrap converge to the same schema.

ALTER TABLE users ADD COLUMN IF NOT EXISTS "networkAdmin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS "prevRefreshHash" TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS "rotatedAt" TIMESTAMPTZ;
ALTER TABLE user_totp ADD COLUMN IF NOT EXISTS "pendingSecret" TEXT;
ALTER TABLE user_totp ADD COLUMN IF NOT EXISTS "lastCounter" BIGINT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMPTZ;
ALTER TABLE application_passwords ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens ("userId");

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  key TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMPTZ,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT auth_login_attempts_pkey PRIMARY KEY (key)
);

CREATE TABLE IF NOT EXISTS auth_mfa_tickets (
  jti TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT auth_mfa_tickets_pkey PRIMARY KEY (jti)
);

-- Existing installs (including demo seeds) may have no network admin:
-- promote the earliest ADMIN, once, only when none exists yet.
UPDATE users SET "networkAdmin" = true
WHERE id = (
  SELECT id FROM users WHERE role = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1
)
AND NOT EXISTS (SELECT 1 FROM users WHERE "networkAdmin" = true);

-- Case-insensitive e-mail uniqueness, created only when the existing data
-- has no case-variant duplicates (otherwise login already resolves via
-- lower(email) and an operator must dedupe before this can be enforced).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM users GROUP BY lower(email) HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key ON users (lower(email));
  END IF;
END $$;

-- Durable webhook retry queue: a pending delivery keeps its (PII-stripped)
-- body, attempt count and next-run time on the delivery row itself, so a
-- restart mid-backoff resumes instead of losing the delivery. Completed
-- rows clear body/nextAttemptAt and remain as the delivery history.
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS body TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMPTZ;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMPTZ;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS "lastAttemptAt" TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
  ON webhook_deliveries ("nextAttemptAt")
  WHERE "nextAttemptAt" IS NOT NULL;
