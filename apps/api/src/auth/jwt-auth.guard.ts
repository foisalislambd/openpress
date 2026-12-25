import { ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { isCredentialRoute } from './auth-policy';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  canActivate(context: ExecutionContext) {
    const req = context
      .switchToHttp()
      .getRequest<{ authVia?: string; user?: { sub?: string }; originalUrl?: string; url?: string }>();
    if ((req.authVia === 'app-password' || req.authVia === 'api-key') && req.user?.sub) {
      // Delegated credentials never manage credentials. The
      // middlewares already refuse these paths; this is the second
      // lock in case a route is reached some other way.
      if (isCredentialRoute(req.originalUrl || req.url || '')) {
        throw new ForbiddenException('This credential cannot manage account security');
      }
      return true;
    }
    return super.canActivate(context);
  }
}
