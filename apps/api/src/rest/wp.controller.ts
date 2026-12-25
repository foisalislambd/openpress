import { Controller, Get, Headers, Param, Query, Req } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { ApiKeyService } from '../auth/api-key.service';
import { scopeAllows } from '../cms/publishing';
import { ACCESS_COOKIE, readCookie } from '../auth/session-cookie';
import { DbService } from '../db/db.service';
import { WpService } from './wp.service';
import { CapabilitiesService } from '../auth/capabilities.service';
import { validateSessionToken } from '../auth/session-token';
import { ContentViewer } from '../content/content-access';

@Controller('wp/v2')
export class WpController {
  constructor(
    private wp: WpService,
    private jwt: JwtService,
    private keys: ApiKeyService,
    private db: DbService,
    private caps: CapabilitiesService,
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
    const viewer = await this.viewer(authorization);
    return this.wp
      .posts({ page, per_page: perPage, search, status }, embed != null, !viewer, viewer ?? undefined)
      .then((result) => result.items);
  }

  @Get('posts/:id')
  post(@Param('id') id: string, @Query('_embed') embed?: string) {
    return this.wp.one(id, embed != null);
  }

  @Get('pages')
  pages(@Query('page') page?: string, @Query('per_page') perPage?: string, @Query('search') search?: string, @Query('_embed') embed?: string) {
    return this.wp.pages({ page, per_page: perPage, search }, embed != null);
  }

  @Get('pages/:id')
  page(@Param('id') id: string, @Query('_embed') embed?: string) {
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
    return this.wp.media(page, perPage, !(await this.canUpload(header)));
  }

  @Get('categories')
  categories() {
    return this.wp.categories();
  }

  @Get('tags')
  tags() {
    return this.wp.tags();
  }

  @Get('comments')
  comments(@Query('post') post?: string) {
    return this.wp.comments(post);
  }

  @Get('users')
  users() {
    return this.wp.users();
  }

  @Get()
  index(@Req() req: Request) {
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

  /** Authenticated library viewer, capabilities read from the DB (never the JWT role claim). */
  private async viewer(authorization?: string): Promise<ContentViewer | null> {
    const userId = await this.identity(authorization);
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
