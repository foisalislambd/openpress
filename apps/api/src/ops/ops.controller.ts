import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import type { Request, Response } from 'express';
import { SecurityService } from '../auth/security.service';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { JwtPayload } from '../auth/jwt.strategy';
import { BackupService } from './backup.service';
import { parseBackup, summarizeBackup } from './backup-format';
import { OpsService } from './ops.service';

class StepUpDto {
  @IsOptional() @IsString() @MaxLength(500) currentPassword?: string;
  @IsOptional() @IsString() @MaxLength(20) code?: string;
}

class ExportDto extends StepUpDto {
  @IsOptional() @IsIn(['json', 'zip']) format?: 'json' | 'zip';
}

class RestoreDto extends StepUpDto {
  @IsOptional() @IsString() @MaxLength(100) backupId?: string;
  @IsOptional() backup?: unknown;
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsString() @MaxLength(50) confirm?: string;
}

class MaintenanceDto {
  @IsBoolean() enabled!: boolean;
  @IsOptional() @IsString() @MaxLength(500) message?: string;
  @IsOptional() @IsInt() @Min(60) @Max(86400) retryAfterSeconds?: number;
}

class BackupSettingsDto {
  @IsOptional() @IsIn(['off', 'daily', 'weekly']) schedule?: string;
  @IsOptional() @IsInt() @Min(1) @Max(100) retention?: number;
}

class UpdateSettingsDto {
  @IsOptional() @IsBoolean() autoUpdateCore?: boolean;
  @IsOptional() @IsBoolean() autoUpdatePlugins?: boolean;
  @IsOptional() @IsBoolean() autoUpdateThemes?: boolean;
  @IsOptional() @IsString() @MaxLength(500) feedUrl?: string;
}

const admin = [JwtAuthGuard, CapabilitiesGuard] as const;

@Controller('ops')
export class OpsController {
  constructor(
    private ops: OpsService,
    private backups: BackupService,
    private security: SecurityService,
  ) {}

  /** Public status (web middleware + visitors); bypass flag for admins. */
  @SkipThrottle()
  @Get('maintenance')
  async maintenanceStatus(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const state = await this.ops.maintenance();
    if (state.enabled) res.setHeader('Retry-After', String(state.retryAfterSeconds));
    const bypass = state.enabled ? await this.ops.maintenanceBypass(req) : false;
    return { ...state, bypass };
  }

  @Post('maintenance')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  async setMaintenance(@Body() dto: MaintenanceDto, @CurrentUser() user: JwtPayload) {
    return this.ops.setMaintenance(dto, user.sub);
  }

  @Get('updates')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  updates(@Query('force') force?: string) {
    return this.ops.updates(force === '1' || force === 'true');
  }

  @Post('updates/settings')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  updateSettings(@Body() dto: UpdateSettingsDto, @CurrentUser() user: JwtPayload) {
    return this.ops.setUpdateSettings(dto, user.sub);
  }

  @Get('health/checks')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  healthChecks() {
    return this.ops.healthChecks();
  }

  @Get('health/info')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  healthInfo() {
    return this.ops.debugInfo();
  }

  @Post('cache/flush')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  flushCache() {
    return this.ops.flushCache();
  }

  @Get('backup')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  listBackups() {
    return this.backups.listStored();
  }

  @Get('backup/settings')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  backupSettingsState() {
    return this.ops.backupSettings();
  }

  @Post('backup/settings')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  backupSettings(@Body() dto: BackupSettingsDto, @CurrentUser() user: JwtPayload) {
    return this.ops.setBackupSettings(dto, user.sub);
  }

  /** Create a stored backup now (no download). */
  @Post('backup')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  async createBackup(@Body() dto: StepUpDto, @CurrentUser() user: JwtPayload) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    return this.backups.createStored('manual', user.sub);
  }

  /** Download a fresh full-site backup. Step-up: it contains password hashes. */
  @Post('backup/export')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  async exportBackup(
    @Body() dto: ExportDto,
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
  ) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    if (dto?.format === 'zip') {
      const { filename, buffer } = await this.backups.exportZip();
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
      return;
    }
    const doc = await this.backups.exportDocument();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="openpress-backup-${doc.createdAt.slice(0, 10)}.json"`,
    );
    res.send(JSON.stringify(doc, null, 2));
  }

  /** Download a stored backup. Step-up for the same reason. */
  @Post('backup/:id/download')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  async downloadStored(
    @Param('id') id: string,
    @Body() dto: StepUpDto,
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
  ) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    const doc = await this.backups.readStored(id);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="openpress-backup-${doc.createdAt.slice(0, 10)}.json"`,
    );
    res.send(JSON.stringify(doc, null, 2));
  }

  @Delete('backup/:id')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  deleteStored(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.backups.deleteStored(id, user.sub);
  }

  /**
   * Restore from a stored backup id or an uploaded document.
   * dryRun=true returns the summary only; a real restore needs step-up
   * plus confirm="RESTORE" and takes a pre-restore snapshot first.
   */
  @Post('backup/restore')
  @UseGuards(...admin)
  @RequireCaps('manage_options')
  async restore(@Body() dto: RestoreDto, @CurrentUser() user: JwtPayload) {
    const doc = dto?.backupId
      ? await this.backups.readStored(dto.backupId)
      : dto?.backup
        ? parseBackup(dto.backup)
        : null;
    if (!doc) throw new BadRequestException('Provide backupId or an uploaded backup document');
    if (dto.dryRun) return { dryRun: true, summary: summarizeBackup(doc) };
    await this.security.assertStepUp(user.sub, dto ?? {});
    return this.backups.restore(doc, { dryRun: false, confirm: dto.confirm, actorId: user.sub });
  }
}
