import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { JwtService } from '@nestjs/jwt';
import { CapabilitiesService } from '../auth/capabilities.service';
import { DbService } from '../db/db.service';
import { validateSessionToken } from '../auth/session-token';
import { unlockSecret, verifyUnlock } from '../content/visibility';
import { readUnlockCookies } from '../auth/session-cookie';
import { currentSiteId } from '../sites/site-context';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { CommentsService } from './comments.service';

class CreateCommentDto {
  @IsString()
  contentId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  body: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  guestName?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  guestEmail?: string;

  @IsOptional()
  @IsString()
  parentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  guestUrl?: string;

  /** Opt-in reply notification email. */
  @IsOptional()
  @IsBoolean()
  notifyReply?: boolean;
}

class EditCommentDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  body?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  guestName?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  guestEmail?: string;
}

class ReplyCommentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  body: string;
}

class SetStatusDto {
  @IsIn(['PENDING', 'APPROVED', 'SPAM', 'TRASHED'])
  status: string;
}

@Controller('comments')
export class CommentsController {
  constructor(
    private comments: CommentsService,
    private jwt: JwtService,
    private caps: CapabilitiesService,
    private db: DbService,
  ) {}

  // Public: approved comments for one piece of content
  @Get('content/:contentId')
  forContent(
    @Param('contentId') contentId: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('order') order?: string,
  ) {
    return this.comments.findForContent(contentId, {
      page: page === undefined ? undefined : Number(page),
      perPage: perPage === undefined ? undefined : Number(perPage),
      order,
    });
  }

  // Public: guests can submit (goes to moderation). Stricter rate limit.
  @Post()
  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  async create(@Body() dto: CreateCommentDto, @Req() req: Request) {
    const authorId = await this.reader(req);
    const trusted = authorId
      ? await this.caps.allowsAny(authorId, ['moderate_comments', 'edit_others_posts'])
      : false;
    return this.comments.create({
      ...dto,
      authorId,
      trusted,
      passwordUnlocked: await this.unlocked(req, dto.contentId),
      authorIp: req.ip,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    });
  }

  private async unlocked(req: Request, contentId: string) {
    const header = req.headers['x-openpress-unlock'];
    const tokens = [typeof header === 'string' ? header : '', ...readUnlockCookies(req)];
    if (!tokens.some(Boolean)) return false;
    const row = await this.db.one<{ slug: string }>(
      'SELECT slug FROM contents WHERE id = $1 AND "siteId" = $2',
      [contentId, currentSiteId()],
    );
    return row ? verifyUnlock(unlockSecret(), tokens, row.slug) : false;
  }

  @Get('count')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  count(@Query('status') status?: string) {
    return this.comments.count(status);
  }

  @Get()
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  findAll(
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('orderby') orderby?: string,
    @Query('orderBy') orderBy?: string,
    @Query('order') order?: string,
  ) {
    // ?limit=N (dashboard recent-comments) keeps the legacy array shape;
    // ?page/?perPage switch to { items, total, totalPages, ... }.
    if (page === undefined && perPage === undefined && limit !== undefined) {
      return this.comments
        .findAll(status, 1, Number(limit) || 5, search, { orderby, orderBy, order })
        .then((result) => (Array.isArray(result) ? result : result.items));
    }
    return this.comments.findAll(
      status,
      page === undefined ? undefined : Number(page),
      perPage === undefined ? undefined : Number(perPage),
      search,
      { orderby, orderBy, order },
    );
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  update(@Param('id') id: string, @Body() dto: EditCommentDto) {
    return this.comments.update(id, dto);
  }

  @Post(':id/reply')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  reply(
    @Param('id') id: string,
    @Body() dto: ReplyCommentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.comments.reply(id, dto.body, user.sub);
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  setStatus(@Param('id') id: string, @Body() dto: SetStatusDto) {
    return this.comments.setStatus(id, dto.status);
  }

  @Get(':id/meta')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  meta(@Param('id') id: string) {
    return this.comments.listMeta(id);
  }

  @Post(':id/meta')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  upsertMeta(@Param('id') id: string, @Body() body: { key?: string; value?: unknown }) {
    return this.comments.upsertMeta(id, String(body.key ?? ''), body.value);
  }

  @Delete(':id/meta/:key')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  deleteMeta(@Param('id') id: string, @Param('key') key: string) {
    return this.comments.deleteMeta(id, key);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('moderate_comments')
  remove(@Param('id') id: string) {
    return this.comments.remove(id);
  }

  private async reader(req: Request) {
    const header = req.headers.authorization;
    if (!header?.toLowerCase().startsWith('bearer ')) return undefined;
    const payload = await validateSessionToken({ jwt: this.jwt, db: this.db }, header.slice(7).trim());
    return payload?.sub;
  }
}
