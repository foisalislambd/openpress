-- Ops parity wave 1: stored full-site backups (metadata here, payload
-- files under BACKUP_DIR). Idempotent like the other migrations.
CREATE TABLE IF NOT EXISTS backups (
  id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'manual',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "sizeBytes" BIGINT NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL DEFAULT '',
  "storagePath" TEXT NOT NULL DEFAULT '',
  "createdBy" TEXT,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT backups_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS backups_created_idx ON backups ("createdAt" DESC);
