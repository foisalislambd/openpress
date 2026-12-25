import type { ComponentType, ReactNode } from 'react';

export type Role = 'ADMIN' | 'EDITOR' | 'AUTHOR' | 'CONTRIBUTOR' | 'SUBSCRIBER';
export type ContentType = 'POST' | 'PAGE';
export type ContentStatus = 'DRAFT' | 'PENDING' | 'PUBLISHED' | 'SCHEDULED' | 'TRASHED';
export type ContentVisibility = 'PUBLIC' | 'PRIVATE' | 'PASSWORD';
export type CommentStatus = 'PENDING' | 'APPROVED' | 'SPAM' | 'TRASHED';

export interface User {
  id: string;
  email: string;
  name: string;
  displayName?: string | null;
  nickname?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  website?: string | null;
  slug?: string | null;
  role: Role | (string & {});
  avatarUrl?: string | null;
  avatarRating?: string;
  bio?: string | null;
  emailVerifiedAt?: string | null;
  pendingEmail?: string | null;
  createdAt: string;
  capabilities?: string[];
  networkAdmin?: boolean;
  _count?: { contents: number };
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  parentId?: string | null;
  _count?: { contents: number };
}

export interface Tag {
  id: string;
  name: string;
  slug: string;
  _count?: { contents: number };
}

export interface ContentMeta {
  id: string;
  key: string;
  value: unknown;
}

export interface Content {
  id: string;
  type: ContentType;
  status: ContentStatus;
  visibility?: ContentVisibility;
  passwordProtected?: boolean;
  passwordRequired?: boolean;
  sticky?: boolean;
  commentStatus?: 'open' | 'closed';
  title: string;
  slug: string;
  excerpt?: string | null;
  blocks: unknown[];
  seo: Record<string, unknown>;
  coverImage?: string | null;
  postType?: string;
  locale?: string;
  translationGroup?: string | null;
  parentId?: string | null;
  menuOrder?: number;
  pageTemplate?: string | null;
  permalink?: string;
  templates?: string[];
  translations?: { id: string; locale: string; slug: string; permalink: string }[];
  terms?: { id: string; taxonomy: string; name: string; slug: string }[];
  seoHead?: {
    title: string;
    description: string;
    canonical: string;
    robots: string;
    openGraph: Record<string, unknown>;
    twitter: Record<string, unknown>;
    jsonLd: Record<string, unknown>;
    hreflang: { locale: string; href: string }[];
  };
  publishedAt?: string | null;
  scheduledAt?: string | null;
  meta?: ContentMeta[];
  authorId: string;
  author?: Pick<User, 'id' | 'name' | 'avatarUrl' | 'slug'>;
  categories?: Category[];
  tags?: Tag[];
  createdAt: string;
  updatedAt: string;
  _count?: { comments: number };
}

export interface Revision {
  id: string;
  contentId: string;
  title: string;
  blocks: unknown[];
  authorId: string;
  createdAt: string;
  author?: { id: string; name: string };
}

export interface MediaSize {
  url: string;
  width: number;
  height: number;
  filename?: string;
  formats?: { webp?: { url: string; filename?: string }; avif?: { url: string; filename?: string } };
}

export interface Media {
  id: string;
  filename: string;
  url: string;
  mimeType: string;
  size: number;
  width?: number | null;
  height?: number | null;
  alt?: string | null;
  caption?: string | null;
  sizes?: Record<string, MediaSize>;
  focalX?: number;
  focalY?: number;
  srcset?: string;
  webpSrcset?: string;
  avifSrcset?: string;
  /** Public attachment slug (/attachment/<slug>); id also resolves. */
  slug?: string | null;
  /** Set when the item is in the trash (soft-deleted). */
  deletedAt?: string | null;
  /** True when a pre-edit original backup exists (restore-original). */
  hasOriginal?: boolean;
  /** Admin-only image metadata; never present on public payloads. */
  metadata?: MediaMetadata;
  /** Admin-only EXIF (GPS coordinates are never stored or served). */
  exif?: MediaExif | null;
  createdAt: string;
  uploader?: Pick<User, 'id' | 'name'>;
}

export interface MediaExif {
  make?: string;
  model?: string;
  software?: string;
  description?: string;
  artist?: string;
  dateTime?: string;
  dateTimeOriginal?: string;
  exposureTime?: string;
  fNumber?: number;
  iso?: number;
  focalLengthMm?: number;
  orientation?: number;
  gpsPresent?: boolean;
}

export interface MediaMetadata {
  format?: string;
  space?: string;
  channels?: number;
  density?: number;
  hasAlpha?: boolean;
  isProgressive?: boolean;
  exif?: MediaExif;
}

