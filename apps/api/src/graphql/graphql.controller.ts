import { BadRequestException, Body, Controller, Logger, NotFoundException, Post, Req } from '@nestjs/common';
import { IsObject, IsOptional, IsString } from 'class-validator';
import { buildSchema, graphql, GraphQLSchema } from 'graphql';
import { Request } from 'express';
import { JwtService } from '@nestjs/jwt';
import { ContentService } from '../content/content.service';
import { PUBLISHED_MEDIA_MATCH } from '../content/public-media';
import { currentSiteId } from '../sites/site-context';
import { DbService } from '../db/db.service';
import { HooksService } from '../hooks/hooks.service';
import { ExtensionRegistry } from '../extensions/extension-registry';
import { clampGraphqlValue, compilePluginGraphql } from '../extensions/plugin-graphql';
import { ACCESS_COOKIE, readCookie } from '../auth/session-cookie';
import { validateSessionToken } from '../auth/session-token';
import { CapabilitiesService } from '../auth/capabilities.service';
import { CommentsService } from '../comments/comments.service';
import { graphqlCost } from './graphql-cost';
import {
  cptFieldName,
  graphqlMutationError,
  validateCreateCommentInput,
  validateCreateContentInput,
  validateUpdateContentInput,
} from './graphql-mutations';

class GraphqlDto {
  @IsString()
  query!: string;

  @IsOptional()
  @IsObject()
  variables?: Record<string, unknown>;
}

const CORE_TYPES = `
  type Post {
    id: ID!
    title: String!
    slug: String!
    excerpt: String
    status: String!
    link: String
    type: String!
  }
  type PostList {
    items: [Post!]!
    total: Int!
  }
  type MediaItem {
    id: ID!
    filename: String!
    url: String!
    alt: String
  }
  type Term {
    id: ID!
    name: String!
    slug: String!
  }
  type Comment {
    id: ID!
    body: String!
    parentId: String
    authorName: String
  }
  type DeleteResult {
    id: ID!
    trashed: Boolean!
    deleted: Boolean!
  }
`;

const CORE_MUTATION = `
  createContent(title: String!, type: String, postType: String, status: String, excerpt: String, slug: String, body: String, blocksJson: String): Post!
  updateContent(id: ID!, title: String, status: String, excerpt: String, slug: String, body: String, blocksJson: String): Post!
  deleteContent(id: ID!, force: Boolean): DeleteResult!
  createComment(contentId: ID!, body: String!, parentId: String): Comment!
`;

const CORE_QUERY = `
  posts(page: Int, perPage: Int, search: String): PostList!
  post(slug: String!): Post
  media(limit: Int): [MediaItem!]!
  categories: [Term!]!
  tags: [Term!]!
  comments(contentId: String!): [Comment!]!
`;

@Controller('graphql')
export class GraphqlController {
  private readonly logger = new Logger('GraphQL');
  constructor(
    private content: ContentService,
    private db: DbService,
    private hooks: HooksService,
    private registry: ExtensionRegistry,
    private jwt: JwtService,
    private capabilities: CapabilitiesService,
    private comments: CommentsService,
  ) {}

