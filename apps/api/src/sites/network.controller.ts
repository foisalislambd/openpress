import { Body, Controller, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { NetworkService } from './network.service';

class NetworkSettingsDto {
  @IsOptional() @IsString() @MaxLength(120) networkTitle?: string;
  @IsOptional() @IsBoolean() allowNewSites?: boolean;
  @IsOptional() @IsIn(['none', 'site', 'user', 'both']) signupMode?: 'none' | 'site' | 'user' | 'both';
  @IsOptional() @IsString() @MaxLength(254) networkAdminEmail?: string;
  @IsOptional() @IsString() @MaxLength(64) defaultTheme?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) defaultPlugins?: string[];
  @IsOptional() @IsInt() @Min(1) @Max(512) uploadLimitMb?: number;
  @IsOptional() @IsString() @MaxLength(200) welcomeEmailSubject?: string;
  @IsOptional() @IsString() @MaxLength(4000) welcomeEmailBody?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) bannedEmailDomains?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) reservedSlugs?: string[];
}

class SignupDto {
  @IsEmail() @MaxLength(254) email!: string;
  @IsOptional() @IsString() @MaxLength(80) name?: string;
  @IsString() @MinLength(10) @MaxLength(200) password!: string;
  @IsString() @MinLength(1) @MaxLength(80) siteName!: string;
  @IsString() @MinLength(3) @MaxLength(41) siteSlug!: string;
}

class ConfirmSignupDto {
  @IsString() @MaxLength(128) token!: string;
}

class CloneSiteDto {
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @IsString() @MinLength(3) @MaxLength(41) slug!: string;
  @IsOptional() @IsBoolean() includeContent?: boolean;
}

class MembershipDto {
  @IsString()
  @MaxLength(64)
  siteId!: string;

  @Allow()
  role!: string | null;
}

class NetworkUserDto {
  @IsOptional()
  @IsBoolean()
  networkAdmin?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MembershipDto)
  memberships?: MembershipDto[];
}

@Controller('network')
export class NetworkController {
  constructor(private network: NetworkService) {}

  /** Public signup: rate-limited, enumeration-safe generic response. */
  @Post('signup')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  signup(@Body() dto: SignupDto) {
    return this.network.signup(dto);
  }

  @Post('signup/confirm')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  confirmSignup(@Body() dto: ConfirmSignupDto) {
    return this.network.confirmSignup(dto.token);
  }

  @Post('sites/:id/clone')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_sites')
  cloneSite(@Param('id') id: string, @Body() dto: CloneSiteDto, @CurrentUser() user: JwtPayload) {
    return this.network.cloneSite(id, dto, user.sub);
  }

  @Get('settings')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network_options')
  settings() {
    return this.network.settings();
  }

  @Put('settings')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network_options')
  saveSettings(@Body() dto: NetworkSettingsDto, @CurrentUser() user: JwtPayload) {
    return this.network.saveSettings(dto, user.sub);
  }

  @Get('users')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network_users')
  users() {
    return this.network.users();
  }

  @Put('users/:id')
  @UseGuards(JwtAuthGuard, CapabilitiesGuard)
  @RequireCaps('manage_network_users')
  updateUser(@Param('id') id: string, @Body() dto: NetworkUserDto, @CurrentUser() user: JwtPayload) {
    return this.network.updateUser(user.sub, id, dto);
  }
}
