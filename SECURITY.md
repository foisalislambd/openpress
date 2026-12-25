# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| `1.1.x` (main, see `VERSION.md`) | Yes |
| Older / unreleased forks | Best effort only |

OpenPress is under active development. Security fixes are applied to the latest `main` branch first.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report privately so we can fix the issue before it is disclosed:

1. Prefer **GitHub Security Advisories** on this repository:
   - https://github.com/foisalislambd/openpress/security/advisories/new
2. If advisories are unavailable, contact the repository owner privately through their GitHub profile (do not post exploit details in a public issue). There is no PGP key or security mailbox at this time; the advisory form above is the encrypted-at-rest channel.

Include as much detail as you can:

- Description of the issue and impact
- Steps to reproduce (PoC if possible)
- Affected version / commit
- Suggested fix (optional)

## What to expect

- We aim to acknowledge receipt within 5 business days. If you have not heard back in that time, please ping the advisory thread — do not disclose publicly to get attention.
- We will investigate and work on a fix for confirmed issues.
- We may ask for more details or a minimal reproduction.
- Once a fix is released, we may credit you in the advisory or changelog (unless you prefer to stay anonymous).

## Scope

In scope examples:

- Auth / JWT issues (token leakage, privilege escalation)
- Broken access control on admin or API routes
- Injection, XSS, or unsafe handling of uploaded themes/plugins
- Secrets committed to the repo or unsafe defaults in production docs

Out of scope examples:

- Denial of service from unbounded legitimate traffic alone
- Issues only present with intentionally malicious self-hosted plugins/themes the operator installed
- Social engineering of individual operators

## Production hardening

Operators should follow [docs/deployment.md](docs/deployment.md):

- Change all JWT / session secrets. Production boot refuses the placeholders from `.env.example`.
- Set `WEB_ORIGIN` to the real site origin. The admin UI stores its session in httpOnly cookies and sends `X-OpenPress-CSRF` on every browser mutation, including the first login. Logout revokes that server session, and each refresh token works only once. Bearer tokens still work for non-browser clients.
- Use HTTPS and a strong `DATABASE_URL`
- Only install trusted themes and plugins. `react-v1` themes are not executed in production unless `OPENPRESS_CODE_THEMES=1`.
- Keep Node.js and dependencies updated

Thank you for helping keep OpenPress and its users safe.
