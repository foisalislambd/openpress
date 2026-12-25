import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, ArrayUnique, IsArray, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { CapabilitiesGuard, RequireAnyCap, RequireCaps } from './capabilities.guard';
import { CapabilitiesService } from './capabilities.service';
import { CurrentUser } from './current-user.decorator';
import { JwtPayload } from './jwt.strategy';

class RoleDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  label!: string;

  @IsString()
  @Matches(/^[A-Za-z][A-Za-z0-9_]{1,40}$/)
  slug!: string;

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  capabilities!: string[];
}

class RolePatchDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  label?: string;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  capabilities?: string[];
}

@Controller('roles')
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
export class RolesController {
  constructor(private capabilities: CapabilitiesService) {}

  @Get('catalog')
  @RequireAnyCap('list_users', 'edit_users', 'manage_options')
  catalog() {
    return this.capabilities.catalog();
  }

  @Get()
  @RequireAnyCap('list_users', 'edit_users', 'manage_options')
  list() {
    return this.capabilities.roles();
  }

  @Post()
  @RequireCaps('manage_options')
  create(@Body() dto: RoleDto, @CurrentUser() user: JwtPayload) {
    return this.capabilities.createRole(user.sub, dto.label, dto.slug, dto.capabilities);
  }

  @Patch(':slug')
  @RequireCaps('manage_options')
  update(@Param('slug') slug: string, @Body() dto: RolePatchDto, @CurrentUser() user: JwtPayload) {
    return this.capabilities.updateRole(user.sub, slug.toUpperCase(), dto);
  }

  @Delete(':slug')
  @RequireCaps('manage_options')
  remove(@Param('slug') slug: string, @CurrentUser() user: JwtPayload) {
    return this.capabilities.deleteRole(user.sub, slug.toUpperCase());
  }
}
