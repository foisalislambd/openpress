import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsBoolean, IsObject, IsOptional } from 'class-validator';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { JwtPayload } from '../auth/jwt.strategy';
import { FieldMapping } from '../feeds/emdash';
import { ImportOptions, ToolsService } from './tools.service';

class EmDashDto {
  @IsObject()
  document!: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  mapping?: FieldMapping;
}

/**
 * Multipart form fields arrive as strings; only the literal "true" opts in.
 * Menus, redirects, and author creation are off unless explicitly enabled.
 */
class WxrImportDto {
  @IsOptional()
  includeMenus?: string | boolean;

  @IsOptional()
  includeRedirects?: string | boolean;

  @IsOptional()
  createAuthors?: string | boolean;
}

class ImportOptionsDto {
  @IsOptional()
  @IsBoolean()
  includeMenus?: boolean;

  @IsOptional()
  @IsBoolean()
  includeRedirects?: boolean;

  @IsOptional()
  @IsBoolean()
  createAuthors?: boolean;
}

function toImportOptions(dto: WxrImportDto | ImportOptionsDto | undefined): ImportOptions {
  const on = (value: string | boolean | undefined) => value === true || value === 'true';
  return {
    includeMenus: on(dto?.includeMenus),
    includeRedirects: on(dto?.includeRedirects),
    createAuthors: on(dto?.createAuthors),
  };
}

/**
 * Import/export is an administrator operation: it can overwrite content,
 * create accounts, and plant redirects, so it requires manage_options
 * (there is no dedicated import capability).
 */
@Controller('tools')
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
@RequireCaps('manage_options')
export class ToolsController {
  constructor(private tools: ToolsService) {}

  @Get('export/personal-data')
  exportPersonalData(@Query('email') email?: string) {
    return this.tools.exportPersonalData(email ?? '');
  }

  @Get('export/wxr')
  @Header('Content-Type', 'application/xml; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="openpress-export.xml"')
  exportWxr() {
    return this.tools.exportWxr();
  }

  @Post('import/wxr')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  importWxr(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: WxrImportDto,
    @CurrentUser() user: JwtPayload,
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('Upload a WXR .xml file');
    return this.tools.importWxr(file.buffer.toString('utf8'), user, toImportOptions(dto));
  }

  @Post('import/emdash/preview')
  previewEmDash(@Body() dto: EmDashDto) {
    return this.tools.previewEmDash(dto.document, dto.mapping);
  }

  @Post('import/emdash')
  importEmDash(@Body() dto: EmDashDto, @CurrentUser() user: JwtPayload) {
    return this.tools.importEmDash(dto.document, dto.mapping, user);
  }

  @Get('imports/:id')
  job(@Param('id') id: string) {
    return this.tools.job(id);
  }
}
