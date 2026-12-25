import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UnauthorizedException, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsEmail, IsIn, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { MediaService } from '../media/media.service';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { AuthService } from './auth.service';
import { ForgotPasswordDto, LoginDto, RefreshDto, RegisterDto, ResetPasswordDto } from './auth.dto';
import { ApiKeyService } from './api-key.service';
import { AppPasswordService } from './app-password.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { CurrentUser } from './current-user.decorator';
import { JwtPayload } from './jwt.strategy';
import { SecurityService } from './security.service';
import {
  ACCESS_COOKIE,
  OAUTH_STATE_COOKIE,
  clearOAuthStateCookie,
  clearSessionCookies,
  ensureCsrfCookie,
  readCookie,
  REFRESH_COOKIE,
  wantsCookieSession,
  writeOAuthStateCookie,
  writeSessionCookies,
} from './session-cookie';

class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  displayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  nickname?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  firstName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  lastName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  avatarUrl?: string;

  @IsOptional()
  @IsIn(['g', 'pg', 'r', 'x'])
  avatarRating?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  bio?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(256)
  password?: string;

  /** Required when password is present (or send an authenticator code). */
  @IsOptional()
  @IsString()
  @MaxLength(256)
  currentPassword?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  code?: string;
}

class EmailChangeDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  currentPassword?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  code?: string;
}

class EmailTokenDto {
  @IsString()
  @MinLength(16)
  @MaxLength(256)
  token!: string;
}

class StepUpBodyDto {
  @IsOptional()
  @IsString()
  @MaxLength(256)
  currentPassword?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  code?: string;
}

class AppPasswordDto extends StepUpBodyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

class MfaDto {
  @IsString()
  @MaxLength(4096)
  ticket!: string;

  @IsString()
  @MaxLength(16)
  code!: string;
}

class CodeDto {
  @IsString()
  @MaxLength(16)
  code!: string;
}

class ApiKeyDto extends StepUpBodyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  scopes?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

class ExchangeDto {
  @IsString()
  @MaxLength(256)
  code!: string;
}

class PasskeyDto {
  @IsObject()
  response!: RegistrationResponseJSON;
}

class PasskeyLoginOptionsDto {
  @IsOptional()
  @IsString()
  @MaxLength(254)
  email?: string;
}

const avatarUploadDir = process.env.UPLOAD_DIR ?? 'uploads';
const avatarStorage = diskStorage({
  destination: (_req, _file, cb) => {
    if (!existsSync(avatarUploadDir)) mkdirSync(avatarUploadDir, { recursive: true });
    cb(null, avatarUploadDir);
  },
  filename: (_req, _file, cb) => {
    cb(null, `${randomBytes(16).toString('hex')}.bin`);
  },
});

@Controller('auth')
export class AuthController {
  constructor(
    private auth: AuthService,
    private appPasswords: AppPasswordService,
    private apiKeys: ApiKeyService,
    private security: SecurityService,
    private media: MediaService,
  ) {}

  // Stricter limits on credential endpoints to slow brute-force attempts
  @Get('csrf')
  csrf(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return { csrfToken: ensureCsrfCookie(req, res) };
  }

