import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Put,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { sendPublicJson } from '../core/public-cache';
import { Allow, ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireAnyCap, RequireCaps } from '../auth/capabilities.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { CapabilitiesService } from '../auth/capabilities.service';
import { UsersService } from './users.service';
import { CreateUserDto, UpdateUserDto } from './users.dto';

class MetaDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  key!: string;

  @Allow()
  value!: unknown;
}

class BulkUsersDto {
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  ids!: string[];

  @IsIn(['role', 'delete'])
  action!: 'role' | 'delete';

  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{1,40}$/)
  role?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  reassignTo?: string;
}

class AccessDto {
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  grants!: string[];

  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  denies!: string[];
}

@Controller('users')
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
export class UsersController {
  constructor(
    private users: UsersService,
    private caps: CapabilitiesService,
  ) {}

  @Get()
  @RequireCaps('list_users')
  findAll(
    @Query('role') role?: string,
    @Query('search') search?: string,
    @Query('capability') capability?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('orderby') orderby?: string,
    @Query('orderBy') orderBy?: string,
    @Query('order') order?: string,
  ) {
    return this.users.findAll({
      role,
      search,
      capability,
      page: page === undefined ? undefined : Number(page),
      perPage: perPage === undefined ? undefined : Number(perPage),
      orderby,
      orderBy,
      order,
    });
  }

  // Own UI preferences. Authenticated (controller guard), own row only:
  // the user id always comes from the token, never from the request.
  // Declared before ':id' routes so 'me' is never read as a user id.
  @Get('me/prefs')
  getPrefs(@CurrentUser() user: JwtPayload) {
    return this.users.getPrefs(user.sub);
  }

  @Put('me/prefs')
  updatePrefs(@Body() body: Record<string, unknown>, @CurrentUser() user: JwtPayload) {
    // Accept the prefs object directly or wrapped as { prefs: {...} }.
    const patch =
      body && typeof body === 'object' && !Array.isArray(body) &&
      body.prefs && typeof body.prefs === 'object' && !Array.isArray(body.prefs)
        ? body.prefs
        : body;
    return this.users.updatePrefs(user.sub, patch);
  }

  @Post('bulk')
  @RequireAnyCap('edit_users', 'delete_users')
  bulk(@Body() dto: BulkUsersDto, @CurrentUser() user: JwtPayload) {
    return this.users.bulk(user.sub, dto);
  }

  @Get(':id/meta')
  @RequireAnyCap('read', 'list_users', 'edit_users')
  meta(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.users.listMeta(id, user.sub);
  }

  @Put(':id/meta')
  @RequireAnyCap('read', 'edit_users')
  upsertMeta(@Param('id') id: string, @Body() dto: MetaDto, @CurrentUser() user: JwtPayload) {
    return this.users.upsertMeta(id, user.sub, dto.key, dto.value);
  }

  @Delete(':id/meta/:key')
  @RequireAnyCap('read', 'edit_users')
  deleteMeta(@Param('id') id: string, @Param('key') key: string, @CurrentUser() user: JwtPayload) {
    return this.users.deleteMeta(id, user.sub, key);
  }

  @Put(':id/access')
  @RequireCaps('edit_users')
  access(@Param('id') id: string, @Body() dto: AccessDto, @CurrentUser() user: JwtPayload) {
    return this.caps.setUserAccess(user.sub, id, dto.grants ?? [], dto.denies ?? []);
  }

  @Get(':id')
  @RequireCaps('list_users')
  findOne(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.users.findOne(id, user.sub);
  }

  @Post()
  @RequireCaps('create_users')
  create(@Body() dto: CreateUserDto, @CurrentUser() user: JwtPayload) {
    return this.users.create(dto, user.sub);
  }

  @Patch(':id')
  @RequireCaps('edit_users')
  update(@Param('id') id: string, @Body() dto: UpdateUserDto, @CurrentUser() user: JwtPayload) {
    return this.users.update(id, dto, user.sub);
  }

  @Delete(':id')
  @RequireCaps('delete_users')
  remove(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('reassignTo') reassignTo?: string,
  ) {
    return this.users.remove(id, user.sub, reassignTo || undefined);
  }
}

/** Public author archive (profile + published posts), no auth. */
@Controller('authors')
export class AuthorsController {
  constructor(private users: UsersService) {}

  /** Fallback avatar styles for discussion settings (avatar.defaults). */
  @Get('avatar-defaults')
  avatarDefaults() {
    return this.users.avatarDefaults();
  }

  @Get(':slug')
  async author(
    @Param('slug') slug: string,
    @Query('page') page: string | undefined,
    @Query('perPage') perPage: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // Public GET: shared-cacheable + ETag for anonymous requests,
    // private/no-store when credentialed (see core/public-cache).
    const body = await this.users.authorArchive(
      slug,
      page === undefined ? 1 : Number(page),
      perPage === undefined ? 10 : Number(perPage),
    );
    sendPublicJson(req, res, body);
  }
}
