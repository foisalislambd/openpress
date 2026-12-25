/**
 * Dynamic (server-rendered) block names. Kept dependency-free so
 * blocks/render-widgets can register placeholder renderers for them
 * (which is what lets validateBlocks accept them on save) without an
 * import cycle through the dynamic-blocks service.
 */
export const DYNAMIC_BLOCK_NAMES = [
  'queryLoop',
  'latestPosts',
  'latestComments',
  'navigation',
  'siteTitle',
  'siteTagline',
  'siteLogo',
  'postTitle',
  'postDate',
  'postAuthor',
  'postFeaturedImage',
  'postExcerpt',
  'postContent',
  'socialLinks',
  'search',
  'calendar',
  'archives',
  'tagCloud',
  'categories',
  'loginOut',
  'pageList',
] as const;

export type DynamicBlockName = (typeof DYNAMIC_BLOCK_NAMES)[number];

const NAME_SET = new Set<string>(DYNAMIC_BLOCK_NAMES);

export function isDynamicBlockName(value: unknown): value is DynamicBlockName {
  return typeof value === 'string' && NAME_SET.has(value);
}

export const DYNAMIC_BLOCK_LABELS: Record<DynamicBlockName, string> = {
  queryLoop: 'Query Loop',
  latestPosts: 'Latest Posts',
  latestComments: 'Latest Comments',
  navigation: 'Navigation',
  siteTitle: 'Site Title',
  siteTagline: 'Site Tagline',
  siteLogo: 'Site Logo',
  postTitle: 'Post Title',
  postDate: 'Post Date',
  postAuthor: 'Post Author',
  postFeaturedImage: 'Post Featured Image',
  postExcerpt: 'Post Excerpt',
  postContent: 'Post Content',
  socialLinks: 'Social Links',
  search: 'Search',
  calendar: 'Calendar',
  archives: 'Archives',
  tagCloud: 'Tag Cloud',
  categories: 'Categories',
  loginOut: 'Log In/Out',
  pageList: 'Page List',
};

/**
 * Blocks bound to the current post/page rather than site-wide data.
 * Template expansion preserves these for the web renderer to bind to
 * the content being rendered (see site-editor resolved overrides).
 */
export const POST_CONTEXT_BLOCK_NAMES = [
  'postTitle',
  'postDate',
  'postAuthor',
  'postFeaturedImage',
  'postExcerpt',
  'postContent',
] as const;

const POST_CONTEXT_SET = new Set<string>(POST_CONTEXT_BLOCK_NAMES);

export function isPostContextBlockName(value: unknown): boolean {
  return typeof value === 'string' && POST_CONTEXT_SET.has(value);
}
