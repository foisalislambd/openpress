-- Media residuals (R2): trash (soft delete), restore-original backup key,
-- public attachment slug, admin-only EXIF metadata, optional parent post.
ALTER TABLE media ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMPTZ;
ALTER TABLE media ADD COLUMN IF NOT EXISTS "originalKey" TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE media ADD COLUMN IF NOT EXISTS "parentId" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'media_parent_fkey'
  ) THEN
    ALTER TABLE media
      ADD CONSTRAINT media_parent_fkey
      FOREIGN KEY ("parentId") REFERENCES contents (id) ON DELETE SET NULL;
  END IF;
END $$;

-- Backfill attachment slugs from the stored filename stem (random hex names
-- are unique); new uploads slugify the original filename instead.
UPDATE media
SET slug = lower(regexp_replace(filename, '\.[^.]*$', ''))
WHERE slug IS NULL OR slug = '';

CREATE UNIQUE INDEX IF NOT EXISTS media_site_slug_key
  ON media ("siteId", slug) WHERE slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_site_deleted_idx
  ON media ("siteId", "deletedAt");
