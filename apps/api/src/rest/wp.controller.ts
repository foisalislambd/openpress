import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Request } from 'express';
import { ApiKeyService } from '../auth/api-key.service';
import { scopeAllows } from '../cms/publishing';
import { ACCESS_COOKIE, readCookie } from '../auth/session-cookie';
import { CommentsService } from '../comments/comments.service';
import { DbService } from '../db/db.service';
import { WpService } from './wp.service';
import { CapabilitiesService } from '../auth/capabilities.service';
import { validateSessionToken } from '../auth/session-token';
import { ContentViewer } from '../content/content-access';
import { HooksService } from '../hooks/hooks.service';
import {
  escapeHookHtml,
  restAuthErrors,
  restBeforeDispatch,
} from '../hooks/http-hooks';
import { kses } from '../html/kses';

class CreateRestCommentDto {
  @IsString()
  @MaxLength(128)
  post!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  content!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  author_name?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  author_email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  parent?: string;
}

@Controller('wp/v2')
export class WpController {
  constructor(
    private wp: WpService,
    private jwt: JwtService,
    private keys: ApiKeyService,
    private db: DbService,
    private caps: CapabilitiesService,
    private hooks: HooksService,
    private commentsService: CommentsService,
  ) {}

  @Get('posts')
  async posts(
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('_embed') embed?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const userId = await this.dispatch('posts', 'GET', { page, per_page: perPage, search, status }, authorization);
    const viewer = await this.viewer(userId);
    return this.wp
      .posts({ page, per_page: perPage, search, status }, embed != null, !viewer, viewer ?? undefined)
      .then((result) => result.items);
  }

  @Get('posts/:id')
  async post(
    @Param('id') id: string,
    @Query('_embed') embed?: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.dispatch('posts/:id', 'GET', { id }, authorization);
    return this.wp.one(id, embed != null);
  }

  @Get('pages')
  async pages(
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Query('search') search?: string,
    @Query('_embed') embed?: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.dispatch('pages', 'GET', { page, per_page: perPage, search }, authorization);
    return this.wp.pages({ page, per_page: perPage, search }, embed != null);
  }

  @Get('pages/:id')
  async page(
    @Param('id') id: string,
    @Query('_embed') embed?: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.dispatch('pages/:id', 'GET', { id }, authorization);
    return this.wp.one(id, embed != null);
  }

  @Get('media')
  async media(
    @Req() req: Request,
    @Query('page') page?: string,
    @Query('per_page') perPage?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const cookie = readCookie(req, ACCESS_COOKIE);
    const header = authorization || (cookie ? `Bearer ${cookie}` : undefined);
    await this.dispatch('media', 'GET', { page, per_page: perPage }, header);
    return this.wp.media(page, perPage, !(await this.canUpload(header)));
  }

  @Get('categories')
  async categories(@Headers('authorization') authorization?: string) {
    await this.dispatch('categories', 'GET', {}, authorization);
    return this.wp.categories();
  }

  @Get('tags')
  async tags(@Headers('authorization') authorization?: string) {
    await this.dispatch('tags', 'GET', {}, authorization);
    return this.wp.tags();
  }

  @Get('comments')
  async comments(
    @Query('post') post?: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.dispatch('comments', 'GET', { post }, authorization);
    return this.wp.comments(post);
  }

  /**
   * REST comment create (WP shape). Delegates to the same moderated
   * CommentsService path as the public endpoint — spam/flood/duplicate
   * checks, comments_open, and moderation all apply unchanged.
   */
  @Post('comments')
  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  async createComment(
    @Body() dto: CreateRestCommentDto,
    @Req() req: Request,
    @Headers('authorization') authorization?: string,
  ) {
    const userId = await this.dispatch(
      'comments',
      'POST',
      { post: dto.post, parent: dto.parent },
      authorization,
    );
    const trusted = userId
      ? await this.caps.allowsAny(userId, ['moderate_comments', 'edit_others_posts'])
      : false;
    const created = (await this.commentsService.create({
      contentId: dto.post,
      body: dto.content,
      authorId: userId ?? undefined,
      guestName: dto.author_name,
      guestEmail: dto.author_email,
      parentId: dto.parent && dto.parent !== '0' ? dto.parent : undefined,
      trusted,
      authorIp: req.ip,
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : undefined,
    })) as Record<string, unknown> | null;
    // Public shape only: the service row carries guestEmail, which must
    // never reach a REST response or a hook payload.
    const comment = await this.wp.prepareComment({
      id: created?.id,
      post: created?.contentId ?? dto.post,
      parent: created?.parentId ?? 0,
      content: { rendered: kses(String(created?.body ?? '')) },
      author_name: escapeHookHtml(String(created?.guestName ?? dto.author_name ?? '')),
      date: created?.createdAt ?? null,
      status: String(created?.status ?? 'PENDING').toLowerCase(),
    });
    await this.hooks.doAction('rest.comment_inserted', { comment });
    return comment;
  }

