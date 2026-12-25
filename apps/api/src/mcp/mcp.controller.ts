import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { IsObject, IsOptional, IsString } from 'class-validator';
import { CapabilitiesService } from '../auth/capabilities.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtPayload } from '../auth/jwt.strategy';
import { ContentService } from '../content/content.service';
import { DbService } from '../db/db.service';
import { currentSiteId } from '../sites/site-context';

class RpcDto {
  @IsOptional()
  @IsString()
  jsonrpc?: string;

  @IsString()
  method!: string;

  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @IsOptional()
  id?: string | number;
}

const TOOLS = [
  {
    name: 'content.search',
    description: 'Search posts and pages by title or excerpt.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, type: { type: 'string' } } },
  },
  {
    name: 'content.draft',
    description: 'Create a draft post or page.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, excerpt: { type: 'string' }, type: { type: 'string' } },
      required: ['title'],
    },
  },
  {
    name: 'content.schedule',
    description: 'Schedule an existing post.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, scheduledAt: { type: 'string' } },
      required: ['id', 'scheduledAt'],
    },
  },
  {
    name: 'media.search',
    description: 'List recent media, optionally filtered by filename.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
];

@Controller('mcp')
@UseGuards(JwtAuthGuard)
export class McpController {
  constructor(
    private content: ContentService,
    private db: DbService,
    private caps: CapabilitiesService,
  ) {}

  @Post()
  async rpc(@Body() dto: RpcDto, @CurrentUser() user: JwtPayload) {
    const id = dto.id ?? null;
    try {
      const result = await this.call(dto.method, dto.params ?? {}, user);
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : 'Tool failed' },
      };
    }
  }

  private async call(method: string, params: Record<string, unknown>, user: JwtPayload) {
    if (method === 'initialize' || method === 'tools/list') {
      return { protocolVersion: '2025-06-18', serverInfo: { name: 'openpress', version: '0.3.0' }, tools: TOOLS };
    }
    if (method !== 'tools/call') {
      throw new Error(`Unknown method ${method}`);
    }
    const name = String(params.name ?? '');
    const args = (params.arguments ?? params.args ?? {}) as Record<string, unknown>;
    if (name === 'content.search') {
      const library = await this.caps.allowsAny(user.sub, ['edit_posts', 'edit_pages']);
      const found = await this.content.findAll(
        {
          search: String(args.query ?? '').slice(0, 200),
          type: args.type === 'PAGE' ? 'PAGE' : 'POST',
          perPage: '10',
        },
        !library,
        // Drafts/private items are scoped to this viewer: contributors see
        // their own, editors see all, everyone else published-public only.
        library ? await this.content.viewerFor(user) : undefined,
      );
      return { content: found.items.map((item) => ({ id: item.id, title: item.title, slug: item.slug, status: item.status })) };
    }
    if (name === 'content.draft') {
      // Capability check at the MCP layer as well as in ContentService
      // (which also enforces create/edit/publish caps and ownership).
      const type = args.type === 'PAGE' ? 'PAGE' : 'POST';
      const needed = type === 'PAGE' ? 'edit_pages' : 'edit_posts';
      if (!(await this.caps.allows(user.sub, needed))) {
        throw new Error(`You cannot create ${type === 'PAGE' ? 'pages' : 'posts'}`);
      }
      const created = await this.content.create(
        {
          title: String(args.title ?? 'Untitled').slice(0, 500),
          excerpt: String(args.excerpt ?? '').slice(0, 10_000),
          type,
          status: 'DRAFT',
        },
        user,
      );
      return { content: { id: created.id, slug: created.slug, status: created.status } };
    }
    if (name === 'content.schedule') {
      if (!(await this.caps.allowsAny(user.sub, ['publish_posts', 'publish_pages']))) {
        throw new Error('You cannot schedule content');
      }
      if (!(await this.caps.allowsAny(user.sub, ['edit_posts', 'edit_pages']))) {
        throw new Error('You cannot edit content');
      }
      const scheduledAt = String(args.scheduledAt ?? '');
      const when = new Date(scheduledAt);
      if (!scheduledAt || Number.isNaN(when.getTime())) {
        throw new Error('scheduledAt must be a valid date');
      }
      const updated = await this.content.update(
        String(args.id ?? '').slice(0, 100),
        { status: 'SCHEDULED', scheduledAt: when.toISOString() } as never,
        user,
      );
      return { content: { id: updated.id, status: updated.status, scheduledAt: updated.scheduledAt } };
    }
    if (name === 'media.search') {
      if (!(await this.caps.allows(user.sub, 'upload_files'))) throw new Error('You cannot view media');
      const query = String(args.query ?? '').trim().slice(0, 200);
      const rows = await this.db.query(
        `SELECT id, filename, url, alt, "mimeType"
         FROM media
         WHERE "siteId" = $3
           AND ($1 = '' OR filename ILIKE $2 ESCAPE '\\' OR COALESCE(alt, '') ILIKE $2 ESCAPE '\\')
         ORDER BY "createdAt" DESC
         LIMIT 20`,
        [query, `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`, currentSiteId()],
      );
      return { content: rows };
    }
    throw new Error(`Unknown tool ${name}`);
  }
}
