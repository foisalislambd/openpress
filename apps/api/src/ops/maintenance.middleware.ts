import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MaintenanceState, OpsService } from './ops.service';

/** Paths that stay reachable during maintenance (login, health, status). */
const EXEMPT = [/^\/api\/health$/, /^\/api\/auth\//, /^\/api\/ops\/maintenance$/, /^\/api\/settings$/];

export function maintenanceGate(state: MaintenanceState, path: string, bypass: boolean): boolean {
  if (!state.enabled || bypass) return false;
  return !EXEMPT.some((pattern) => pattern.test(path));
}

/**
 * Public API gate for maintenance/coming-soon mode: anonymous and
 * non-admin callers get 503 + Retry-After; admins (manage_options)
 * bypass so they can preview and turn it off. State is cached for a few
 * seconds so the gate adds no per-request settings query in the common
 * (disabled) case beyond one query per cache window.
 */
@Injectable()
export class MaintenanceMiddleware implements NestMiddleware {
  private cached: { at: number; state: MaintenanceState } | null = null;

  constructor(private ops: OpsService) {}

  async use(req: Request, res: Response, next: NextFunction) {
    const path = (req.originalUrl || req.url || '').split('?')[0];
    if (!path.startsWith('/api/') || EXEMPT.some((pattern) => pattern.test(path))) {
      return next();
    }
    if (!this.cached || Date.now() - this.cached.at > 5000) {
      try {
        this.cached = { at: Date.now(), state: await this.ops.maintenance() };
      } catch {
        // Fail open: a settings read error must not take the site down.
        return next();
      }
    }
    const state = this.cached.state;
    if (!state.enabled) return next();
    if (await this.ops.maintenanceBypass(req)) return next();
    res.setHeader('Retry-After', String(state.retryAfterSeconds));
    res.status(503).json({
      statusCode: 503,
      error: 'Maintenance',
      message: state.message,
      retryAfterSeconds: state.retryAfterSeconds,
    });
  }
}
