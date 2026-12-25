import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsArray, IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireAnyCap } from '../auth/capabilities.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { SiteEditorService } from './site-editor.service';

class SaveTemplateDto {
  @IsOptional()
  @IsString()
  @MaxLength(300_000)
  html?: string;

  @IsOptional()
  @IsArray()
  blocks?: unknown[];
}

/**
 * Site editor API. Editing templates/parts needs edit_theme_options (the
 * WP edit_theme_options equivalent; editors hold it) or manage_options.
 * The resolved endpoint is public: it serves the same sanitized template
 * markup/blocks that public pages render.
 */
@Controller('themes/site-editor')
export class SiteEditorController {
  constructor(private siteEditor: SiteEditorService) {}

  @Get()
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  list(@Query('theme') theme?: string) {
    return this.siteEditor.list(theme || undefined);
  }

  @Get('template')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  get(
    @Query('theme') theme?: string,
    @Query('kind') kind?: string,
    @Query('name') name?: string,
  ) {
    return this.siteEditor.get(theme || undefined, kind, name);
  }

  @Put('template')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  save(
    @Body() body: SaveTemplateDto,
    @CurrentUser() user: JwtPayload,
    @Query('theme') theme?: string,
    @Query('kind') kind?: string,
    @Query('name') name?: string,
  ) {
    return this.siteEditor.save(theme || undefined, kind, name, body ?? {}, user.sub);
  }

  @Delete('template')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  revert(
    @Query('theme') theme?: string,
    @Query('kind') kind?: string,
    @Query('name') name?: string,
  ) {
    return this.siteEditor.revert(theme || undefined, kind, name);
  }

  @Post('template/revisions/:revisionId/restore')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  restore(
    @Param('revisionId') revisionId: string,
    @CurrentUser() user: JwtPayload,
    @Query('theme') theme?: string,
    @Query('kind') kind?: string,
    @Query('name') name?: string,
  ) {
    return this.siteEditor.restoreRevision(theme || undefined, kind, name, revisionId, user.sub);
  }

  /** Public: resolved overrides for the web renderer. */
  @Get('resolved')
  resolved(@Query('theme') theme?: string) {
    return this.siteEditor.resolved(theme || undefined);
  }

  /**
   * Inactive-theme live preview gate: the web middleware forwards the
   * admin session cookie here when ?theme= is present; only a signed-in
   * user with theme-editing capability may preview an inactive theme.
   */
  @Get('preview-check')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  previewCheck(@Query('theme') theme: string | undefined, @CurrentUser() user: JwtPayload) {
    return this.siteEditor.previewCheck(theme || undefined, user.sub);
  }

  /** Explicit exit from an inactive-theme preview session. */
  @Post('preview-stop')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireAnyCap('edit_theme_options', 'manage_options')
  previewStop(@Query('theme') theme: string | undefined, @CurrentUser() user: JwtPayload) {
    return this.siteEditor.previewStop(theme || undefined, user.sub);
  }
}
