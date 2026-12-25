import { BadRequestException, Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { IsArray, IsObject, IsOptional } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CapabilitiesGuard, RequireCaps } from '../auth/capabilities.guard';
import { validateBlocks } from '../blocks/block-document';
import { DynamicBlocksService, type DynamicContext } from './dynamic-blocks.service';

class PreviewDto {
  @IsArray()
  blocks!: unknown[];

  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}

/** Only the context fields dynamic blocks may read, size-capped. */
function sanitizeContext(raw: Record<string, unknown> | undefined): DynamicContext {
  if (!raw) return {};
  const text = (key: string, max: number) =>
    typeof raw[key] === 'string' ? (raw[key] as string).slice(0, max) : undefined;
  const author =
    raw.author && typeof raw.author === 'object'
      ? { name: String((raw.author as { name?: unknown }).name ?? '').slice(0, 200) }
      : text('author', 200);
  return {
    id: text('id', 80),
    title: text('title', 500),
    slug: text('slug', 200),
    excerpt: text('excerpt', 2000) ?? null,
    coverImage: text('coverImage', 2000) ?? null,
    publishedAt: text('publishedAt', 40) ?? null,
    author,
    blocks: Array.isArray(raw.blocks) ? raw.blocks.slice(0, 2000) : undefined,
    content: text('content', 50_000),
  };
}

@Controller('dynamic-blocks')
@UseGuards(JwtAuthGuard, CapabilitiesGuard)
@RequireCaps('edit_posts')
export class DynamicBlocksController {
  constructor(private dynamicBlocks: DynamicBlocksService) {}

  @Get('types')
  types() {
    return { types: this.dynamicBlocks.types() };
  }

  @Post('preview')
  async preview(@Body() dto: PreviewDto) {
    const validated = validateBlocks(dto.blocks, ['pattern']);
    if (!validated.ok) throw new BadRequestException(validated.errors[0] ?? 'Invalid blocks');
    const blocks = await this.dynamicBlocks.expand(validated.blocks, sanitizeContext(dto.context));
    return { blocks };
  }
}
