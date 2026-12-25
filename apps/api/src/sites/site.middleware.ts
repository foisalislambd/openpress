import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { runWithSite } from './site-context';
import { SitesService } from './sites.service';

/**
 * response.headers filter allowlist (WP send_headers). Only header names
 * that cannot weaken core security/cache behaviour may be set by plugins:
 * no Cache-Control/Set-Cookie/CSP/framing overrides. Referrer-Policy is
 * further restricted to values at least as strict as the core default.
 */
const ALLOWED_RESPONSE_HEADERS = new Set(['x-robots-tag', 'referrer-policy', 'content-language']);
const SAFE_REFERRER_POLICIES = new Set([
  'no-referrer',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
]);
const ROBOTS_TOKENS = new Set([
  'all',
  'index',
  'follow',
  'none',
  'noindex',
  'nofollow',
  'noarchive',
  'nosnippet',
  'noimageindex',
]);

function safeHeaderValue(name: string, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (name === 'referrer-policy') {
    return SAFE_REFERRER_POLICIES.has(trimmed.toLowerCase()) ? trimmed.toLowerCase() : null;
  }
  if (name === 'x-robots-tag') {
    const tokens = trimmed.split(',').map((token) => token.trim().toLowerCase());
    return tokens.length > 0 && tokens.every((token) => ROBOTS_TOKENS.has(token))
      ? tokens.join(', ')
      : null;
  }
  // content-language: BCP-47-ish tag list.
  return /^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*(,\s*[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*)*$/.test(trimmed)
    ? trimmed
    : null;
}

@Injectable()
export class SiteMiddleware implements NestMiddleware {
  private readonly hooks: HooksService;
  constructor(
    private sites: SitesService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  use(req: Request, res: Response, next: NextFunction) {
    const slug = header(req, 'x-openpress-site');
    const host = header(req, 'x-openpress-host') || header(req, 'host');
    this.sites
      .resolve({ slug, host })
      .then((siteId) => runWithSite(siteId, () => this.applyResponseHeaders(req, res, next)))
      .catch(() => runWithSite('site_main', () => this.applyResponseHeaders(req, res, next)));
  }

  /**
   * response.headers filter over an empty core header map for this
   * request; allowlisted, validated entries are set on the response
   * before routing. A failing filter never blocks the request.
   */
  private applyResponseHeaders(req: Request, res: Response, next: NextFunction) {
    const path = typeof req.path === 'string' ? req.path : (req.url ?? '').split('?')[0];
    this.hooks
      .applyFilters('response.headers', {} as Record<string, string>, { headers: {}, path })
      .then((filtered) => {
        if (filtered && typeof filtered === 'object' && !Array.isArray(filtered)) {
          for (const [rawName, value] of Object.entries(filtered as Record<string, unknown>).slice(0, 20)) {
            const name = rawName.trim().toLowerCase();
            if (!ALLOWED_RESPONSE_HEADERS.has(name)) continue;
            const safe = safeHeaderValue(name, value);
            if (safe && !res.headersSent) res.setHeader(name, safe);
          }
        }
      })
      .catch(() => undefined)
      .finally(() => next());
  }
}

function header(req: Request, name: string) {
  const value = req.headers[name];
  return typeof value === 'string' ? value : '';
}
