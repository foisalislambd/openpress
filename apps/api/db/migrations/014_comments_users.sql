-- WP-parity wave 1 (P2): comment discussion depth + user profile depth.
-- Every statement is idempotent so a partially migrated install converges.

-- Profile fields (display name / nickname / names / website / avatar rating)
-- and the public author slug. Own avatars only: avatarUrl is an uploaded
-- media URL or an explicit external URL, never a Gravatar lookup.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "displayName" TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "firstName" TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "lastName" TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS website TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "avatarRating" TEXT NOT NULL DEFAULT 'g';
ALTER TABLE users ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "pendingEmail" TEXT;

-- Existing accounts predate verification: they are grandfathered so turning
-- the setting on never locks out the current user base.
UPDATE users SET "emailVerifiedAt" = "createdAt" WHERE "emailVerifiedAt" IS NULL;

-- Backfill author slugs from the email local part; the id fragment keeps
-- them unique without a data-dependent loop.
UPDATE users
SET slug = trim(both '-' from regexp_replace(lower(split_part(email, '@', 1)), '[^a-z0-9]+', '-', 'g'))
           || '-' || substr(md5(id), 1, 6)
WHERE slug IS NULL OR slug = '';
UPDATE users SET slug = 'author-' || substr(md5(id), 1, 6)
WHERE slug IS NULL OR slug = '' OR slug LIKE '-%';
CREATE UNIQUE INDEX IF NOT EXISTS users_slug_key ON users (slug);

-- Single-use hashed tokens for registration verification and email change.
CREATE TABLE IF NOT EXISTS user_email_tokens (
  id TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "newEmail" TEXT,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT user_email_tokens_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS user_email_tokens_user_idx
  ON user_email_tokens ("userId", kind);

-- Reply-notification opt-in per comment, and when the notification was
-- sent (so approving a held reply notifies exactly once).
ALTER TABLE comments ADD COLUMN IF NOT EXISTS "notifyReply" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS "replyNotifiedAt" TIMESTAMPTZ;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now();
