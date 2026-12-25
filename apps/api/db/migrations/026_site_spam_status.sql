-- Hooks H4 slice C: site.spam_flagged needs a real spam status.
-- Sites could only be 'public' or 'archived'; WP's make_spam_blog
-- equivalent adds 'spam' (non-public, like archived: resolve/listForUser
-- already only serve 'public' sites).
ALTER TABLE sites DROP CONSTRAINT IF EXISTS sites_status_check;
ALTER TABLE sites
  ADD CONSTRAINT sites_status_check CHECK (status IN ('public', 'archived', 'spam'));
