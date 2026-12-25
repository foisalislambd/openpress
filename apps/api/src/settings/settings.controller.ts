import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Allow, IsString } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { SettingsService } from './settings.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';

class OptionDto {
  @IsString()
  key!: string;

  @Allow()
  value!: unknown;
}

@Controller('settings')
export class SettingsController {
  constructor(private settings: SettingsService) {}

  // Public and read on every page render, so it is not on the credential throttle.
  @SkipThrottle()
  @Get()
  getAll() {
    return this.settings.getPublic();
  }

  @Get('registry')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  registry() {
    return this.settings.definitions();
  }

  @Put('option')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  setOption(@Body() dto: OptionDto, @CurrentUser() user: JwtPayload) {
    return this.settings.setRegistered(dto.key, dto.value, user.sub);
  }

  @Get('theme-files')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('edit_theme_options')
  themeFiles() {
    return this.settings.themeFiles();
  }

  @Put('theme-files')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('edit_theme_options')
  saveThemeFile(@Body() body: { name?: string; source?: string }, @CurrentUser() user: JwtPayload) {
    return this.settings.saveThemeFile(String(body.name ?? ''), String(body.source ?? ''), user.sub);
  }

  @Put()
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  update(@Body() values: Record<string, unknown>, @CurrentUser() user: JwtPayload) {
    return this.settings.updateMany(values, user.sub);
  }
}
