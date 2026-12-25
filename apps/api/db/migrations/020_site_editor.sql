-- Site editor (WP-parity P8): template/part DB overrides layered over the
-- active theme, page hierarchy attributes, and per-post-type capability /
-- rewrite-base configuration. Idempotent like the other migrations.

-- Page hierarchy + per-page template selection (WP Page Attributes).
ALTER TABLE contents ADD COLUMN IF NOT EXISTS "parentId" TEXT;
ALTER TABLE contents ADD COLUMN IF NOT EXISTS "menuOrder" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contents ADD COLUMN IF NOT EXISTS "pageTemplate" TEXT;
CREATE INDEX IF NOT EXISTS contents_site_parent_idx
  ON contents ("siteId", "parentId", "menuOrder");

-- Per-post-type capabilities + rewrite base; taxonomy rewrite base.
-- capabilities is a map like {"edit":"edit_books","publish":"publish_books",
-- "delete":"delete_books","editOthers":"edit_others_books"}; empty = the
-- built-in post/page capability set.
ALTER TABLE post_types ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE post_types ADD COLUMN IF NOT EXISTS "rewriteBase" TEXT;
ALTER TABLE taxonomies ADD COLUMN IF NOT EXISTS "rewriteBase" TEXT;
ALTER TABLE taxonomies ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Template overrides: one row per (site, theme, kind, name). format 'html'
-- is template-v1 markup (allowlist-sanitized on save and on serve);
-- format 'blocks' is a block document rendered in the layout/view slot for
-- runtime/default/react themes. Deleting the row reverts to the theme.
CREATE TABLE IF NOT EXISTS template_overrides (
  id TEXT NOT NULL,
  "siteId" TEXT NOT NULL DEFAULT 'site_main',
  "themeId" TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('template', 'part')),
  name TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('html', 'blocks')),
  html TEXT,
  blocks JSONB,
  "updatedBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT template_overrides_pkey PRIMARY KEY (id),
  CONSTRAINT template_overrides_unique UNIQUE ("siteId", "themeId", kind, name)
);
CREATE INDEX IF NOT EXISTS template_overrides_site_theme_idx
  ON template_overrides ("siteId", "themeId");

CREATE TABLE IF NOT EXISTS template_override_revisions (
  id TEXT NOT NULL,
  "overrideId" TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('html', 'blocks')),
  html TEXT,
  blocks JSONB,
  "authorId" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT template_override_revisions_pkey PRIMARY KEY (id),
  CONSTRAINT template_override_revisions_override_fkey
    FOREIGN KEY ("overrideId") REFERENCES template_overrides (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS template_override_revisions_override_idx
  ON template_override_revisions ("overrideId", "createdAt" DESC);
