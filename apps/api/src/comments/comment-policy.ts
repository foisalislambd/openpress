const LINK = /https?:\/\//gi;

export function linkCount(body: string) {
  return body.match(LINK)?.length ?? 0;
}

/**
 * Link spam (>=2 links) is spam for everyone except trusted commenters.
 * Only trusted roles or previously-approved commenters skip moderation;
 * a bare subscriber account does not auto-approve.
 */
export function initialCommentStatus(input: {
  body: string;
  authenticated: boolean;
  moderation: boolean;
  /** Editor/admin/moderator, or a user with an earlier approved comment. */
  trusted?: boolean;
  previouslyApproved?: boolean;
}): 'APPROVED' | 'PENDING' | 'SPAM' {
  const trusted = input.trusted ?? input.authenticated;
  if (!trusted && linkCount(input.body) >= 2) return 'SPAM';
  if (trusted || input.previouslyApproved) return 'APPROVED';
  return input.moderation ? 'PENDING' : 'APPROVED';
}
