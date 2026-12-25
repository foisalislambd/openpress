-- Content/data hardening: site scoping for patterns and field groups,
-- duplicate recurring cron prevention, and indexes for public queries.

ALTER TABLE patterns ADD COLUMN IF NOT EXISTS "siteId" TEXT NOT NULL DEFAULT 'site_main';
ALTER TABLE field_groups ADD COLUMN IF NOT EXISTS "siteId" TEXT NOT NULL DEFAULT 'site_main';

CREATE INDEX IF NOT EXISTS patterns_site_idx ON patterns ("siteId", title);
CREATE INDEX IF NOT EXISTS field_groups_site_idx ON field_groups ("siteId", title);

CREATE INDEX IF NOT EXISTS contents_site_status_published_idx
  ON contents ("siteId", status, "publishedAt" DESC);
CREATE INDEX IF NOT EXISTS contents_site_author_status_idx
  ON contents ("siteId", "authorId", status);
CREATE INDEX IF NOT EXISTS content_meta_key_content_idx
  ON content_meta ("metaKey", "contentId");
CREATE INDEX IF NOT EXISTS comments_content_status_idx
  ON comments ("contentId", status, "createdAt");
CREATE INDEX IF NOT EXISTS media_site_created_idx
  ON media ("siteId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS categories_site_parent_idx
  ON categories ("siteId", "parentId");
CREATE INDEX IF NOT EXISTS terms_site_taxonomy_parent_idx
  ON terms ("siteId", taxonomy, "parentId");

-- One recurring event per hook+interval+args, even when replicas race.
DELETE FROM cron_events a USING cron_events b
WHERE a.hook = b.hook
  AND a."intervalSeconds" IS NOT NULL
  AND a."intervalSeconds" = b."intervalSeconds"
  AND a.args::text = b.args::text
  AND a.id > b.id;

CREATE UNIQUE INDEX IF NOT EXISTS cron_events_recurring_unique
  ON cron_events (hook, "intervalSeconds", (args::text))
  WHERE "intervalSeconds" IS NOT NULL;
