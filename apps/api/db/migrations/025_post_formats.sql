-- R3 residuals: post formats, customizer changesets, capability catalog.
-- Idempotent: safe to re-run. Custom roles are never rewritten; builtin
-- roles only gain capabilities (union), so nobody loses access.

-- 1. Post formats (aside/gallery/link/image/quote/status/video/audio/chat).
ALTER TABLE contents ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE contents DROP CONSTRAINT IF EXISTS contents_format_check;
ALTER TABLE contents ADD CONSTRAINT contents_format_check CHECK (
  format IN ('standard','aside','gallery','link','image','quote','status','video','audio','chat')
);
CREATE INDEX IF NOT EXISTS contents_site_format_idx ON contents ("siteId", format);

-- 2. Customizer changesets (saved/scheduled customizer publishes).
CREATE TABLE IF NOT EXISTS customizer_changesets (
  id TEXT NOT NULL,
  "siteId" TEXT NOT NULL DEFAULT 'site_main',
  "authorId" TEXT,
  title TEXT NOT NULL DEFAULT '',
  changes JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','scheduled','applied','cancelled')),
  "scheduledAt" TIMESTAMPTZ,
  "appliedAt" TIMESTAMPTZ,
  "cronEventId" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT customizer_changesets_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS customizer_changesets_due_idx
  ON customizer_changesets (status, "scheduledAt");

-- 3. Capability catalog expansion toward WordPress (~60 caps; mapping is
--    documented in apps/api/src/auth/capabilities.ts). Seed builtin roles
--    if missing, then UNION the new grants into builtin rows only.
INSERT INTO roles (slug, label, capabilities, builtin) VALUES
  ('ADMIN', 'Administrator', ARRAY[
    'read', 'edit_posts', 'edit_others_posts', 'edit_published_posts', 'edit_private_posts', 'publish_posts',
    'read_private_posts', 'delete_posts', 'delete_others_posts', 'delete_published_posts',
    'delete_private_posts', 'edit_pages', 'edit_others_pages', 'edit_published_pages', 'edit_private_pages',
    'publish_pages', 'read_private_pages', 'delete_pages', 'delete_others_pages', 'delete_published_pages',
    'delete_private_pages', 'moderate_comments', 'edit_comments', 'delete_comments', 'manage_categories',
    'manage_terms', 'edit_terms', 'delete_terms', 'assign_terms', 'upload_files', 'unfiltered_upload',
    'unfiltered_html', 'edit_theme_options', 'customize', 'edit_css', 'switch_themes', 'edit_themes',
    'install_themes', 'update_themes', 'delete_themes', 'activate_plugins', 'install_plugins',
    'update_plugins', 'delete_plugins', 'edit_plugins', 'update_core', 'edit_files', 'edit_dashboard',
    'import', 'view_site_health_checks', 'install_languages', 'update_languages', 'delete_site',
    'manage_options', 'list_users', 'create_users', 'edit_users', 'delete_users', 'promote_users',
    'remove_users'
  ], true),
  ('EDITOR', 'Editor', ARRAY[
    'read', 'edit_posts', 'edit_others_posts', 'publish_posts', 'delete_posts', 'delete_others_posts',
    'edit_pages', 'publish_pages', 'delete_pages', 'moderate_comments', 'upload_files', 'manage_categories',
    'edit_theme_options', 'edit_published_posts', 'edit_private_posts', 'read_private_posts',
    'delete_published_posts', 'delete_private_posts', 'edit_others_pages', 'edit_published_pages',
    'edit_private_pages', 'read_private_pages', 'delete_others_pages', 'delete_published_pages',
    'delete_private_pages', 'edit_comments', 'delete_comments', 'manage_terms', 'edit_terms', 'delete_terms',
    'assign_terms', 'customize', 'unfiltered_html'
  ], true),
  ('AUTHOR', 'Author', ARRAY[
    'read', 'edit_posts', 'publish_posts', 'delete_posts', 'upload_files', 'manage_categories',
    'edit_published_posts', 'delete_published_posts', 'assign_terms'
  ], true),
  ('CONTRIBUTOR', 'Contributor', ARRAY['read','edit_posts','delete_posts'], true),
  ('SUBSCRIBER', 'Subscriber', ARRAY['read'], true)
ON CONFLICT (slug) DO NOTHING;

UPDATE roles SET capabilities = ARRAY(
  SELECT DISTINCT unnest(capabilities || ARRAY[
    'read', 'edit_posts', 'edit_others_posts', 'edit_published_posts', 'edit_private_posts', 'publish_posts',
    'read_private_posts', 'delete_posts', 'delete_others_posts', 'delete_published_posts',
    'delete_private_posts', 'edit_pages', 'edit_others_pages', 'edit_published_pages', 'edit_private_pages',
    'publish_pages', 'read_private_pages', 'delete_pages', 'delete_others_pages', 'delete_published_pages',
    'delete_private_pages', 'moderate_comments', 'edit_comments', 'delete_comments', 'manage_categories',
    'manage_terms', 'edit_terms', 'delete_terms', 'assign_terms', 'upload_files', 'unfiltered_upload',
    'unfiltered_html', 'edit_theme_options', 'customize', 'edit_css', 'switch_themes', 'edit_themes',
    'install_themes', 'update_themes', 'delete_themes', 'activate_plugins', 'install_plugins',
    'update_plugins', 'delete_plugins', 'edit_plugins', 'update_core', 'edit_files', 'edit_dashboard',
    'import', 'view_site_health_checks', 'install_languages', 'update_languages', 'delete_site',
    'manage_options', 'list_users', 'create_users', 'edit_users', 'delete_users', 'promote_users',
    'remove_users'
  ])
), "updatedAt" = now()
WHERE slug = 'ADMIN' AND builtin = true;

UPDATE roles SET capabilities = ARRAY(
  SELECT DISTINCT unnest(capabilities || ARRAY[
    'read', 'edit_posts', 'edit_others_posts', 'publish_posts', 'delete_posts', 'delete_others_posts',
    'edit_pages', 'publish_pages', 'delete_pages', 'moderate_comments', 'upload_files', 'manage_categories',
    'edit_theme_options', 'edit_published_posts', 'edit_private_posts', 'read_private_posts',
    'delete_published_posts', 'delete_private_posts', 'edit_others_pages', 'edit_published_pages',
    'edit_private_pages', 'read_private_pages', 'delete_others_pages', 'delete_published_pages',
    'delete_private_pages', 'edit_comments', 'delete_comments', 'manage_terms', 'edit_terms', 'delete_terms',
    'assign_terms', 'customize', 'unfiltered_html'
  ])
), "updatedAt" = now()
WHERE slug = 'EDITOR' AND builtin = true;

UPDATE roles SET capabilities = ARRAY(
  SELECT DISTINCT unnest(capabilities || ARRAY[
    'read', 'edit_posts', 'publish_posts', 'delete_posts', 'upload_files', 'manage_categories',
    'edit_published_posts', 'delete_published_posts', 'assign_terms'
  ])
), "updatedAt" = now()
WHERE slug = 'AUTHOR' AND builtin = true;
