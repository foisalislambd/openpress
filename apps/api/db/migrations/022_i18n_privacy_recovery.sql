-- i18n / install / recovery / privacy / email (WP-parity wave 4, P10).

-- Personal-data requests: request -> email confirm -> admin queue ->
-- export/erase -> completed. Only the token hash is stored.
CREATE TABLE IF NOT EXISTS privacy_requests (
  id TEXT NOT NULL,
  email TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_CONFIRM',
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "confirmedAt" TIMESTAMPTZ,
  "completedAt" TIMESTAMPTZ,
  "resultSummary" JSONB,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT privacy_requests_pkey PRIMARY KEY (id),
  CONSTRAINT privacy_requests_kind_check CHECK (kind IN ('EXPORT', 'ERASE')),
  CONSTRAINT privacy_requests_status_check
    CHECK (status IN ('PENDING_CONFIRM', 'CONFIRMED', 'COMPLETED', 'REJECTED', 'EXPIRED'))
);
CREATE INDEX IF NOT EXISTS privacy_requests_token_idx ON privacy_requests ("tokenHash");
CREATE INDEX IF NOT EXISTS privacy_requests_status_idx ON privacy_requests (status, "createdAt");

-- Extension fatal/error tracking for recovery mode. A plugin with an
-- unresolved error can be paused (not loaded on next boot) from admin or
-- via a signed recovery link emailed to the admin.
CREATE TABLE IF NOT EXISTS extension_errors (
  id TEXT NOT NULL,
  "pluginId" TEXT NOT NULL,
  message TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT 'load',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "resolvedAt" TIMESTAMPTZ,
  CONSTRAINT extension_errors_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS extension_errors_plugin_idx
  ON extension_errors ("pluginId", "resolvedAt", "createdAt");

CREATE TABLE IF NOT EXISTS paused_plugins (
  "pluginId" TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  "pausedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT paused_plugins_pkey PRIMARY KEY ("pluginId")
);

-- Recovery link tokens: hashed, single-use, short-lived.
CREATE TABLE IF NOT EXISTS recovery_tokens (
  id TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "usedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recovery_tokens_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS recovery_tokens_hash_idx ON recovery_tokens ("tokenHash");

-- Mail log depth: HTML alternative + last error, on the existing queue.
ALTER TABLE mail_queue ADD COLUMN IF NOT EXISTS html TEXT;
ALTER TABLE mail_queue ADD COLUMN IF NOT EXISTS error TEXT;
ALTER TABLE mail_queue ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMPTZ;
