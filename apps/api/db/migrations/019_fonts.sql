-- Font library (global styles): owner-uploaded font files, served by the
-- API with immutable cache headers and referenced from @font-face rules
-- generated with the design stylesheet. Idempotent like the others.
CREATE TABLE IF NOT EXISTS fonts (
  id TEXT PRIMARY KEY,
  "siteId" TEXT NOT NULL DEFAULT 'primary',
  family TEXT NOT NULL,
  slug TEXT NOT NULL,
  filename TEXT NOT NULL,
  format TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 400,
  style TEXT NOT NULL DEFAULT 'normal',
  size INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fonts_site_family_idx ON fonts ("siteId", family);
