import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ObjectCacheService } from './object-cache.service';
import { P10Service } from './p10.service';

const Admin = () => UseGuards(JwtAuthGuard, CapabilitiesGuard);

@Controller()
export class P10Controller {
  constructor(
    private p10: P10Service,
    private cache: ObjectCacheService,
  ) {}

  // Install wizard (public until installed; setup() refuses afterwards)
  @Get('setup/status')
  setupStatus() {
    return this.p10.setupStatus();
  }

  @Post('setup')
  setup(@Body() body: Record<string, unknown>) {
    return this.p10.setup(body as never);
  }

  // Admin i18n catalog (builtin + package languages/*.json + DB strings)
  @Get('i18n/admin-catalog')
  @Admin()
  @RequireCaps('read')
  adminCatalog(@Query('locale') locale?: string) {
    return this.p10.adminCatalog(locale);
  }

  // Recovery mode
  @Get('recovery')
  @Admin()
  @RequireCaps('activate_plugins')
  recovery() {
    return this.p10.recoveryStatus();
  }

  @Post('recovery/pause')
  @Admin()
  @RequireCaps('activate_plugins')
  pause(@Body() body: { pluginId?: string; reason?: string }) {
    return this.p10.pausePlugin(String(body.pluginId ?? ''), body.reason);
  }

  @Post('recovery/resume')
  @Admin()
  @RequireCaps('activate_plugins')
  resume(@Body() body: { pluginId?: string }) {
    return this.p10.resumePlugin(String(body.pluginId ?? ''));
  }

  @Post('recovery/safe-mode')
  @Admin()
  @RequireCaps('activate_plugins')
  safeMode(@Body() body: { enabled?: boolean }) {
    return this.p10.setSafeMode(body.enabled === true);
  }

  @Post('recovery/send-link')
  @Admin()
  @RequireCaps('activate_plugins')
  sendLink() {
    return this.p10.sendRecoveryLink();
  }

  /** Public: the emailed token is the credential (single-use, hashed). */
  @Post('recovery/redeem')
  redeem(@Body() body: { token?: string }) {
    return this.p10.redeemRecoveryToken(String(body.token ?? ''));
  }

  // Privacy requests
  @Post('privacy/requests')
  createRequest(@Body() body: { email?: string; kind?: string }) {
    return this.p10.createPrivacyRequest(String(body.email ?? ''), String(body.kind ?? 'EXPORT'));
  }

  @Post('privacy/confirm')
  confirm(@Body() body: { token?: string }) {
    return this.p10.confirmPrivacyRequest(String(body.token ?? ''));
  }

  @Get('privacy/requests')
  @Admin()
  @RequireCaps('manage_options')
  listRequests() {
    return this.p10.listPrivacyRequests();
  }

  @Get('privacy/registries')
  @Admin()
  @RequireCaps('manage_options')
  registries() {
    return this.p10.privacyRegistries();
  }

  @Post('privacy/requests/:id/complete')
  @Admin()
  @RequireCaps('manage_options')
  complete(@Param('id') id: string) {
    return this.p10.completePrivacyRequest(id);
  }

  @Post('privacy/requests/:id/reject')
  @Admin()
  @RequireCaps('manage_options')
  reject(@Param('id') id: string) {
    return this.p10.rejectPrivacyRequest(id);
  }

  @Get('privacy/policy')
  @Admin()
  @RequireCaps('manage_options')
  policy() {
    return this.p10.privacyPolicy();
  }

  @Post('privacy/retention/run')
  @Admin()
  @RequireCaps('manage_options')
  retention() {
    return this.p10.runRetention();
  }

  // Email settings / test / log
  @Get('email/settings')
  @Admin()
  @RequireCaps('manage_options')
  emailSettings() {
    return this.p10.emailSettings();
  }

  @Put('email/settings')
  @Admin()
  @RequireCaps('manage_options')
  updateEmail(@Body() body: Record<string, unknown>) {
    return this.p10.updateEmailSettings(body);
  }

  @Post('email/test')
  @Admin()
  @RequireCaps('manage_options')
  testEmail(@Body() body: { to?: string }) {
    return this.p10.testEmail(body.to);
  }

  @Get('email/log')
  @Admin()
  @RequireCaps('manage_options')
  mailLog(@Query('limit') limit?: string) {
    return this.p10.mailLog(Number(limit) || 50);
  }

  // Debug mode + object cache
  @Get('debug')
  @Admin()
  @RequireCaps('manage_options')
  debug() {
    return this.p10.debugStatus();
  }

  @Post('debug')
  @Admin()
  @RequireCaps('manage_options')
  setDebug(@Body() body: { enabled?: boolean }) {
    return this.p10.setDebugMode(body.enabled === true);
  }

  @Post('cache/flush')
  @Admin()
  @RequireCaps('manage_options')
  flushCache(@Body() body: { group?: string }) {
    return this.cache.flush(body.group ? String(body.group).slice(0, 60) : undefined);
  }
}
