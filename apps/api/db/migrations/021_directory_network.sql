-- Directory/registry + multisite depth (WP-parity wave 3, P9).
-- Per-site plugin/theme enable matrix. A row with siteId='*' is the
-- network-wide switch (network-activate); a site row overrides nothing
-- when the network switch is on -- network-on means on everywhere and
-- subsite admins cannot turn it off. No row = not enabled for that site
-- (legacy enabledPlugins are migrated to the primary site below).
CREATE TABLE IF NOT EXISTS site_plugins (
  "siteId" TEXT NOT NULL,
  "pluginId" TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT site_plugins_pkey PRIMARY KEY ("siteId", "pluginId")
);
CREATE INDEX IF NOT EXISTS site_plugins_plugin_idx ON site_plugins ("pluginId");

CREATE TABLE IF NOT EXISTS site_themes (
  "siteId" TEXT NOT NULL,
  "themeId" TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT site_themes_pkey PRIMARY KEY ("siteId", "themeId")
);
CREATE INDEX IF NOT EXISTS site_themes_theme_idx ON site_themes ("themeId");

-- Public site signup: email-verification tokens, hashed, single-use.
CREATE TABLE IF NOT EXISTS site_signups (
  id TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  "siteName" TEXT NOT NULL,
  "siteSlug" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "completedAt" TIMESTAMPTZ,
  "siteId" TEXT,
  CONSTRAINT site_signups_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS site_signups_token_idx ON site_signups ("tokenHash");
CREATE INDEX IF NOT EXISTS site_signups_email_idx ON site_signups (lower(email), "createdAt");

-- Migrate the legacy global enabledPlugins list onto the primary site so
-- existing installs keep exactly the plugins they had, where they had them.
INSERT INTO site_plugins ("siteId", "pluginId", enabled)
SELECT 'site_main', plugin_id, true
FROM settings,
     LATERAL jsonb_array_elements_text(
       CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END
     ) AS plugin_id
WHERE key = 'enabledPlugins'
ON CONFLICT ("siteId", "pluginId") DO NOTHING;
