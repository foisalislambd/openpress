import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsIn, IsISO8601, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const TYPES = ['POST', 'PAGE'] as const;
const STATUSES = ['DRAFT', 'PENDING', 'PUBLISHED', 'SCHEDULED', 'TRASHED'] as const;
const VISIBILITY = ['PUBLIC', 'PRIVATE', 'PASSWORD'] as const;
const COMMENT_STATUS = ['open', 'closed'] as const;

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

  @IsOptional()
  @Matches(/^\d{6}$/)
  month?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  authorId?: string;

  @IsOptional()
  @IsISO8601()
  after?: string;

  @IsOptional()
  @IsISO8601()
  before?: string;

  @IsOptional()
  @IsIn(['date', 'title', 'modified', 'relevance'])
  orderBy?: string;

  @IsOptional()
  @IsIn(['ASC', 'DESC'])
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
