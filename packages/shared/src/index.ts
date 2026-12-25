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
  role: Role | (string & {});
  avatarUrl?: string | null;
  bio?: string | null;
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
  author?: Pick<User, 'id' | 'name' | 'avatarUrl'>;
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
  createdAt: string;
  uploader?: Pick<User, 'id' | 'name'>;
}

export interface Comment {
  id: string;
  contentId: string;
  body: string;
  status: CommentStatus;
  guestName?: string | null;
  author?: Pick<User, 'id' | 'name' | 'avatarUrl'> | null;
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
  getBlockType,
  getBlockTypes,
  registerBlockType,
  registerDynamicBlock,
} from './block-registry';
export type { BlockAttribute, BlockCategory, BlockDefinition, BlockEdit } from './block-registry';
export {
  BLOCK_STYLE_KEYS,
  blockStyleCss,
  blockStyleObject,
  sanitizeBlockStyles,
  sanitizeColor,
  sanitizeFontSize,
  sanitizeSpacing,
  sanitizeThemeColor,
  sanitizeThemeFont,
  themeFontStack,
} from './block-styles';
export type { BlockStyleKey, BlockStyleProps } from './block-styles';
export { decodeEntities, embedIframeSrc, safeMediaUrl, safeUrl, sanitizeHtml } from './safe-html';
export { formatSiteDate, weekStartsOnName } from './site-date';
export type { SiteDateOptions } from './site-date';

export interface SiteSettings {
  siteTitle: string;
  siteDescription: string;
  activeTheme: string;
  homepageType: 'latest-posts' | 'static-page';
  homepageId: string | null;
  postsPerPage: number;
  allowRegistration: boolean;
  [key: string]: unknown;
}
