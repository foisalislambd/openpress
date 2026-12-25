import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync } from 'fs';
import { diskStorage } from 'multer';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { DesignService } from './design.service';
import { FONT_MAX_BYTES, FontsService } from './fonts.service';

const uploadDir = process.env.UPLOAD_DIR ?? 'uploads';

const fontUpload = FileInterceptor('file', {
  storage: diskStorage({
    destination: (_req, _file, cb) => {
      if (!existsSync(uploadDir)) mkdirSync(uploadDir, { recursive: true });
      cb(null, uploadDir);
    },
    filename: (_req, _file, cb) => cb(null, `${randomBytes(16).toString('hex')}.bin`),
  }),
  limits: { fileSize: FONT_MAX_BYTES, files: 1 },
});

@Controller('design')
export class DesignController {
  constructor(private design: DesignService) {}

  /** Public: every page needs the resolved design + stylesheet. */
  @Get()
  resolved() {
    return this.design.resolved();
  }
}

@Controller('fonts')
export class FontsController {
  constructor(private fonts: FontsService) {}

  @Get()
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('edit_theme_options')
  list() {
    return this.fonts.list();
  }

  @Post()
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('edit_theme_options')
  @UseInterceptors(fontUpload)
  upload(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { family?: string; weight?: string; style?: string },
  ) {
    return this.fonts.add(file.path, {
      family: body?.family,
      weight: body?.weight,
      style: body?.style,
    });
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('edit_theme_options')
  remove(@Param('id') id: string) {
    return this.fonts.remove(id);
  }

  /**
   * Public font file. Immutable caching (random filename), nosniff, and
   * CORS-open because @font-face loads cross-origin when the web app and
   * API are on different origins; fonts are public assets by design.
   */
  @Get(':id/file')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Access-Control-Allow-Origin', '*')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  async file(@Param('id') id: string, @Res() res: Response) {
    const { bytes, mime } = await this.fonts.file(id);
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', String(bytes.length));
    res.send(bytes);
  }
}
