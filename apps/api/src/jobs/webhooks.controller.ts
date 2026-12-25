import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
} from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { WebhooksService } from './webhooks.service';

class WebhookDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @IsUrl({ require_tld: false })
  @MaxLength(2000)
  url!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  events?: string[];
}

@Controller('webhooks')
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
@RequireCaps('manage_options')
export class WebhooksController {
  constructor(private webhooks: WebhooksService) {}

  @Get()
  list() {
    return this.webhooks.list();
  }

  @Post()
  create(@Body() dto: WebhookDto) {
    return this.webhooks.create(dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.webhooks.remove(id);
  }
}