export interface Comment {
  id: string;
  contentId: string;
  body: string;
  status: CommentStatus;
  guestName?: string | null;
  author?: Pick<User, 'id' | 'name' | 'avatarUrl' | 'slug'> | null;
  /** Own avatar: uploaded image URL or initials fallback (no Gravatar). */
  avatar?: { url: string | null; initials: string; style: string } | null;
  content?: Pick<Content, 'id' | 'title' | 'slug'>;
  parentId?: string | null;
  replies?: Comment[];
  createdAt: string;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export interface ThemeLayoutProps {
  settings: SiteSettings;
  pages: Content[];
  children: ReactNode;
}

export interface ThemeHomeProps {
  settings: SiteSettings;
  posts: Paginated<Content>;
}

export interface ThemeSingleProps {
  settings: SiteSettings;
  content: Content;
  comments: Comment[];
}

export interface ThemeArchiveProps {
  settings: SiteSettings;
  title: string;
  posts: Paginated<Content>;
  /** Base for pagination links, including any query that must survive paging (e.g. `?q=term`). */
  paginationBasePath?: string;
  searchQuery?: string;
}

export interface ThemeDefinition {
  manifest: {
    id: string;
    name: string;
    description: string;
    author: string;
    version: string;
  };
  Layout: ComponentType<ThemeLayoutProps>;
  Home: ComponentType<ThemeHomeProps>;
  Post: ComponentType<ThemeSingleProps>;
  Page: ComponentType<ThemeSingleProps>;
  Archive: ComponentType<ThemeArchiveProps>;
  /** Named templates. Each entry is one of the public view components. */
  templates?: Record<string, ComponentType<ThemeHomeProps> | ComponentType<ThemeSingleProps> | ComponentType<ThemeArchiveProps>>;
}

export {
  BLOCK_CATEGORIES,
  DYNAMIC_BLOCK_NAMES,
  PATTERN_CATEGORIES,
  TEMPLATE_LOCK_VALUES,
  getAllBlockVariations,
  getBlockType,
  getBlockTypes,
  getBlockVariations,
  getDefaultBlockVariation,
  isBlockLocked,
  parseBlockLock,
  registerBlockType,
  registerBlockVariation,
  registerDynamicBlock,
} from './block-registry';
export type {
  BlockAttribute,
  BlockCategory,
  BlockDefinition,
  BlockEdit,
  BlockLock,
  BlockLockAction,
  BlockTemplate,
  BlockVariation,
  DynamicBlockName,
  PatternCategory,
  TemplateLock,
} from './block-registry';
export {
  BLOCK_SHADOW_PRESETS,
  BLOCK_STYLE_KEYS,
  DUOTONE_PRESETS,
  blockStyleCss,
  blockStyleObject,
  duotoneFilterDefs,
  duotoneFilterId,
  parseDuotone,
  resolveShadow,
  sanitizeAspectRatio,
  sanitizeBlockStyles,
  sanitizeBorderSide,
  sanitizeBorderStyle,
  sanitizeBorderWidth,
  sanitizeColor,
  sanitizeDuotone,
  sanitizeFontSize,
  sanitizeFontStyle,
  sanitizeFontWeight,
  sanitizeLetterSpacing,
  sanitizeLineHeight,
  sanitizeMinHeight,
  sanitizeObjectFit,
  sanitizeRadius,
  sanitizeShadow,
  sanitizeSpacing,
  sanitizeTextTransform,
  sanitizeThemeColor,
  sanitizeThemeFont,
  themeFontStack,
} from './block-styles';
export type { BlockStyleKey, BlockStyleProps, DuotoneColors } from './block-styles';
export {
  DESIGN_ELEMENTS,
  blockDesignClass,
  designCss,
  designFromTokens,
  mergeThemeDesign,
  resolveDesign,
  sanitizeFontStack,
  sanitizeGlobalStyles,
  sanitizeStyleVariations,
  sanitizeThemeDesign,
} from './design';
export type {
  DesignElementName,
  DesignFontFamily,
  DesignPreset,
  DesignStyleProps,
  GlobalStyles,
  StyleVariation,
  ThemeDesign,
} from './design';
export { decodeEntities, embedIframeSrc, safeMediaUrl, safeUrl, sanitizeHtml } from './safe-html';
export { formatSiteDate, weekStartsOnName } from './site-date';
export { ADMIN_CATALOGS, ADMIN_LOCALES, adminCatalog, isRtlLocale, normalizeLocale, translateAdmin } from './i18n-catalog';
export type { AdminLocale } from './i18n-catalog';
export type { SiteDateOptions } from './site-date';

export interface SiteSettings {
  siteTitle: string;
  siteDescription: string;
  activeTheme: string;
  homepageType: 'latest-posts' | 'static-page';
  homepageId: string | null;
  postsPerPage: number;
  allowRegistration: boolean;
  /** Owner global-styles overrides + chosen style variation (design system). */
  globalStyles?: import('./design').GlobalStyles;
  [key: string]: unknown;
}
