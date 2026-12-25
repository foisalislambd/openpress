import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { HooksService } from '../hooks/hooks.service';
import { CapabilitiesService } from './capabilities.service';

export const CAPS_KEY = 'openpress_caps';

export interface CapRequirement {
  caps: string[];
  mode: 'all' | 'any';
}

export const RequireCaps = (...caps: string[]) =>
  SetMetadata(CAPS_KEY, { caps, mode: 'all' } satisfies CapRequirement);

export const RequireAnyCap = (...caps: string[]) =>
  SetMetadata(CAPS_KEY, { caps, mode: 'any' } satisfies CapRequirement);

@Injectable()
export class CapabilitiesGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private capabilities: CapabilitiesService,
    // Optional so manual construction in tests still works; Nest
    // injects the global HooksService in the real app.
    @Optional() private hooks?: HooksService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const required = this.reflector.getAllAndOverride<CapRequirement>(CAPS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required?.caps?.length) return true;
    const user = context.switchToHttp().getRequest().user as { sub?: string } | undefined;
    if (!user?.sub) throw new ForbiddenException('Missing capability');
    const allowed =
      required.mode === 'any'
        ? await this.capabilities.allowsAny(user.sub, required.caps)
        : await this.capabilities.allowsAll(user.sub, required.caps);
    if (!allowed) throw new ForbiddenException('Missing capability');
    // admin_init: fired once per capability-protected (admin) API
    // request, after the capability check passes — the equivalent of
    // WordPress firing admin_init on every admin page load. Routes
    // without a capability requirement never fire it, and a handler
    // failure cannot block the request (doAction is forgiving).
    await this.hooks?.doAction('admin_init', {});
    return true;
  }
}
