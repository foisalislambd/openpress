import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { appPasswordAllowed } from './auth-policy';
import { AppPasswordService } from './app-password.service';

@Injectable()
export class AppPasswordMiddleware implements NestMiddleware {
  constructor(private passwords: AppPasswordService) {}

  async use(req: Request, _res: Response, next: NextFunction) {
    const header = req.headers.authorization ?? '';
    // Application passwords serve API clients, not account security:
    // on credential-management and admin surfaces the Basic header is
    // ignored entirely, so a leaked app password cannot change the
    // account password, disable TOTP, or mint new credentials.
    if (header.startsWith('Basic ') && appPasswordAllowed(req.originalUrl || req.url || '')) {
      const user = await this.passwords.authenticate(header);
      if (user) {
        (req as Request & { user?: unknown; authVia?: string }).user = user;
        (req as Request & { authVia?: string }).authVia = 'app-password';
      }
    }
    next();
  }
}
