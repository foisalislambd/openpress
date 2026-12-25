-- Pattern categories + keywords for the pattern inserter.
-- Idempotent like the other migrations.
ALTER TABLE patterns ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT '';
ALTER TABLE patterns ADD COLUMN IF NOT EXISTS keywords JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS patterns_site_category_idx ON patterns ("siteId", category);
