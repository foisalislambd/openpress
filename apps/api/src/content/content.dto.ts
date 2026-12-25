import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsIn, IsISO8601, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const TYPES = ['POST', 'PAGE'] as const;
const STATUSES = ['DRAFT', 'PENDING', 'PUBLISHED', 'SCHEDULED', 'TRASHED'] as const;
const VISIBILITY = ['PUBLIC', 'PRIVATE', 'PASSWORD'] as const;
const COMMENT_STATUS = ['open', 'closed'] as const;
const POST_FORMATS = [
  'standard',
  'aside',
  'gallery',
  'link',
  'image',
  'quote',
  'status',
  'video',
  'audio',
  'chat',
] as const;

export class CreateContentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  slug?: string;

  @IsOptional()
  @IsIn(TYPES as unknown as string[])
  type?: (typeof TYPES)[number];

  @IsOptional()
  @IsIn(STATUSES as unknown as string[])
  status?: (typeof STATUSES)[number];

  @IsOptional()
  @IsIn(VISIBILITY as unknown as string[])
  visibility?: (typeof VISIBILITY)[number];

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password?: string;

  @IsOptional()
  @IsBoolean()
  sticky?: boolean;

  @IsOptional()
  @IsIn(COMMENT_STATUS as unknown as string[])
  commentStatus?: (typeof COMMENT_STATUS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  excerpt?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  blocks?: unknown[];

  @IsOptional()
  @IsObject()
  seo?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  coverImage?: string;

  @IsOptional()
  @IsISO8601()
  scheduledAt?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  categoryIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  tagIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  termIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(41)
  postType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  locale?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  translationGroup?: string;

  @IsOptional()
  @IsObject()
  fields?: Record<string, unknown>;

  /** Page hierarchy (WP Page Attributes): parent page id, null = top level. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  parentId?: string | null;

  @IsOptional()
  @IsInt()
  @Min(-100000)
  @Max(100000)
  menuOrder?: number;

  /** Post format slug; omitted on create = writing default format. */
  @IsOptional()
  @IsIn(POST_FORMATS as unknown as string[])
  format?: (typeof POST_FORMATS)[number];

  /**
   * Change author (quick/bulk edit + editor). Capability-checked in the
   * service: edit_others_posts (posts) / edit_others_pages|edit_pages.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  authorId?: string;

  /** Per-page template name (site-editor template), '' = theme default. */
  @IsOptional()
  @IsString()
  @MaxLength(61)
  pageTemplate?: string | null;
}

export class UpdateContentDto extends CreateContentDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  declare title: string;
}

export class EmptyTrashDto {
  @IsIn(TYPES as unknown as string[])
  type!: (typeof TYPES)[number];
}

export class QueryContentDto {
  @IsOptional()
  @IsIn(TYPES as unknown as string[])
  type?: string;

  @IsOptional()
  @IsIn(STATUSES as unknown as string[])
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  tag?: string;

  @IsOptional()
  @IsString()
  @MaxLength(41)
  postType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  locale?: string;

  @IsOptional()
  @IsString()
  page?: string;

  @IsOptional()
  @IsString()
  perPage?: string;

  @IsOptional()
  @Matches(/^(PUBLIC|PRIVATE|PASSWORD)(,(PUBLIC|PRIVATE|PASSWORD))*$/)
  visibility?: string;

  /**
   * YYYYMM library month filter, or 1-12 as the date-archive month when
   * combined with `year` (and optional `day`). Ranges are validated by
   * the query builder.
   */
  @IsOptional()
  @Matches(/^\d{1,6}$/)
  month?: string;

  @IsOptional()
  @Matches(/^\d{4}$/)
  year?: string;

  @IsOptional()
  @Matches(/^\d{1,2}$/)
  day?: string;

  /** WordPress date-archive param: YYYYMM or YYYYMMDD. */
  @IsOptional()
  @Matches(/^\d{6}(\d{2})?$/)
  m?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  authorId?: string;

  /** Post format list filter (admin + public). */
  @IsOptional()
  @IsIn(POST_FORMATS as unknown as string[])
  format?: (typeof POST_FORMATS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  parentId?: string;

  @IsOptional()
  @IsISO8601()
  after?: string;

  @IsOptional()
  @IsISO8601()
  before?: string;

  /**
   * Sort key (title/date/updated/author/status/...). Whitelisted in the
   * query builder; unknown values fall back to the default sort rather
   * than erroring, so this stays a plain bounded string.
   */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  orderBy?: string;

  /** WordPress spelling of orderBy. */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  orderby?: string;

  /** asc/desc in any case; unknown values fall back to the default. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  order?: string;

  @IsOptional()
  @IsIn(['only', 'exclude'])
  sticky?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  metaKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  metaValue?: string;

  @IsOptional()
  @IsIn(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'not_like', 'in', 'not_in', 'between', 'exists', 'not_exists'])
  metaCompare?: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'not_like' | 'in' | 'not_in' | 'between' | 'exists' | 'not_exists';

  /** JSON meta_query object or list. */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  metaQuery?: string;

  /** JSON tax_query object. */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  taxQuery?: string;
}

export class UnlockDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password: string;
}

export class AutosaveDto {
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  excerpt?: string;

  @IsArray()
  @ArrayMaxSize(2000)
  blocks: unknown[];
}

export class MetaDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  key: string;

  @Allow()
  value: unknown;
}
