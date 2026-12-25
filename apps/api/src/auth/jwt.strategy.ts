import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { Request } from 'express';
import { DbService } from '../db/db.service';
import { ACCESS_COOKIE, readCookie } from './session-cookie';
import { validateSessionClaims } from './session-token';

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  sid?: string;
  purpose?: string;
  scopes?: string[];
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private db: DbService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (req: Request) => readCookie(req, ACCESS_COOKIE) ?? null,
      ]),
      secretOrKey: config.get<string>('JWT_SECRET') ?? 'openpress-dev-secret',
    });
  }

  async validate(payload: JwtPayload) {
    // Only a live access session counts. MFA tickets, OAuth state
    // tokens, legacy tokens without purpose/sid, revoked sessions,
    // and sessions past the absolute lifetime are all rejected; the
    // shared helper keeps every other surface consistent with this.
    const claims = await validateSessionClaims(this.db, payload);
    if (!claims) throw new UnauthorizedException();
    return payload;
  }
}