  @Get('users')
  async users(@Headers('authorization') authorization?: string) {
    await this.dispatch('users', 'GET', {}, authorization);
    return this.wp.users();
  }

  @Get()
  async index(@Req() req: Request, @Headers('authorization') authorization?: string) {
    await this.dispatch('', 'GET', {}, authorization);
    const host = `${req.protocol}://${req.get('host')}`;
    return {
      name: 'OpenPress',
      namespaces: ['wp/v2'],
      routes: {
        '/wp/v2': `${host}/api/wp/v2`,
        '/wp/v2/posts': `${host}/api/wp/v2/posts`,
        '/wp/v2/posts/(?P<id>[\\d]+)': `${host}/api/wp/v2/posts/:id`,
        '/wp/v2/pages': `${host}/api/wp/v2/pages`,
        '/wp/v2/pages/(?P<id>[\\d]+)': `${host}/api/wp/v2/pages/:id`,
        '/wp/v2/media': `${host}/api/wp/v2/media`,
        '/wp/v2/categories': `${host}/api/wp/v2/categories`,
        '/wp/v2/tags': `${host}/api/wp/v2/tags`,
        '/wp/v2/comments': `${host}/api/wp/v2/comments`,
        '/wp/v2/users': `${host}/api/wp/v2/users`,
        '/oembed/1.0/embed': `${host}/api/oembed`,
      },
    };
  }

  /**
   * rest.auth_errors (deny-only) + rest.before_dispatch for every REST
   * route. A core auth error (credentials presented but invalid) can
   * never be cleared by a plugin; public routes keep their existing
   * anonymous fallback for it. A plugin-added auth error, or a
   * before_dispatch veto/error, blocks with a 403-ish response. Neither
   * filter can grant auth: identity and capabilities are always
   * resolved by core afterwards. Returns the core-resolved userId.
   */
  private async dispatch(
    route: string,
    method: string,
    params: Record<string, string | undefined>,
    authorization?: string,
  ): Promise<string | null> {
    const userId = await this.identity(authorization);
    const coreError =
      authorization && !userId
        ? { code: 'rest_not_logged_in', message: 'Invalid credentials.' }
        : null;
    const authResult = await this.hooks.applyFilters('rest.auth_errors', {
      error: coreError,
      userId,
    });
    const auth = restAuthErrors(coreError, authResult);
    if (auth.pluginAdded && auth.error) {
      throw new HttpException(
        { code: auth.error.code, message: auth.error.message },
        403,
      );
    }
    const cleanParams = Object.fromEntries(
      Object.entries(params)
        .filter(([, value]) => typeof value === 'string')
        .map(([key, value]) => [key, String(value).slice(0, 300)]),
    );
    const dispatchResult = await this.hooks.applyFilters('rest.before_dispatch', {
      route,
      method,
      params: cleanParams,
    });
    const verdict = restBeforeDispatch(dispatchResult);
    if (!verdict.ok) {
      throw new HttpException(
        { code: verdict.code, message: verdict.message },
        verdict.status,
      );
    }
    return userId;
  }

  /** Authenticated library viewer, capabilities read from the DB (never the JWT role claim). */
  private async viewer(userId: string | null): Promise<ContentViewer | null> {
    if (!userId) return null;
    if (!(await this.caps.allowsAny(userId, ['edit_posts', 'edit_pages']))) return null;
    const [editOthers, editPages] = await Promise.all([
      this.caps.allows(userId, 'edit_others_posts'),
      this.caps.allows(userId, 'edit_pages'),
    ]);
    return { userId, editOthers, editPages };
  }

  private async canUpload(authorization?: string) {
    const userId = await this.identity(authorization);
    return Boolean(userId && (await this.caps.allows(userId, 'upload_files')));
  }

  private async identity(authorization?: string): Promise<string | null> {
    if (!authorization?.toLowerCase().startsWith('bearer ')) return null;
    const token = authorization.slice(7).trim();
    if (token.startsWith('opk_')) {
      const user = await this.keys.authenticate(authorization);
      return user && scopeAllows(user.scopes, 'GET', '/api/content') ? user.sub : null;
    }
    const payload = await validateSessionToken({ jwt: this.jwt, db: this.db }, token);
    return payload?.sub ?? null;
  }
}
