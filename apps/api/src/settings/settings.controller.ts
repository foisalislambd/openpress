import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Allow, IsString } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { SettingsService } from './settings.service';
import { ChangesetsService } from './changesets.service';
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
  constructor(
    private settings: SettingsService,
    private changesets: ChangesetsService,
  ) {}

  // Public and read on every page render, so it is not on the credential throttle.
  @SkipThrottle()
  @Get()
  getAll() {
    return this.settings.getPublic();
  }

  // Authenticated full settings (incl. private keys like adminEmail and
  // the 2FA policy) for the admin settings screens; the public GET
  // above strips those keys.
  @Get('admin')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_options')
  getAdmin() {
    return this.settings.getAll();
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

  // Customizer changesets: save a bundle, publish now or schedule it.
  // Capability is enforced in the service (customize OR the legacy
  // edit_theme_options, so pre-expansion custom roles keep working).
  @Get('changesets')
  @UseGuards(JwtAuthGuard)
  listChangesets(@CurrentUser() user: JwtPayload) {
    return this.changesets.list(user.sub);
  }

  @Post('changesets')
  @UseGuards(JwtAuthGuard)
  createChangeset(
    @Body() body: { title?: string; changes?: unknown; scheduledAt?: string | null },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.changesets.create(user.sub, {
      title: body?.title,
      changes: body?.changes,
      scheduledAt: body?.scheduledAt ?? null,
    });
  }

  @Post('changesets/:id/schedule')
  @UseGuards(JwtAuthGuard)
  scheduleChangeset(
    @Param('id') id: string,
    @Body() body: { scheduledAt?: string },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.changesets.schedule(user.sub, id, String(body?.scheduledAt ?? ''));
  }

  @Post('changesets/:id/publish')
  @UseGuards(JwtAuthGuard)
  publishChangeset(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.changesets.publishNow(user.sub, id);
  }

  @Delete('changesets/:id')
  @UseGuards(JwtAuthGuard)
  cancelChangeset(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.changesets.cancel(user.sub, id);
  }
}
