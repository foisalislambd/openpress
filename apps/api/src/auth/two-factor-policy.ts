/**
 * Enforced two-factor policy (admin requires 2FA for chosen roles).
 *
 * Pure decision logic; AuthService supplies the facts (role, whether a
 * second factor is enrolled, the grace deadline recorded on first
 * affected login, and whether this account is the sole administrator).
 *
 * No-lockout rule: login is never refused for missing 2FA — the user
 * must be able to sign in to enroll. During the grace window the admin
 * shows a warning; after it, the admin redirects to the security setup
 * screen until enrollment. The sole administrator is never redirected
 * (warn + setup only), so a one-admin site cannot lock itself out.
 */
export interface TwoFactorFacts {
  role: string;
  /** TOTP enabled or a passkey registered. */
  enrolled: boolean;
  /** ISO deadline recorded when the policy first applied; null = not started. */
  graceUntil: string | null;
  soleAdmin: boolean;
  now?: number;
}

export interface TwoFactorDecision {
  required: boolean;
  enrolled: boolean;
  /** Grace deadline to persist when the policy first applies. */
  graceUntil: string | null;
  /** Past grace: admin must redirect to setup (never for sole admin). */
  setupRequired: boolean;
  /** Show the warn-and-set-up notice (grace window or sole admin). */
  warning: boolean;
}

export function normalizeRequiredRoles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const roles = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toUpperCase())
    .filter((item) => /^[A-Z][A-Z0-9_]{1,40}$/.test(item));
  return [...new Set(roles)].slice(0, 40);
}

export function normalizeGraceDays(value: unknown): number {
  const days = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(days)) return 7;
  return Math.min(90, Math.max(0, Math.floor(days)));
}

export function twoFactorDecision(
  requiredRoles: readonly string[],
  graceDays: number,
  facts: TwoFactorFacts,
): TwoFactorDecision {
  const required = requiredRoles.includes(facts.role.toUpperCase());
  if (!required || facts.enrolled) {
    return {
      required,
      enrolled: facts.enrolled,
      graceUntil: null,
      setupRequired: false,
      warning: false,
    };
  }
  const now = facts.now ?? Date.now();
  const existing = facts.graceUntil ? Date.parse(facts.graceUntil) : NaN;
  const graceUntil = Number.isFinite(existing)
    ? new Date(existing).toISOString()
    : new Date(now + normalizeGraceDays(graceDays) * 24 * 60 * 60 * 1000).toISOString();
  const pastGrace = now >= Date.parse(graceUntil);
  return {
    required: true,
    enrolled: false,
    graceUntil,
    setupRequired: pastGrace && !facts.soleAdmin,
    warning: !pastGrace || facts.soleAdmin,
  };
}
