import {
  All,
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createReadStream, existsSync, lstatSync } from 'fs';
import { normalize, resolve, sep } from 'path';
import { Request, Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { ExtensionRegistry } from './extension-registry';
import { validateAdminFieldValues } from './admin-fields';
import { PluginsService } from './plugins.service';
import { WidgetsService } from '../widgets/widgets.service';
import { InstalledThemesService } from './themes.service';
import { DirectoryService } from './directory.service';
import { HooksService } from '../hooks/hooks.service';
import { CORE_HOOKS } from '../hooks/hook-catalog';
import { sanitizeFooterHtml, sanitizeHeadHtml } from './head-html';
import '../blocks/block-document';
import { serverBlockNames } from '../blocks/render-types';
import { isRtlLocale } from '../cms/publishing';
import {
  CORE_BLOCK_CATEGORIES,
  intersectAllowedBlockTypes,
  validateBlockCategories,
  validateBlockTypeArgs,
  validateClassList,
  validateLanguageAttributes,
  validatePlainLines,
} from '../blocks/render-hooks';
import { isolatedAppCsp } from './isolated-app';
import { ACCESS_COOKIE, readCookie } from '../auth/session-cookie';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { CapabilitiesService } from '../auth/capabilities.service';
import { DbService } from '../db/db.service';
import { validateSessionToken } from '../auth/session-token';
import { currentSiteId } from '../sites/site-context';

const zipUpload = FileInterceptor('file', {
  storage: memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

@Controller('plugins')
export class PluginsController {
  constructor(
    private plugins: PluginsService,
    private registry: ExtensionRegistry,
    private widgets: WidgetsService,
    private hooks: HooksService,
    private jwt: JwtService,
    private db: DbService,
    private capabilities: CapabilitiesService,
    private directory: DirectoryService,
  ) {}

  @Get()
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  list() {
    return this.plugins.list();
  }

  @Get('directory')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  browseDirectory(
    @Query('kind') kind?: string,
    @Query('q') q?: string,
    @Query('tag') tag?: string,
    @Query('force') force?: string,
  ) {
    return this.directory.browse({ kind, q, tag, force: force === '1' });
  }

  @Get('directory/settings')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network_options')
  directorySettings() {
    return this.directory.settings();
  }

  @Put('directory/settings')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network_options')
  saveDirectorySettings(@Body() body: { registryUrl?: string }, @CurrentUser() user: JwtPayload) {
    return this.directory.saveSettings(body ?? {}, user.sub);
  }

  /** Download + stage a registry package; commit stays a human action. */
  @Post('directory/stage')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  stageFromDirectory(
    @Body() body: { kind?: string; id?: string },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.directory.stageFromRegistry(body ?? {}, {
      userId: user.sub,
      siteId: currentSiteId(),
    });
  }

  @Get('matrix')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network')
  async pluginMatrix() {
    return { rows: await this.plugins.activationMatrix() };
  }

  @Put('matrix/:id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network')
  setPluginMatrix(
    @Param('id') id: string,
    @Body() body: { siteId?: string; enabled?: boolean },
  ) {
    const enabled = body?.enabled === true;
    if (!body?.siteId || body.siteId === '*') return this.plugins.setNetworkEnabled(id, enabled);
    return this.plugins.setSiteEnabled(body.siteId, id, enabled);
  }

  @Get('hooks')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  hooksView() {
    const report = this.plugins.hookReport();
    const listeners = new Map<string, { pluginId: string; kind: string; priority: number }[]>();
    for (const plugin of report.plugins) {
      for (const registration of plugin.registrations) {
        if (!registration.hook) continue;
        const list = listeners.get(registration.hook) ?? [];
        list.push({ pluginId: plugin.id, kind: registration.kind, priority: registration.priority });
        listeners.set(registration.hook, list);
      }
    }
    const catalog = CORE_HOOKS.map((hook) => ({
      ...hook,
      listeners: listeners.get(hook.name) ?? [],
    }));
    const extra = [...listeners.keys()]
      .filter((name) => !CORE_HOOKS.some((hook) => hook.name === name))
      .map((name) => ({
        name,
        kind: (listeners.get(name)?.[0]?.kind === 'filter' ? 'filter' : 'action') as 'action' | 'filter',
        summary: 'Registered by a plugin',
        listeners: listeners.get(name) ?? [],
      }));
    return { hooks: [...catalog, ...extra], plugins: report.plugins };
  }

  @Get('registry')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  async registryView() {
    // assets.enqueue_admin fires before the admin asset list is read, so
    // a handler that enqueues during the action is reflected below.
    await this.hooks.doAction('assets.enqueue_admin', { screen: 'registry' });
    const editor = await this.editorBlockData('admin');
    const assets = this.registry.assetsForSite();
    const assetTags = this.registry.assetTagsForSite();
    return {
      menus: this.registry.adminPages(),
      blocks: editor.blocks,
      allowedBlockTypes: editor.allowedBlockTypes,
      blockCategories: editor.blockCategories,
      assets,
      assetHeadHtml: assetTags.head,
      assetFooterHtml: assetTags.footer,
      widgets: this.registry.widgetTypes(),
      metaBoxes: this.registry.listMetaBoxes(),
      notices: this.registry.listNotices(),
      dashboard: this.registry.dashboardWidgets(),
    };
  }

  /**
   * Editor block data with allowed_block_types / block_categories /
   * block_type.args applied. Allowed types are intersected with what
   * core + installed plugins provide (restrict-only); in the public/
   * editor chrome the plugin block list is pruned to the allowed set,
   * while the admin registry keeps showing every registered block.
   */
  private async editorBlockData(context: 'public' | 'editor' | 'admin') {
    const pluginBlocks = this.registry.blocksForEditor();
    const known = [
      ...serverBlockNames(),
      ...pluginBlocks.map((block) => block.name),
      'pattern',
    ];
    const allowedRaw = await this.hooks.applyFilters('allowed_block_types', known, {
      context,
    });
    const allowedBlockTypes = intersectAllowedBlockTypes(allowedRaw, known);
    const categoriesRaw = await this.hooks.applyFilters('block_categories', CORE_BLOCK_CATEGORIES.map((row) => ({ ...row })), { context });
    const blockCategories = validateBlockCategories(categoriesRaw);
    const allowed = new Set(allowedBlockTypes);
    const visible =
      context === 'admin'
        ? pluginBlocks
        : pluginBlocks.filter((block) => allowed.has(block.name));
    const blocks: typeof pluginBlocks = [];
    for (const block of visible) {
      const args = validateBlockTypeArgs(
        await this.hooks.applyFilters('block_type.args', {
            title: block.title,
            description: block.description,
            attributes: block.attributes,
          },
          { name: block.name, pluginId: block.pluginId, context },
        ),
        {
          title: block.title,
          description: block.description,
          attributes: block.attributes,
        },
      );
      blocks.push({ ...block, ...args });
    }
    return { blocks, allowedBlockTypes, blockCategories };
  }

  /** Site language for language_attributes (site option overlay wins). */
  private async siteLanguage(): Promise<string> {
    try {
      const rows = await this.db.query<{ value: unknown }>(
        `SELECT value FROM site_options WHERE key = 'siteLanguage' AND "siteId" = $1
         UNION ALL
         SELECT value FROM settings WHERE key = 'siteLanguage'
           AND NOT EXISTS (
             SELECT 1 FROM site_options so
             WHERE so.key = 'siteLanguage' AND so."siteId" = $1
           )
         LIMIT 1`,
        [currentSiteId()],
      );
      const value = rows[0]?.value;
      if (typeof value === 'string' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value)) {
        return value;
      }
    } catch {
      // Settings tables unavailable (fresh install): fall through to 'en'.
    }
    return 'en';
  }

  @Get('chrome')
  async chrome(@Query('context') contextParam?: string) {
    // The block editor fetches this same endpoint; ?context=editor is
    // its enqueue surface (assets.enqueue_editor), the public site gets
    // assets.enqueue. Both fire before the asset list is read.
    const context = contextParam === 'editor' ? 'editor' : 'public';
    if (context === 'editor') {
      await this.hooks.doAction('assets.enqueue_editor', { context });
    } else {
      await this.hooks.doAction('assets.enqueue', { context });
    }
    const rendered = await this.widgets.renderPublic();
    const head = await this.hooks.applyFilters('wp_head', [] as string[]);
    const footer = await this.hooks.applyFilters('wp_footer', [] as string[]);
    const bodyOpen = await this.hooks.applyFilters('wp_body_open', [] as string[], {
      context,
    });
    const defaultBodyClasses = ['openpress', context === 'editor' ? 'block-editor' : 'public'];
    const bodyClasses = validateClassList(
      await this.hooks.applyFilters('body_class', defaultBodyClasses, { context }),
      defaultBodyClasses,
    );
    const locale = await this.siteLanguage();
    const defaultLanguage = {
      lang: locale,
      dir: (isRtlLocale(locale) ? 'rtl' : 'ltr') as 'ltr' | 'rtl',
    };
    const languageAttributes = validateLanguageAttributes(
      await this.hooks.applyFilters('language_attributes', defaultLanguage, { locale }),
      defaultLanguage,
    );
    const editor = await this.editorBlockData(context);
    const assets = this.registry.assetsForSite();
    const assetTags = this.registry.assetTagsForSite();
    return {
      assets,
      headAssets: assets.filter((asset) => asset.placement === 'head'),
      footerAssets: assets.filter((asset) => asset.placement === 'footer'),
      assetHeadHtml: assetTags.head,
      assetFooterHtml: assetTags.footer,
      blocks: editor.blocks,
      allowedBlockTypes: editor.allowedBlockTypes,
      blockCategories: editor.blockCategories,
      bodyClasses,
      bodyOpen: validatePlainLines(bodyOpen),
      languageAttributes,
      widgets: rendered.widgets,
      areas: rendered.areas,
      metaBoxes: this.registry.listMetaBoxes(),
      head: sanitizeHeadHtml(head),
      footer: sanitizeFooterHtml(footer),
    };
  }

  @Get('files/:id/*file')
  file(@Param('id') id: string, @Param('file') file: string | string[], @Res() res: Response) {
    const relative = (Array.isArray(file) ? file.join('/') : file).replace(/^\/+/, '');
    if (
      !/^[a-z0-9][a-z0-9-_]{0,63}$/.test(id) ||
      !relative ||
      relative.includes('..') ||
      relative.includes('%') ||
      relative.includes('\\')
    ) {
      throw new BadRequestException('Invalid asset path');
    }
    const registered = this.registry.assetFile(id, relative);
    if (!registered) throw new NotFoundException('Asset not found');
    const root = this.plugins.assetRoot(id);
    const target = resolve(root, normalize(relative));
    // Separator-safe containment (a sibling "plugin-evil" dir must not pass
    // a bare startsWith(root) check) and no symlink following.
    if (!target.startsWith(root + sep) || !existsSync(target) || lstatSync(target).isSymbolicLink()) {
      throw new NotFoundException('Asset not found');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (registered.kind === 'style') res.type('text/css');
    else res.type('application/javascript');
    createReadStream(target).pipe(res);
  }

  @Post(':id/forms/:formId')
  async submitForm(@Param('id') id: string, @Param('formId') formId: string, @Body() body: unknown) {
    const form = this.registry.form(id, formId);
    if (!form) throw new NotFoundException('Form not found');
    const source = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    let values;
    try {
      values = validateAdminFieldValues(form.fields, source, { requireAll: true });
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid form values');
    }
    return form.submit(values);
  }

  @Get('block-editor')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('edit_posts')
  blockEditor(@Query('name') name: string | undefined, @Res() res: Response) {
    const block = this.registry.blockByName(String(name || ''));
    if (!block?.editor) throw new NotFoundException('Block editor not found');
    res.setHeader('Content-Security-Policy', isolatedAppCsp(process.env.WEB_ORIGIN));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('html').send(this.plugins.isolatedDocument(block.pluginId, block.editor));
  }

  @Get(':id/app/:slug')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  app(@Param('id') id: string, @Param('slug') slug: string, @Res() res: Response) {
    const page = this.registry.page(id, slug);
    if (!page || page.screen !== 'app' || !page.entry) throw new NotFoundException('Plugin screen not found');
    res.setHeader('Content-Security-Policy', isolatedAppCsp(process.env.WEB_ORIGIN));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('html').send(this.plugins.isolatedDocument(id, page.entry));
  }

  @All(':id/rest/*path')
  async rest(
    @Param('id') id: string,
    @Param('path') path: string | string[],
    @Query() query: Record<string, string>,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    const rawPath = Array.isArray(path) ? path.join('/') : path;
    if (rawPath.includes('%') || rawPath.includes('\\') || rawPath.split('/').includes('..')) {
      throw new BadRequestException('Invalid plugin route path');
    }
    const routePath = `/${rawPath.replace(/^\/+/, '')}`;
    const route = this.registry.matchRoute(id, req.method, routePath);
    if (!route) throw new NotFoundException('Plugin route not found');
    const session = await this.sessionUser(req);
    if ((route.auth || route.capability) && !session) {
      throw new UnauthorizedException('Sign in required');
    }
    // Handlers get the authenticated identity (never the token/session) so
    // they can do per-user authorization; capability routes are enforced
    // here in the parent, not left to plugin code.
    const user = session
      ? {
          id: session.sub,
          email: session.email,
          role: session.role,
          capabilities: await this.capabilities.list(session.sub).catch(() => [] as string[]),
        }
      : null;
    if (route.capability && !(user?.capabilities ?? []).includes(route.capability)) {
      throw new ForbiddenException(`Missing capability: ${route.capability}`);
    }
    return route.handler({ query, body, user });
  }

  /**
   * Strict access-token check via the shared auth helper: MFA tickets,
   * OAuth state tokens, refresh tokens, tokens without sub/sid, and revoked
   * sessions never count as signed in.
   */
  private async sessionUser(req: Request) {
    const header = req.header('authorization') ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    const token = bearer || readCookie(req, ACCESS_COOKIE);
    if (!token) return null;
    return validateSessionToken({ jwt: this.jwt, db: this.db }, token);
  }

  @Get(':id/collections/:name')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  records(@Param('id') id: string, @Param('name') name: string) {
    return this.plugins.records(id, name);
  }

  @Get(':id/content')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  pluginContent(@Param('id') id: string, @Query('postType') postType?: string) {
    return this.plugins.pluginContent(id, postType);
  }

  @Post(':id/content')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  createPluginContent(@Param('id') id: string, @Body() body: { title?: string; postType?: string }) {
    return this.plugins.createPluginContent(id, body);
  }

  @Get(':id/dashboard/:widgetId')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('read')
  async dashboard(@Param('id') id: string, @Param('widgetId') widgetId: string) {
    const html = await this.registry.renderDashboard(id, widgetId);
    if (html == null) throw new NotFoundException('Dashboard widget not found');
    return { html };
  }

  @Get(':id/settings/:slug')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  async settings(@Param('id') id: string, @Param('slug') slug: string) {
    const page = this.registry.page(id, slug);
    if (!page) throw new NotFoundException('Plugin page not found');
    // The bundle entry path is server-side only (see AdminPage.entry).
    const { entry: _entry, ...publicPage } = page;
    return { page: publicPage, values: await this.plugins.getSettings(id) };
  }

  @Patch(':id/settings/:slug')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  saveSettings(
    @Param('id') id: string,
    @Param('slug') slug: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.plugins.updateSettings(id, body, slug);
  }

  @Get('updates')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  updates() {
    return this.plugins.updates();
  }

  @Post('stage')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  @UseInterceptors(zipUpload)
  stage(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    return this.plugins.stage(file, { userId: user.sub, siteId: currentSiteId() });
  }

  @Post('stage/:token/commit')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  commit(@Param('token') token: string, @CurrentUser() user: JwtPayload) {
    return this.plugins.commit(token, { userId: user.sub, siteId: currentSiteId() });
  }

  @Post('upload')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  @UseInterceptors(zipUpload)
  upload(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    return this.plugins.stage(file, { userId: user.sub, siteId: currentSiteId() });
  }

  @Post(':id/rollback')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  rollback(@Param('id') id: string) {
    return this.plugins.rollback(id);
  }

  @Post('bulk')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  bulk(@Body() body: { action?: string; ids?: unknown }) {
    return this.plugins.bulk(String(body?.action ?? ''), body?.ids);
  }

  @Patch(':id/toggle')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  toggle(@Param('id') id: string) {
    return this.plugins.toggle(id);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  remove(@Param('id') id: string) {
    return this.plugins.remove(id);
  }
}

@Controller('themes')
export class InstalledThemesController {
  constructor(private themes: InstalledThemesService) {}

  // Public: the site needs to load runtime themes
  @Get('installed')
  list() {
    return this.themes.listWithMatrix();
  }

  @Get('matrix')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network')
  async themeMatrix() {
    return { rows: await this.themes.themeMatrix() };
  }

  @Put('matrix/:id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network')
  setThemeMatrix(
    @Param('id') id: string,
    @Body() body: { siteId?: string; enabled?: boolean },
  ) {
    return this.themes.setThemeEnabled(body?.siteId || '*', id, body?.enabled === true);
  }

  @Put('assign')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network')
  assignTheme(@Body() body: { siteId?: string; themeId?: string }) {
    if (!body?.siteId || !body?.themeId) throw new BadRequestException('siteId and themeId are required');
    return this.themes.assignThemeToSite(body.siteId, body.themeId);
  }

  @Get('installed/:id')
  manifest(@Param('id') id: string) {
    return this.themes.resolved(id);
  }

  @Get('installed/:id/template')
  template(@Param('id') id: string, @Query('name') name?: string) {
    return this.themes.readTemplate(id, name || 'index');
  }

  @Get('installed/:id/style.css')
  @Header('Content-Type', 'text/css')
  css(@Param('id') id: string) {
    return this.themes.customCss(id);
  }

  @Get('installed/:id/bundle.js')
  @Header('Content-Type', 'text/javascript')
  bundle(@Param('id') id: string) {
    return this.themes.bundle(id);
  }

  @Post('stage')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  @UseInterceptors(zipUpload)
  stage(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    return this.themes.stage(file, { userId: user.sub, siteId: currentSiteId() });
  }

  @Post('stage/:token/commit')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  commitStage(@Param('token') token: string, @CurrentUser() user: JwtPayload) {
    return this.themes.commit(token, { userId: user.sub, siteId: currentSiteId() });
  }

  @Delete('stage/:token')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  discardStage(@Param('token') token: string, @CurrentUser() user: JwtPayload) {
    return this.themes.discard(token, { userId: user.sub, siteId: currentSiteId() });
  }

  // Legacy direct install (no review pause); new clients use stage/commit.
  @Post('upload')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  @UseInterceptors(zipUpload)
  upload(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    return this.themes.install(file, { userId: user.sub, siteId: currentSiteId() });
  }

  @Post('installed/bulk')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  bulk(@Body() body: { action?: string; ids?: unknown }) {
    return this.themes.bulkRemove(body?.action, body?.ids);
  }

  @Delete('installed/:id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('activate_plugins')
  remove(@Param('id') id: string) {
    return this.themes.remove(id);
  }
}
