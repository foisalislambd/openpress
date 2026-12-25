import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { randomUUID } from 'crypto';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { JwtPayload } from '../auth/jwt.strategy';
import { DbService } from '../db/db.service';
import { isSafeInternalPath } from '../feeds/wxr';
import { currentSiteId } from '../sites/site-context';
import { AuditService } from './audit.service';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { filterRedirect, filterResponseStatus, REDIRECT_STATUSES } from '../rewrite/redirect-hooks';

/** Exact phrase the caller must send to confirm a demo reset. */
export const DEMO_RESET_CONFIRMATION = 'RESET DEMO';

class RedirectDto {
  @IsString()
  @Matches(/^\/(?!\/)[a-zA-Z0-9/_-]*$/)
  @MaxLength(200)
  fromPath!: string;

  @IsString()
  @Matches(/^\/(?!\/)[a-zA-Z0-9/_-]*$/)
  @MaxLength(200)
  toPath!: string;
}

class DemoResetDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  confirm?: string;
}

@Controller()
export class PlatformController {
  private readonly hooks: HooksService;
  constructor(
    private db: DbService,
    private audit: AuditService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  @Get('health')
  async health() {
    const row = await this.db.one<{ ok: number }>('SELECT 1 AS ok');
    // Public endpoint: liveness only, no version/config disclosure.
    return { ok: row?.ok === 1, service: 'openpress-api' };
  }

  @Post('demo/reset')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  async resetDemo(@Body() dto: DemoResetDto, @CurrentUser() user: JwtPayload) {
    if (process.env.DEMO_MODE !== 'true') {
      return { ok: false, message: 'Set DEMO_MODE=true to allow a demo reset.' };
    }
    if (dto?.confirm !== DEMO_RESET_CONFIRMATION) {
      throw new BadRequestException(
        `Send { "confirm": "${DEMO_RESET_CONFIRMATION}" } to confirm clearing demo content.`,
      );
    }
    const siteId = currentSiteId();
    // Scoped to the current site only; other sites' content is untouched.
    const siteContents = 'SELECT id FROM contents WHERE "siteId" = $1';
    await this.db.query(
      `DELETE FROM comments WHERE "contentId" IN (${siteContents})`,
      [siteId],
    );
    await this.db.query(
      `DELETE FROM revisions WHERE "contentId" IN (${siteContents})`,
      [siteId],
    );
    await this.db.query(
      `DELETE FROM autosaves WHERE "contentId" IN (${siteContents})`,
      [siteId],
    );
    await this.db.query(
      `DELETE FROM content_meta WHERE "contentId" IN (${siteContents})`,
      [siteId],
    );
    await this.db.query(
      `DELETE FROM "_ContentCategories" WHERE "B" IN (${siteContents})`,
      [siteId],
    );
    await this.db.query(
      `DELETE FROM "_ContentTags" WHERE "A" IN (${siteContents})`,
      [siteId],
    );
    await this.db.query(
      `DELETE FROM content_terms WHERE "contentId" IN (${siteContents})`,
      [siteId],
    );
    const cleared = await this.db.query<{ id: string }>(
      'DELETE FROM contents WHERE "siteId" = $1 RETURNING id',
      [siteId],
    );
    await this.audit.record(
      'demo.reset',
      { siteId, contentsCleared: cleared.length },
      user?.sub ?? null,
    );
    return { ok: true, message: 'Content was cleared. Run pnpm db:seed to restore the welcome post.' };
  }

  @Get('redirects/lookup')
  async lookup(@Query('path') path = '') {
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || path.includes('\\')) {
      return { to: null };
    }
    const row = await this.db.one<{ toPath: string; statusCode: number }>(
      'SELECT "toPath", "statusCode" FROM redirects WHERE "fromPath" = $1',
      [path.replace(/\/$/, '') || '/'],
    );
    // Never hand back a stored protocol-relative or external target, even if
    // a legacy/imported row contains one.
    if (!row || !isSafeInternalPath(row.toPath)) return { to: null };
    // redirect filter (relative/same-origin validated; false cancels) and
    // response.status (redirect codes only). No site URL is resolved on
    // this surface, so core allowed hosts is empty and absolute targets
    // are never accepted here — redirect.allowed_hosts can only narrow.
    const outcome = await filterRedirect(this.hooks, row.toPath, row.statusCode, []);
    if (outcome.action === 'cancelled') return { to: null };
    const statusCode = await filterResponseStatus(this.hooks, row.statusCode, path, REDIRECT_STATUSES);
    return { to: outcome.to, statusCode };
  }

  @Post('redirects')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  async addRedirect(@Body() dto: RedirectDto) {
    if (!isSafeInternalPath(dto.fromPath) || !isSafeInternalPath(dto.toPath)) {
      throw new BadRequestException('Redirect paths must be internal and must not claim a reserved route');
    }
    await this.db.query(
      `INSERT INTO redirects (id, "fromPath", "toPath") VALUES ($1, $2, $3)
       ON CONFLICT ("fromPath") DO UPDATE SET "toPath" = EXCLUDED."toPath"`,
      [randomUUID(), dto.fromPath, dto.toPath],
    );
    return { from: dto.fromPath, to: dto.toPath };
  }

  @Get('audit')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  auditLog(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('action') action?: string,
    @Query('actorId') actorId?: string,
  ) {
    return this.audit.list({
      page: page === undefined ? undefined : Number(page),
      perPage: perPage === undefined ? undefined : Number(perPage),
      action,
      actorId,
    });
  }
}
