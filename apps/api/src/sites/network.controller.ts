import { Body, Controller, Get, Param, Put, UseGuards } from '@nestjs/common';
import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { NetworkService } from './network.service';

class NetworkSettingsDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  networkTitle?: string;

  @IsOptional()
  @IsBoolean()
  allowNewSites?: boolean;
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
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
export class NetworkController {
  constructor(private network: NetworkService) {}

  @Get('settings')
  @RequireCaps('manage_network_options')
  settings() {
    return this.network.settings();
  }

  @Put('settings')
  @RequireCaps('manage_network_options')
  saveSettings(@Body() dto: NetworkSettingsDto, @CurrentUser() user: JwtPayload) {
    return this.network.saveSettings(dto, user.sub);
  }

  @Get('users')
  @RequireCaps('manage_network_users')
  users() {
    return this.network.users();
  }

  @Put('users/:id')
  @RequireCaps('manage_network_users')
  updateUser(@Param('id') id: string, @Body() dto: NetworkUserDto, @CurrentUser() user: JwtPayload) {
    return this.network.updateUser(user.sub, id, dto);
  }
}
