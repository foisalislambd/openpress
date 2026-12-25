import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  Delete,
  ExecutionContext,
  Put,
  ForbiddenException,
  Get,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { unlink } from 'fs/promises';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CapabilitiesService } from '../auth/capabilities.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { existsSync, mkdirSync } from 'fs';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { MediaService } from './media.service';

class UpdateMediaDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  alt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  caption?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  focalX?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  focalY?: number;
}

class TransformDto {
  @IsOptional()
  @IsInt()
  rotate?: number;

  @IsOptional()
  @IsIn(['horizontal', 'vertical'])
  flip?: 'horizontal' | 'vertical';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8000)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8000)
  height?: number;
}

class CropDto {
  @IsInt()
  @Min(0)
  x: number;

  @IsInt()
  @Min(0)
  y: number;

  @IsInt()
  @Min(1)
  @Max(20000)
  width: number;

  @IsInt()
  @Min(1)
  @Max(20000)
  height: number;
}

const uploadDir = process.env.UPLOAD_DIR ?? 'uploads';

const storage = diskStorage({
  destination: (_req, _file, cb) => {
    if (!existsSync(uploadDir)) mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (_req, _file, cb) => {
    // 128-bit random names: upload URLs must not be guessable.
    cb(null, `${randomBytes(16).toString('hex')}.bin`);
  },
});

/** Runs before the multer interceptor, so unauthorized uploads never touch disk. */
@Injectable()
export class UploadFilesGuard implements CanActivate {
  constructor(private caps: CapabilitiesService) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{ user?: JwtPayload }>();
    if (!req.user || !(await this.caps.allows(req.user.sub, 'upload_files'))) {
      throw new ForbiddenException('You cannot upload files');
    }
    return true;
  }
}

@Controller('media')
@UseGuards(JwtAuthGuard)
export class MediaController {
  constructor(
    private media: MediaService,
    private caps: CapabilitiesService,
  ) {}

  private async assertUpload(user: JwtPayload) {
    if (!(await this.caps.allows(user.sub, 'upload_files'))) {
      throw new ForbiddenException('You cannot access the media library');
    }
  }

  private async actor(user: JwtPayload) {
    await this.assertUpload(user);
    return {
      userId: user.sub,
      editOthers: await this.caps.allowsAny(user.sub, ['edit_others_posts', 'manage_options']),
    };
  }

  @Get()
  async findAll(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('search') search?: string,
    @Query('month') month?: string,
    @Query('mime') mime?: string,
    @Query('author') author?: string,
    @CurrentUser() user?: JwtPayload,
  ) {
    if (!user) throw new ForbiddenException('You cannot access the media library');
    await this.assertUpload(user);
    return this.media.findAll({
      page,
      perPage,
      search,
      month,
      mime,
      authorId: author === 'me' ? user?.sub : undefined,
      viewerId: user?.sub,
    });
  }

  @Post('bulk-delete')
  async bulkDelete(@Body() body: { ids?: string[] }, @CurrentUser() user: JwtPayload) {
    return this.media.removeMany(Array.isArray(body.ids) ? body.ids.slice(0, 100) : [], await this.actor(user));
  }

  @Post('upload')
  @UseGuards(UploadFilesGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      storage,
      limits: { fileSize: 25 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowed = [
          'image/jpeg',
          'image/png',
          'image/gif',
          'image/webp',
          'image/avif',
          'video/mp4',
          'video/webm',
          'audio/mpeg',
          'application/pdf',
        ];
        if (allowed.includes(file.mimetype)) cb(null, true);
        else cb(new BadRequestException(`File type ${file.mimetype} is not allowed`), false);
      },
    }),
  )
  async upload(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Body('alt') alt?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    try {
      return await this.media.create(file, user.sub, typeof alt === 'string' ? alt.slice(0, 500) : undefined);
    } catch (error) {
      await unlink(file.path).catch(() => undefined);
      throw error;
    }
  }

  @Get(':id/terms')
  async terms(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    await this.assertUpload(user);
    return this.media.terms(id);
  }

  @Put(':id/terms')
  async setTerms(@Param('id') id: string, @Body() body: { termIds?: string[] }, @CurrentUser() user: JwtPayload) {
    return this.media.setTerms(id, Array.isArray(body.termIds) ? body.termIds : [], await this.actor(user));
  }

  @Get(':id')
  async one(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    await this.assertUpload(user);
    return this.media.findOne(id);
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateMediaDto, @CurrentUser() user: JwtPayload) {
    return this.media.update(id, dto, await this.actor(user));
  }

  @Post(':id/transform')
  async transform(@Param('id') id: string, @Body() dto: TransformDto, @CurrentUser() user: JwtPayload) {
    return this.media.transform(id, dto, await this.actor(user));
  }

  @Post(':id/regenerate')
  async regenerate(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.media.regenerate(id, await this.actor(user));
  }

  @Post(':id/crop')
  async crop(@Param('id') id: string, @Body() dto: CropDto, @CurrentUser() user: JwtPayload) {
    return this.media.crop(id, dto, await this.actor(user));
  }

  @Delete(':id')
  async remove(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.media.remove(id, await this.actor(user));
  }
}