  @Post()
  async query(@Body() body: GraphqlDto, @Req() req: Request) {
    if (!body.query || body.query.length > 12_000 || braceDepth(body.query) > 8) {
      throw new BadRequestException('Query is empty or too expensive');
    }
    const cost = graphqlCost(body.query);
    if (cost.fields > 60 || cost.aliases > 20 || cost.rootFields > 12) {
      throw new BadRequestException('Query is too expensive');
    }
    const root: Record<string, (args: never) => unknown> = {
      posts: async (args: { page?: number; perPage?: number; search?: string }) => {
        const result = await this.content.findAll(
          {
            type: 'POST',
            postType: 'post',
            page: String(args.page ?? 1),
            perPage: String(args.perPage ?? 10),
            search: args.search,
          },
          true,
        );
        return {
          total: result.total,
          items: result.items.map(mapPost),
        };
      },
      post: async (args: { slug: string }) => {
        const content = await this.content.findBySlug(args.slug, true).catch((error) => {
          if (error instanceof NotFoundException) return null;
          throw error;
        });
        return content ? mapPost(content) : null;
      },
      media: async (args: { limit?: number }) => {
        const limit = Math.min(50, Math.max(1, args.limit ?? 12));
        return this.db.query(
          `SELECT m.id, m.filename, m.url, m.alt
           FROM media m
           WHERE m."siteId" = $2 AND ${PUBLISHED_MEDIA_MATCH}
           ORDER BY m."createdAt" DESC
           LIMIT $1`,
          [limit, currentSiteId()],
        );
      },
      categories: () => this.db.query('SELECT id, name, slug FROM categories WHERE "siteId" = $1 ORDER BY name LIMIT 200', [currentSiteId()]),
      tags: () => this.db.query('SELECT id, name, slug FROM tags WHERE "siteId" = $1 ORDER BY name LIMIT 200', [currentSiteId()]),
      comments: (args: { contentId: string }) =>
        this.db.query(
          `SELECT c.id, c.body, c."parentId" AS "parentId", COALESCE(u.name, c."guestName") AS "authorName"
           FROM comments c
           LEFT JOIN users u ON u.id = c."authorId"
           JOIN contents content ON content.id = c."contentId"
           WHERE c."contentId" = $1 AND c.status = 'APPROVED' AND content."siteId" = $2
             AND content.status = 'PUBLISHED' AND content.visibility = 'PUBLIC'
           ORDER BY c."createdAt" ASC
           LIMIT 200`,
          [args.contentId, currentSiteId()],
        ),
    };
    const user = await this.sessionUser(req);
    const caps = user ? await this.capabilities.list(user.sub).catch(() => [] as string[]) : [];
    const guard = (
      mutation: 'createContent' | 'updateContent' | 'deleteContent' | 'createComment',
      input?: { type?: string; status?: string },
    ) => {
      const error = graphqlMutationError(user, caps, mutation, input);
      if (error || !user) throw new Error(error ?? 'Sign in required');
      return { sub: user.sub, email: user.email ?? '', role: user.role ?? '' };
    };
    root.createContent = async (args: Record<string, unknown>) => {
      const input = validateCreateContentInput(args ?? {});
      const actor = guard('createContent', input);
      const created = await this.content.create(
        { ...input, blocks: input.blocks ?? [] },
        actor,
      );
      return mapPost(created);
    };
    root.updateContent = async (args: Record<string, unknown>) => {
      const input = validateUpdateContentInput(args ?? {});
      const actor = guard('updateContent', input);
      const { id, ...rest } = input;
      const dto = Object.fromEntries(
        Object.entries(rest).filter(([, value]) => value !== undefined),
      );
      const updated = await this.content.update(id, dto as never, actor);
      return mapPost(updated);
    };
    root.deleteContent = async (args: { id: string; force?: boolean }) => {
      const actor = guard('deleteContent');
      const id = String(args?.id ?? '');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new Error('id is invalid');
      const result = (await this.content.remove(id, actor, args?.force === true)) as {
        id: string;
        trashed?: boolean;
        deleted?: boolean;
      };
      return { id: result.id, trashed: Boolean(result.trashed), deleted: Boolean(result.deleted) };
    };
    root.createComment = async (args: Record<string, unknown>) => {
      const input = validateCreateCommentInput(args ?? {});
      const actor = guard('createComment');
      const trusted = caps.includes('moderate_comments') || caps.includes('edit_others_posts');
      const comment = (await this.comments.create({
        ...input,
        authorId: actor.sub,
        trusted,
      })) as unknown as { id: string; body: string; parentId?: string | null; authorName?: string | null };
      return {
        id: comment.id,
        body: comment.body,
        parentId: comment.parentId ?? null,
        authorName: comment.authorName ?? null,
      };
    };
    // Auto query fields for public custom post types: slug "book" ->
    // `books(page, perPage, search): PostList!`, published content only.
    const cptFields: string[] = [];
    try {
      const postTypes = await this.db.query<{ slug: string }>(
        'SELECT slug FROM post_types WHERE public = true AND builtin = false ORDER BY slug LIMIT 100',
      );
      for (const { slug } of postTypes) {
        const field = cptFieldName(slug);
        if (!field || field in root) continue;
        cptFields.push(`${field}(page: Int, perPage: Int, search: String): PostList!`);
        root[field] = async (args: { page?: number; perPage?: number; search?: string }) => {
          const result = await this.content.findAll(
            {
              postType: slug,
              page: String(args.page ?? 1),
              perPage: String(args.perPage ?? 10),
              search: args.search,
            } as never,
            true,
          );
          return { total: result.total, items: result.items.map(mapPost) };
        };
      }
    } catch (error) {
      this.logger.error(`CPT GraphQL fields unavailable: ${String(error)}`);
    }
    const extensions = this.registry.graphqlExtensions();
    const compiled = compilePluginGraphql(extensions.types, extensions.fields);
    const built = this.schemaFor(compiled, cptFields);
    for (const field of compiled.fields) {
      const resolver = extensions.fields.find((item) => item.role === field.role && item.name === field.name);
      if (!resolver) continue;
      root[field.name] = async (args: Record<string, unknown>) => {
        if (field.role === 'mutation' && !user) throw new Error('Sign in required');
        return clampGraphqlValue(await resolver.resolve(args ?? {}));
      };
    }
    const result = await graphql({ schema: built, source: body.query ?? '', rootValue: root, variableValues: body.variables });
    return this.hooks.applyFilters('graphql_response', result);
  }

  private schemaFor(
    compiled: ReturnType<typeof compilePluginGraphql>,
    cptFields: string[] = [],
  ): GraphQLSchema {
    const mutations = `type Mutation { ${CORE_MUTATION}\n${compiled.mutations.join('\n')} }`;
    const source = `${schemaSource()}\n${compiled.types}\ntype Query { ${CORE_QUERY}\n${cptFields.join('\n')}\n${compiled.queries.join('\n')} }\n${mutations}`;
    try {
      return buildSchema(source);
    } catch (error) {
      this.logger.error(`Plugin GraphQL schema failed, serving core only: ${String(error)}`);
      return buildSchema(
        `${schemaSource()}\ntype Query { ${CORE_QUERY} }\ntype Mutation { ${CORE_MUTATION} }`,
      );
    }
  }

  private async sessionUser(req: Request) {
    const header = req.header('authorization') ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    const token = bearer || readCookie(req, ACCESS_COOKIE);
    // Strict: MFA tickets, OAuth state, refresh tokens and revoked
    // sessions are not a signed-in user.
    return validateSessionToken({ jwt: this.jwt, db: this.db }, token);
  }
}

function schemaSource() {
  return CORE_TYPES;
}

function braceDepth(source: string) {
  let depth = 0;
  let max = 0;
  for (const char of source) {
    if (char === '{') {
      depth += 1;
      if (depth > max) max = depth;
    } else if (char === '}') depth = Math.max(0, depth - 1);
  }
  return max;
}

function mapPost(item: { id: string; title: string; slug: string; excerpt?: string | null; status: string; permalink?: string; type: string }) {
  return {
    id: item.id,
    title: item.title,
    slug: item.slug,
    excerpt: item.excerpt,
    status: item.status,
    link: item.permalink ?? `/${item.slug}`,
    type: item.type,
  };
}


