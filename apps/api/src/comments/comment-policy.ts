const LINK = /https?:\/\//gi;

export function linkCount(body: string) {
  return body.match(LINK)?.length ?? 0;
}

export type CommentVerdict = 'APPROVED' | 'PENDING' | 'SPAM';

/**
 * Parse an admin word list (one entry per line, commas also accepted).
 * Entries are capped so a pasted novel cannot turn every comment check
 * into a scan of thousands of needles.
 */
export function parseWordList(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').join('\n')
    : typeof value === 'string'
      ? value
      : '';
  return raw
    .split(/[\n,]+/)
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length >= 2 && word.length <= 100)
    .slice(0, 500);
}

/**
 * WordPress-style list match: a case-insensitive substring check across
 * the comment body, author name, email, website URL, and IP address, so
 * one list can hold words, domains, addresses, or IPs.
 */
export function matchesWordList(
  fields: { body?: string; name?: string; email?: string; url?: string; ip?: string },
  words: readonly string[],
): boolean {
  if (!words.length) return false;
  const haystack = [fields.body, fields.name, fields.email, fields.url, fields.ip]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return words.some((word) => haystack.includes(word));
}

/** Normalize a plugin spam-check filter result into a verdict. */
export function spamVerdict(value: unknown): CommentVerdict | null {
  if (value === true) return 'SPAM';
  if (value === false || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase();
    if (word === 'spam') return 'SPAM';
    if (word === 'hold' || word === 'pending' || word === 'moderate') return 'PENDING';
    if (word === 'approve' || word === 'approved' || word === 'ham') return 'APPROVED';
    return null;
  }
  if (typeof value === 'object') {
    return spamVerdict((value as { verdict?: unknown; status?: unknown }).verdict
      ?? (value as { status?: unknown }).status);
  }
  return null;
}

/**
 * Initial moderation decision, strongest signal first:
 * 1. Trusted commenters (moderators/editors) always post approved.
 * 2. The disallowed list is spam, and no plugin "approve" overrides it.
 * 3. A plugin spam verdict (comment.spam_check) beats history; a plugin
 *    hold beats auto-approval; a plugin approve beats the word list and
 *    the moderation toggle but never the disallowed list.
 * 4. The moderation word list holds the comment for review.
 * 5. Link spam (>=2 links) is spam for untrusted commenters.
 * 6. Previously-approved commenters skip moderation; everyone else
 *    follows the site moderation toggle.
 */
export function initialCommentStatus(input: {
  body: string;
  authenticated: boolean;
  moderation: boolean;
  /** Editor/admin/moderator. */
  trusted?: boolean;
  previouslyApproved?: boolean;
  disallowed?: boolean;
  moderationWord?: boolean;
  pluginVerdict?: CommentVerdict | null;
}): CommentVerdict {
  const trusted = input.trusted ?? input.authenticated;
  if (trusted) return 'APPROVED';
  if (input.disallowed) return 'SPAM';
  if (input.pluginVerdict === 'SPAM') return 'SPAM';
  if (input.pluginVerdict === 'PENDING') return 'PENDING';
  if (input.pluginVerdict === 'APPROVED') return 'APPROVED';
  if (input.moderationWord) return 'PENDING';
  if (linkCount(input.body) >= 2) return 'SPAM';
  if (input.previouslyApproved) return 'APPROVED';
  return input.moderation ? 'PENDING' : 'APPROVED';
}

/** Clamp the discussion nesting setting to a sane range. */
export function commentMaxDepth(value: unknown, fallback = 5): number {
  const depth = Math.floor(Number(value));
  if (!Number.isFinite(depth) || depth < 1) return fallback;
  return Math.min(10, depth);
}

/** Initials avatar fallback: first letters of the first two name words. */
export function avatarInitials(name: string | null | undefined): string {
  const words = String(name ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return '?';
  return words
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase() ?? '')
    .join('') || '?';
}

const AVATAR_RATINGS = ['g', 'pg', 'r', 'x'] as const;
export type AvatarRating = (typeof AVATAR_RATINGS)[number];

export function normalizeAvatarRating(value: unknown): AvatarRating {
  const rating = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (AVATAR_RATINGS as readonly string[]).includes(rating)
    ? (rating as AvatarRating)
    : 'g';
}

/**
 * Own-avatar equivalent of the WP avatar rating gate: an uploaded avatar
 * the owner rated above the site maximum is hidden and the initials
 * fallback renders instead. No external avatar service is consulted.
 */
export function avatarAllowed(userRating: unknown, maxRating: unknown): boolean {
  return (
    AVATAR_RATINGS.indexOf(normalizeAvatarRating(userRating)) <=
    AVATAR_RATINGS.indexOf(normalizeAvatarRating(maxRating))
  );
}
