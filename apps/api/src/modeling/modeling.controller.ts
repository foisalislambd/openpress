import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { IsArray, IsBoolean, IsObject, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireAnyCap, RequireCaps } from '../auth/capabilities.guard';
import { ModelingService } from './modeling.service';
import { CapabilitiesService } from '../auth/capabilities.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { ForbiddenException } from '@nestjs/common';
import { SettingsService } from '../settings/settings.service';
import { InstalledThemesService } from '../extensions/themes.service';

class PostTypeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  slug!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  label!: string;

  @IsOptional()
  @IsString()
  singular?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsBoolean()
  public?: boolean;

  @IsOptional()
  @IsBoolean()
  hierarchical?: boolean;

  @IsOptional()
  @IsBoolean()
  hasArchive?: boolean;

  @IsOptional()
  @IsArray()
  supports?: string[];

  @IsOptional()
  @IsObject()
  capabilities?: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(61)
  rewriteBase?: string;
}

class TaxonomyDto {
  @IsString()
  @MaxLength(200)
  slug!: string;

  @IsString()
  @MaxLength(200)
  label!: string;

  @IsOptional()
  @IsString()
  singular?: string;

  @IsOptional()
  @IsBoolean()
  hierarchical?: boolean;

  @IsOptional()
  @IsBoolean()
  public?: boolean;

  @IsOptional()
  @IsArray()
  postTypes?: string[];

  @IsOptional()
  @IsObject()
  capabilities?: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(61)
  rewriteBase?: string;
}

class TermDto {
  @IsString()
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  slug?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  parentId?: string;
}

class FieldGroupDto {
  @IsString()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsArray()
  postTypes?: string[];

  @IsOptional()
  @IsString()
  position?: string;
}

class FieldDto {
  @IsString()
  key!: string;

  @IsString()
  @MaxLength(200)
  label!: string;

  @IsString()
  type!: string;

  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;
}

class PatternDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsArray()
  content?: unknown[];

  @IsOptional()
  @IsBoolean()
  synced?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  /** String array or comma-separated string; normalized in the service. */
  @IsOptional()
  keywords?: unknown;
}

@Controller('modeling')
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
@RequireAnyCap('edit_others_posts', 'manage_options')
export class ModelingController {
  constructor(
    private modeling: ModelingService,
    private settings: SettingsService,
    private themes: InstalledThemesService,
    private caps: CapabilitiesService,
  ) {}

  /** Synced patterns render into public pages: admins only. Unsynced stay editor-level. */
  private async assertPatternWrite(user: JwtPayload, synced: boolean) {
    if (synced && !(await this.caps.allows(user.sub, 'manage_options'))) {
      throw new ForbiddenException('Only admins can change synced patterns');
    }
  }

  @Get('post-types')
  postTypes() {
    return this.modeling.listPostTypes();
  }

  @Post('post-types')
  @RequireCaps('manage_options')
  createPostType(@Body() dto: PostTypeDto) {
    return this.modeling.createPostType(dto);
  }

  @Delete('post-types/:slug')
  @RequireCaps('manage_options')
  deletePostType(@Param('slug') slug: string) {
    return this.modeling.deletePostType(slug);
  }

  @Get('taxonomies')
  taxonomies() {
    return this.modeling.listTaxonomies();
  }

  @Post('taxonomies')
  @RequireCaps('manage_options')
  createTaxonomy(@Body() dto: TaxonomyDto) {
    return this.modeling.createTaxonomy(dto);
  }

  @Delete('taxonomies/:slug')
  @RequireCaps('manage_options')
  deleteTaxonomy(@Param('slug') slug: string) {
    return this.modeling.deleteTaxonomy(slug);
  }

  @Get('taxonomies/:slug/terms')
  terms(@Param('slug') slug: string) {
    return this.modeling.listTerms(slug);
  }

  @Post('taxonomies/:slug/terms')
  createTerm(@Param('slug') slug: string, @Body() dto: TermDto) {
    return this.modeling.createTerm(slug, dto);
  }

  @Delete('terms/:id')
  deleteTerm(@Param('id') id: string) {
    return this.modeling.deleteTerm(id);
  }

  @Get('field-groups')
  fieldGroups(@Query('postType') postType?: string) {
    return this.modeling.listFieldGroups(postType);
  }

  @Post('field-groups')
  @RequireCaps('manage_options')
  createFieldGroup(@Body() dto: FieldGroupDto) {
    return this.modeling.createFieldGroup(dto);
  }

  @Post('field-groups/:id/fields')
  @RequireCaps('manage_options')
  addField(@Param('id') id: string, @Body() dto: FieldDto) {
    return this.modeling.addField(id, dto);
  }

  @Delete('field-groups/:id')
  @RequireCaps('manage_options')
  deleteFieldGroup(@Param('id') id: string) {
    return this.modeling.deleteFieldGroup(id);
  }

  @Delete('fields/:id')
  @RequireCaps('manage_options')
  deleteField(@Param('id') id: string) {
    return this.modeling.deleteField(id);
  }

  @Get('patterns')
  async patterns() {
    const stored = await this.modeling.listPatterns();
    const settings = await this.settings.getAll();
    const themeId = String(settings.activeTheme || '');
    if (!themeId || themeId === 'default') return stored;
    let manifest: {
      id: string;
      patterns?: { name: string; title: string; blocks?: unknown[]; category?: string; keywords?: string[] }[];
    };
    try {
      manifest = this.themes.resolved(themeId);
    } catch {
      return stored;
    }
    const extras = (manifest.patterns ?? []).map((pattern) => ({
      id: `theme:${manifest.id}:${pattern.name.replace(/[^a-z0-9/-]+/gi, '')}`,
      title: pattern.title,
      content: Array.isArray(pattern.blocks) ? pattern.blocks : [],
      synced: false,
      category: typeof pattern.category === 'string' ? pattern.category : '',
      keywords: Array.isArray(pattern.keywords) ? pattern.keywords : [],
      source: 'theme',
    }));
    return [...extras, ...stored];
  }

  @Post('patterns')
  async createPattern(@Body() dto: PatternDto, @CurrentUser() user: JwtPayload) {
    await this.assertPatternWrite(user, Boolean(dto.synced));
    return this.modeling.createPattern({
      title: dto.title ?? '',
      content: dto.content,
      synced: dto.synced,
      category: dto.category,
      keywords: dto.keywords,
    });
  }

  @Patch('patterns/:id')
  async updatePattern(@Param('id') id: string, @Body() dto: PatternDto, @CurrentUser() user: JwtPayload) {
    const existing = await this.modeling.getPattern(id);
    await this.assertPatternWrite(user, Boolean(dto.synced ?? existing?.synced));
    return this.modeling.updatePattern(id, dto);
  }

  @Delete('patterns/:id')
  async deletePattern(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    const existing = await this.modeling.getPattern(id);
    await this.assertPatternWrite(user, Boolean(existing?.synced));
    return this.modeling.deletePattern(id);
  }
}

/** Public custom-taxonomy archive data for /taxonomy/:taxonomy/:term. */
@Controller('taxonomy')
export class TaxonomyArchiveController {
  constructor(private modeling: ModelingService) {}

  @Get(':taxonomy/:term/archive')
  archive(
    @Param('taxonomy') taxonomy: string,
    @Param('term') term: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.modeling.termArchive(
      taxonomy,
      term,
      Number(page) || 1,
      Number(perPage) || 10,
    );
  }
}