  /** Public login-screen message (login_message filter). */
  @Get('login-message')
  loginMessage() {
    return this.auth.loginMessage();
  }

  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const bearer = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice('Bearer '.length).trim()
      : undefined;
    const userId = await this.auth.revokePresented([
      readCookie(req, ACCESS_COOKIE),
      readCookie(req, REFRESH_COOKIE),
      bearer,
    ]);
    clearSessionCookies(res);
    return { ok: true, redirectUrl: await this.auth.logoutRedirectUrl(userId) };
  }

  @Post('register')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  register(@Body() dto: RegisterDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, this.auth.register(dto, meta(req)));
  }

  @Post('login')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, this.auth.login(dto, meta(req)));
  }

  @Post('mfa')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  mfa(@Body() dto: MfaDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(
      req,
      res,
      this.auth.confirmMfa(dto.ticket, dto.code, (userId, code) => this.security.verifyUserCode(userId, code), meta(req)),
    );
  }

  @Post('email-verification/confirm')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  confirmEmailVerification(@Body() dto: EmailTokenDto) {
    return this.auth.confirmEmailVerification(dto.token);
  }

  @Post('email-verification/resend')
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  resendEmailVerification(@Body() dto: ForgotPasswordDto) {
    return this.auth.resendEmailVerification(dto.email);
  }

  @Post('email-change/confirm')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  confirmEmailChange(@Body() dto: EmailTokenDto) {
    return this.auth.confirmEmailChange(dto.token);
  }

  @Post('password/forgot')
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.auth.forgotPassword(dto.email);
  }

  @Post('password/reset')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.auth.resetPassword(dto.token, dto.password);
  }

  @Post('refresh')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  refresh(@Body() dto: RefreshDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = dto.refreshToken || readCookie(req, REFRESH_COOKIE);
    if (!refreshToken) throw new UnauthorizedException('Invalid refresh token');
    return this.respond(req, res, this.auth.refresh(refreshToken, meta(req)));
  }

  @Get('oauth/providers')
  providers() {
    return this.security.providers();
  }

  @Get('oauth/:provider/start')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async startOAuth(@Param('provider') provider: string, @Res({ passthrough: true }) res: Response) {
    const result = await this.security.beginOAuth(provider === 'github' ? 'github' : 'google');
    writeOAuthStateCookie(res, result.nonce);
    return { url: result.url };
  }

  /** Link a provider to the signed-in account (privileged accounts
   * must link this way; email matching never attaches to them). */
  @Post('oauth/:provider/link')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async linkOAuth(
    @Param('provider') provider: string,
    @CurrentUser() user: JwtPayload,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.security.beginOAuth(
      provider === 'github' ? 'github' : 'google',
      user.sub,
    );
    writeOAuthStateCookie(res, result.nonce);
    return { url: result.url };
  }

  @Get('oauth/:provider/callback')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async oauthCallback(
    @Param('provider') provider: string,
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const result = await this.security.finishOAuth(
      provider === 'github' ? 'github' : 'google',
      code,
      state,
      readCookie(req, OAUTH_STATE_COOKIE),
      meta(req),
    );
    clearOAuthStateCookie(res);
    res.redirect(result.redirect);
  }

  @Post('oauth/exchange')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  exchange(@Body() dto: ExchangeDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, this.security.exchangeOAuth(dto.code, meta(req)));
  }

  @Post('totp/setup')
  @UseGuards(JwtAuthGuard)
  async totpSetup(@CurrentUser() user: JwtPayload, @Body() dto: StepUpBodyDto) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    return this.security.setupTotp(user.sub, user.email);
  }

  @Post('totp/confirm')
  @UseGuards(JwtAuthGuard)
  totpConfirm(@CurrentUser() user: JwtPayload, @Body() dto: CodeDto) {
    return this.security.confirmTotp(user.sub, dto.code);
  }

  @Delete('totp')
  @UseGuards(JwtAuthGuard)
  async totpDisable(@CurrentUser() user: JwtPayload, @Body() dto: StepUpBodyDto) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    return this.security.disableTotp(user.sub);
  }

  @Get('sessions')
  @UseGuards(JwtAuthGuard)
  sessions(@CurrentUser() user: JwtPayload) {
    return this.security.listSessions(user.sub, user.sid);
  }

  @Delete('sessions/:id')
  @UseGuards(JwtAuthGuard)
  revokeSession(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.security.revokeSession(user.sub, id);
  }

  @Get('passkeys')
  @UseGuards(JwtAuthGuard)
  passkeyList(@CurrentUser() user: JwtPayload) {
    return this.security.listPasskeys(user.sub);
  }

  @Delete('passkeys/:id')
  @UseGuards(JwtAuthGuard)
  async passkeyRemove(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: StepUpBodyDto,
  ) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    return this.security.deletePasskey(user.sub, id);
  }

  @Post('passkeys/register/options')
  @UseGuards(JwtAuthGuard)
  async passkeyOptions(@CurrentUser() user: JwtPayload, @Body() dto: StepUpBodyDto) {
    await this.security.assertStepUp(user.sub, dto ?? {});
    return this.security.registrationOptions(user.sub, user.email);
  }

  @Post('passkeys/register/verify')
  @UseGuards(JwtAuthGuard)
  passkeyVerify(@CurrentUser() user: JwtPayload, @Body() body: PasskeyDto) {
    return this.security.verifyRegistration(user.sub, body.response);
  }

  @Post('passkeys/login/options')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  passkeyLoginOptions(@Body() body: PasskeyLoginOptionsDto) {
    return this.security.loginOptions(body.email);
  }

  @Post('passkeys/login/verify')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  passkeyLogin(@Body() body: PasskeyDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, this.security.verifyLogin(body.response as unknown as AuthenticationResponseJSON, meta(req)));
  }

  @Get('api-keys')
  @UseGuards(JwtAuthGuard)
  apiKeyList(@CurrentUser() user: JwtPayload) {
    return this.apiKeys.list(user.sub);
  }

  @Post('api-keys')
  @UseGuards(JwtAuthGuard)
  async apiKeyCreate(@CurrentUser() user: JwtPayload, @Body() dto: ApiKeyDto) {
    await this.security.assertStepUp(user.sub, dto);
    return this.apiKeys.create(user.sub, dto.name, dto.scopes, dto.expiresInDays);
  }

  @Delete('api-keys/:id')
  @UseGuards(JwtAuthGuard)
  apiKeyRemove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.apiKeys.remove(user.sub, id);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: { sub: string }) {
    return this.auth.me(user.sub);
  }

  @Patch('profile')
  @UseGuards(JwtAuthGuard)
  async updateProfile(@CurrentUser() user: JwtPayload, @Body() dto: UpdateProfileDto) {
    if (dto.password) {
      await this.security.assertStepUp(user.sub, dto);
    }
    return this.auth.updateProfile(
      user.sub,
      {
        name: dto.name,
        bio: dto.bio,
        password: dto.password,
        displayName: dto.displayName,
        nickname: dto.nickname,
        firstName: dto.firstName,
        lastName: dto.lastName,
        website: dto.website,
        avatarUrl: dto.avatarUrl,
        avatarRating: dto.avatarRating,
      },
      { currentSessionId: user.sid },
    );
  }

  /** Email change is a credential-surface change: step-up required. */
  @Post('profile/email')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async requestEmailChange(@CurrentUser() user: JwtPayload, @Body() dto: EmailChangeDto) {
    await this.security.assertStepUp(user.sub, dto);
    return this.auth.requestEmailChange(user.sub, dto.email);
  }

  /**
   * Avatar upload through the media pipeline (magic-byte sniffing, random
   * names, derivatives). Any signed-in user may set their own avatar;
   * the media-library capability is not required for this one image.
   */
  @Post('profile/avatar')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: avatarStorage,
      limits: { fileSize: 2 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'];
        if (allowed.includes(file.mimetype)) cb(null, true);
        else cb(new BadRequestException('Avatar must be a JPEG, PNG, GIF, WebP, or AVIF image'), false);
      },
    }),
  )
  async uploadAvatar(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    try {
      const media = await this.media.create(file, user.sub, 'Avatar');
      const url = (media as { url?: string }).url;
      if (!url) throw new BadRequestException('Avatar upload failed');
      return this.auth.updateProfile(user.sub, { avatarUrl: url });
    } catch (error) {
      await unlink(file.path).catch(() => undefined);
      throw error;
    }
  }

  @Get('application-passwords')
  @UseGuards(JwtAuthGuard)
  appPasswordList(@CurrentUser() user: { sub: string }) {
    return this.appPasswords.list(user.sub);
  }

  @Post('application-passwords')
  @UseGuards(JwtAuthGuard)
  async appPasswordCreate(@CurrentUser() user: JwtPayload, @Body() dto: AppPasswordDto) {
    await this.security.assertStepUp(user.sub, dto);
    return this.appPasswords.create(user.sub, dto.name, dto.expiresInDays);
  }

  @Delete('application-passwords/:id')
  @UseGuards(JwtAuthGuard)
  appPasswordRemove(@CurrentUser() user: { sub: string }, @Param('id') id: string) {
    return this.appPasswords.remove(user.sub, id);
  }

  private async respond(req: Request, res: Response, pending: Promise<unknown>) {
    const result = await pending;
    if (!result || typeof result !== 'object' || !('accessToken' in result) || !('refreshToken' in result)) return result;
    const record = result as { accessToken: string; refreshToken: string };
    if (!wantsCookieSession(req) || !record.accessToken || !record.refreshToken) return result;
    const csrfToken = writeSessionCookies(res, record);
    const { accessToken: _access, refreshToken: _refresh, ...rest } = record;
    return { ...rest, csrfToken, cookie: true };
  }
}

function meta(req: Request) {
  return {
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    ip: req.ip,
  };
}
