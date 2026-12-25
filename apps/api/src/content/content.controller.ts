import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  BadRequestException,
  ForbiddenException,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { CapabilitiesService } from '../auth/capabilities.service';
import { serializeBlocksWithHooks, validateBlocks } from '../blocks/block-document';
import { HooksService } from '../hooks/hooks.service';
import { JwtPayload } from '../auth/jwt.strategy';
import { ContentService } from './content.service';
import { sendPublicJson } from '../core/public-cache';
import type { Request, Response } from 'express';
import { readUnlockCookies, writeUnlockCookie } from '../auth/session-cookie';
import { IsString, Matches } from 'class-validator';
import { ArrayMaxSize, IsArray } from 'class-validator';
import {
  AutosaveDto,
  CreateContentDto,
  EmptyTrashDto,
  MetaDto,
  QueryContentDto,
  UnlockDto,
  UpdateContentDto,
} from './content.dto';

class TranslationDto {
  @IsString()
  @Matches(/^[a-z]{2}(-[a-z0-9]{2,8})?$/)
  locale!: string;
}

class BlocksDto {
  @IsArray()
  @ArrayMaxSize(2000)
  blocks!: unknown[];
}

@Controller('content')
export class ContentController {
  constructor(
    private content: ContentService,
    private caps: CapabilitiesService,
    private hooks: HooksService,
  ) {}

  // Public GETs answer through sendPublicJson: anonymous responses are
  // shared-cacheable with an ETag (304 on If-None-Match); credentialed or
  // unlock requests stay private/no-store. @Res() without passthrough so
  // Nest does not overwrite a 304 with its default 200.
  @Get('public')
  async publicList(@Query() query: QueryContentDto, @Req() req: Request, @Res() res: Response) {
    sendPublicJson(req, res, await this.content.findAll(query, true));
  }

  @Get('public/slug/:slug')
  async publicBySlug(
    @Param('slug') slug: string,
    @Headers('x-openpress-unlock') unlock: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // Header (SSR forwarding) or the httpOnly unlock cookie directly.
    const body = await this.content.findBySlug(slug, true, [unlock ?? '', ...readUnlockCookies(req)]);
    sendPublicJson(req, res, body);
  }

  @Post('public/slug/:slug/unlock')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async unlock(
    @Param('slug') slug: string,
    @Body() dto: UnlockDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.content.unlock(slug, dto.password);
    // httpOnly cookie so the token need not live in JS-readable storage;
    // the token stays in the body for the existing header path.
    writeUnlockCookie(res, result.slug, result.token);
    return result;
  }

  @Get('public/id/:id')
  async publicById(
    @Param('id') id: string,
    @Headers('x-openpress-unlock') unlock: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const body = await this.content.findOne(id, true, [unlock ?? '', ...readUnlockCookies(req)]);
    sendPublicJson(req, res, body);
  }

  @Post('blocks/render')
  @UseGuards(JwtAuthGuard)
  async renderBlocks(@Body() dto: BlocksDto, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    const validated = validateBlocks(dto.blocks);
    if (!validated.ok) throw new BadRequestException(validated.errors[0] ?? 'Invalid blocks');
    return {
      blocks: validated.blocks,
      html: await serializeBlocksWithHooks(validated.blocks, this.hooks),
    };
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  async findAll(@Query() query: QueryContentDto, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    return this.content.findAll(query, false, await this.content.viewerFor(user));
  }

  @Get('table')
  @UseGuards(JwtAuthGuard)
  async table(@Query('type') type: string, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    if (type !== 'POST' && type !== 'PAGE') throw new BadRequestException('Invalid content type');
    return this.content.tableMeta(type, user.sub, await this.content.viewerFor(user));
  }

  @Get('authors')
  @UseGuards(JwtAuthGuard)
  async authors(@Query('type') type: string | undefined, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    return this.content.listAuthors(user, type === 'PAGE' ? 'PAGE' : 'POST');
  }

  @Post('empty-trash')
  @UseGuards(JwtAuthGuard)
  emptyTrash(@Body() body: EmptyTrashDto, @CurrentUser() user: JwtPayload) {
    return this.content.emptyTrash(body.type, user);
  }

  @Get(':id/autosave')
  @UseGuards(JwtAuthGuard)
  async getAutosave(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    return this.content.getAutosave(id, user);
  }

  @Put(':id/autosave')
  @UseGuards(JwtAuthGuard)
  autosave(@Param('id') id: string, @Body() dto: AutosaveDto, @CurrentUser() user: JwtPayload) {
    return this.content.autosave(id, dto, user);
  }

  @Get(':id/meta')
  @UseGuards(JwtAuthGuard)
  async meta(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    return this.content.listMeta(id, await this.content.viewerFor(user));
  }

  @Put(':id/meta')
  @UseGuards(JwtAuthGuard)
  upsertMeta(@Param('id') id: string, @Body() dto: MetaDto, @CurrentUser() user: JwtPayload) {
    return this.content.upsertMeta(id, dto.key, dto.value, user);
  }

  @Delete(':id/meta/:key')
  @UseGuards(JwtAuthGuard)
  deleteMeta(@Param('id') id: string, @Param('key') key: string, @CurrentUser() user: JwtPayload) {
    return this.content.deleteMeta(id, key, user);
  }

  @Post(':id/lock')
  @UseGuards(JwtAuthGuard)
  lock(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.content.acquireLock(id, user);
  }

  @Delete(':id/lock')
  @UseGuards(JwtAuthGuard)
  unlockEdit(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.content.releaseLock(id, user);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  async findOne(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    return this.content.findOne(id, false, undefined, await this.content.viewerFor(user));
  }

  @Get(':id/revisions')
  @UseGuards(JwtAuthGuard)
  async revisions(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    await this.assertLibrary(user);
    return this.content.revisions(id, await this.content.viewerFor(user));
  }

  @Post(':id/revisions/:revisionId/restore')
  @UseGuards(JwtAuthGuard)
  restoreRevision(
    @Param('id') id: string,
    @Param('revisionId') revisionId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.content.restoreRevision(id, revisionId, user);
  }

  @Post(':id/translations')
  @UseGuards(JwtAuthGuard)
  translate(@Param('id') id: string, @Body() dto: TranslationDto, @CurrentUser() user: JwtPayload) {
    return this.content.createTranslation(id, dto.locale, user);
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  create(@Body() dto: CreateContentDto, @CurrentUser() user: JwtPayload) {
    return this.content.create(dto, user);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  update(
    @Param('id') id: string,
    @Body() dto: UpdateContentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.content.update(id, dto, user);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  remove(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.content.remove(id, user);
  }

  private async assertLibrary(user: JwtPayload) {
    const allowed = await this.caps.allowsAny(user.sub, ['edit_posts', 'edit_pages']);
    if (!allowed) throw new ForbiddenException('You cannot view the content library');
  }
}
