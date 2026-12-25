/**
 * Client and server block catalog, analogous to registerBlockType.
 * Edit and save implementations live next to the editor and the API.
 * Storage stays the OpenPress BlockNode JSON (not WordPress HTML comments).
 */

export type BlockCategory = 'text' | 'media' | 'design' | 'widgets' | 'embeds';

export type BlockEdit =
  | 'text'
  | 'url'
  | 'media'
  | 'html'
  | 'table'
  | 'container'
  | 'spacer'
  | 'separator'
  | 'fields'
  | 'app'
  /** Rendered from live site data at request time (query loop, site title, …). */
  | 'dynamic';

export interface BlockAttribute {
  type: 'string' | 'number' | 'boolean';
  default?: string | number | boolean;
}

export interface BlockDefinition {
  name: string;
  title: string;
  category: BlockCategory;
  icon: string;
  description: string;
  keywords: string[];
  attributes: Record<string, BlockAttribute>;
    supports: { text?: boolean; align?: boolean; children?: boolean; styles?: boolean };
  edit: BlockEdit;
  inserter: boolean;
  transforms: string[];
}

export const BLOCK_CATEGORIES: { name: BlockCategory; title: string }[] = [
  { name: 'text', title: 'Text' },
  { name: 'media', title: 'Media' },
  { name: 'design', title: 'Design' },
  { name: 'widgets', title: 'Widgets' },
  { name: 'embeds', title: 'Embeds' },
];

const registry = new Map<string, BlockDefinition>();

export function registerBlockType(definition: BlockDefinition) {
  if (registry.has(definition.name)) return registry.get(definition.name)!;
  registry.set(definition.name, definition);
  return definition;
}

/** Plugin blocks replace any previous definition with the same name. */
export function registerDynamicBlock(definition: BlockDefinition) {
  registry.set(definition.name, definition);
  return definition;
}

export function getBlockType(name: string) {
  return registry.get(name);
}

export function getBlockTypes() {
  return [...registry.values()];
}

const textTransforms = ['paragraph', 'heading', 'quote', 'pullquote', 'verse', 'preformatted', 'codeBlock', 'list'];

function textBlock(
  partial: Pick<BlockDefinition, 'name' | 'title' | 'category' | 'icon' | 'description' | 'keywords' | 'attributes'> &
    Partial<Pick<BlockDefinition, 'supports' | 'transforms' | 'inserter'>>,
): BlockDefinition {
  return {
    name: partial.name,
    title: partial.title,
    category: partial.category,
    icon: partial.icon,
    description: partial.description,
    keywords: partial.keywords,
    attributes: partial.attributes,
    inserter: partial.inserter ?? true,
    edit: 'text',
    supports: partial.supports ?? { text: true, align: true, styles: true },
    transforms: partial.transforms ?? textTransforms,
  };
}

const CORE: BlockDefinition[] = [
  textBlock({
    name: 'paragraph',
    title: 'Paragraph',
    category: 'text',
    icon: 'paragraph',
    description: 'Start with the building block of all narrative.',
    keywords: ['text'],
    attributes: {},
  }),
  textBlock({
    name: 'heading',
    title: 'Heading',
    category: 'text',
    icon: 'heading',
    description: 'Introduce new sections and organize content.',
    keywords: ['title', 'subtitle'],
    attributes: { level: { type: 'number', default: 2 } },
  }),
  {
    name: 'list',
    title: 'List',
    category: 'text',
    icon: 'list',
    description: 'Create a bulleted or numbered list.',
    keywords: ['bullet', 'ordered', 'numbered'],
    attributes: { ordered: { type: 'boolean', default: false } },
    supports: { children: true, styles: true },
    edit: 'container',
    inserter: true,
    transforms: textTransforms,
  },
  textBlock({
    name: 'bulletListItem',
    title: 'List item',
    category: 'text',
    icon: 'list',
    description: 'A single item in a list.',
    keywords: ['li'],
    attributes: {},
    inserter: false,
    transforms: [],
  }),
  textBlock({
    name: 'numberedListItem',
    title: 'Numbered list item',
    category: 'text',
    icon: 'list',
    description: 'A single item in a numbered list.',
    keywords: ['ol'],
    attributes: {},
    inserter: false,
    transforms: [],
  }),
  textBlock({
    name: 'checkListItem',
    title: 'Check list item',
    category: 'text',
    icon: 'check',
    description: 'A checkable list item from older documents.',
    keywords: [],
    attributes: { checked: { type: 'boolean', default: false } },
    inserter: false,
    transforms: [],
  }),
  textBlock({
    name: 'toggleListItem',
    title: 'Toggle list item',
    category: 'text',
    icon: 'chevron-down',
    description: 'A collapsible list item from older documents.',
    keywords: [],
    attributes: {},
    inserter: false,
    transforms: [],
  }),
  textBlock({
    name: 'quote',
    title: 'Quote',
    category: 'text',
    icon: 'quote',
    description: 'Give quoted text visual emphasis.',
    keywords: ['blockquote'],
    attributes: { citation: { type: 'string', default: '' } },
  }),
  textBlock({
    name: 'pullquote',
    title: 'Pullquote',
    category: 'text',
    icon: 'pullquote',
    description: 'Highlight a quote from the text.',
    keywords: ['quote'],
    attributes: { citation: { type: 'string', default: '' } },
  }),
  textBlock({
    name: 'verse',
    title: 'Verse',
    category: 'text',
    icon: 'verse',
    description: 'Insert poetry. Keep spacing and line breaks.',
    keywords: ['poetry'],
    attributes: {},
  }),
  textBlock({
    name: 'preformatted',
    title: 'Preformatted',
    category: 'text',
    icon: 'preformatted',
    description: 'Add text that respects spacing and tabs.',
    keywords: ['pre'],
    attributes: {},
  }),
  textBlock({
    name: 'codeBlock',
    title: 'Code',
    category: 'text',
    icon: 'code',
    description: 'Display code snippets.',
    keywords: ['source'],
    attributes: { language: { type: 'string', default: '' } },
    supports: { text: true, styles: true },
  }),
  {
    name: 'image',
    title: 'Image',
    category: 'media',
    icon: 'image',
    description: 'Insert an image to make a visual statement.',
    keywords: ['photo', 'picture'],
    attributes: {
      url: { type: 'string', default: '' },
      alt: { type: 'string', default: '' },
      caption: { type: 'string', default: '' },
    },
    supports: { align: true, styles: true },
    edit: 'media',
    inserter: true,
    transforms: [],
  },
  {
    name: 'gallery',
    title: 'Gallery',
    category: 'media',
    icon: 'gallery',
    description: 'Display multiple images in a gallery.',
    keywords: ['images', 'photos'],
    attributes: { columns: { type: 'number', default: 3 } },
    supports: { children: true, styles: true },
    edit: 'container',
    inserter: true,
    transforms: [],
  },
  {
    name: 'cover',
    title: 'Cover',
    category: 'media',
    icon: 'cover',
    description: 'Add an image with a text overlay.',
    keywords: ['banner', 'hero'],
    attributes: {
      url: { type: 'string', default: '' },
      dim: { type: 'number', default: 50 },
    },
    supports: { text: true, align: true, children: true, styles: true },
    edit: 'media',
    inserter: true,
    transforms: [],
  },
  {
    name: 'video',
    title: 'Video',
    category: 'media',
    icon: 'video',
    description: 'Embed a video from the media library or a URL.',
    keywords: ['movie'],
    attributes: { url: { type: 'string', default: '' }, caption: { type: 'string', default: '' } },
    supports: {},
    edit: 'url',
    inserter: true,
    transforms: [],
  },
  {
    name: 'audio',
    title: 'Audio',
    category: 'media',
    icon: 'audio',
    description: 'Embed a simple audio player.',
    keywords: ['music', 'sound'],
    attributes: { url: { type: 'string', default: '' }, caption: { type: 'string', default: '' } },
    supports: {},
    edit: 'url',
    inserter: true,
    transforms: [],
  },
  {
    name: 'file',
    title: 'File',
    category: 'media',
    icon: 'file',
    description: 'Add a link to a downloadable file.',
    keywords: ['download', 'pdf'],
    attributes: { url: { type: 'string', default: '' }, label: { type: 'string', default: 'Download' } },
    supports: {},
    edit: 'url',
    inserter: true,
    transforms: [],
  },
  {
    name: 'columns',
    title: 'Columns',
    category: 'design',
    icon: 'columns',
    description: 'Display content in multiple columns.',
    keywords: ['row', 'layout'],
    attributes: {},
    supports: { children: true, styles: true },
    edit: 'container',
    inserter: true,
    transforms: [],
  },
  {
    name: 'column',
    title: 'Column',
    category: 'design',
    icon: 'column',
    description: 'A single column.',
    keywords: [],
    attributes: { width: { type: 'string', default: '' } },
    supports: { text: true, children: true, styles: true },
    edit: 'container',
    inserter: false,
    transforms: [],
  },
  {
    name: 'group',
    title: 'Group',
    category: 'design',
    icon: 'group',
    description: 'Gather blocks in a container.',
    keywords: ['container', 'section'],
    attributes: { layout: { type: 'string', default: 'stack' } },
    supports: { text: true, align: true, children: true, styles: true },
    edit: 'container',
    inserter: true,
    transforms: [],
  },
  {
    name: 'buttons',
    title: 'Buttons',
    category: 'design',
    icon: 'buttons',
    description: 'Prompt visitors to take action with a group of buttons.',
    keywords: ['link', 'cta'],
    attributes: {},
    supports: { children: true },
    edit: 'container',
    inserter: true,
    transforms: [],
  },
  {
    name: 'button',
    title: 'Button',
    category: 'design',
    icon: 'button',
    description: 'Prompt visitors to take action with a button-style link.',
    keywords: ['link', 'cta'],
    attributes: {
      label: { type: 'string', default: 'Button' },
      url: { type: 'string', default: '' },
    },
    supports: { align: true },
    edit: 'url',
    inserter: true,
    transforms: [],
  },
  {
    name: 'separator',
    title: 'Separator',
    category: 'design',
    icon: 'separator',
    description: 'Create a break between ideas.',
    keywords: ['hr', 'divider'],
    attributes: {},
    supports: {},
    edit: 'separator',
    inserter: true,
    transforms: [],
  },
  {
    name: 'spacer',
    title: 'Spacer',
    category: 'design',
    icon: 'resize-corner-ne',
    description: 'Add white space between blocks.',
    keywords: ['gap'],
    attributes: { height: { type: 'number', default: 48 } },
    supports: {},
    edit: 'spacer',
    inserter: true,
    transforms: [],
  },
  {
    name: 'table',
    title: 'Table',
    category: 'text',
    icon: 'table',
    description: 'Insert a table.',
    keywords: ['rows', 'columns'],
    attributes: { rows: { type: 'string', default: '[["",""],["",""]]' } },
    supports: { styles: true },
    edit: 'table',
    inserter: true,
    transforms: [],
  },
  {
    name: 'details',
    title: 'Details',
    category: 'text',
    icon: 'chevron-down',
    description: 'Hide and show extra content. Use it as an accordion.',
    keywords: ['accordion', 'toggle', 'summary', 'collapse'],
    attributes: { summary: { type: 'string', default: 'Details' } },
    supports: { children: true, styles: true },
    edit: 'container',
    inserter: true,
    transforms: [],
  },
  {
    name: 'html',
    title: 'Custom HTML',
    category: 'widgets',
    icon: 'html',
    description: 'Add custom HTML. The server keeps a small set of safe tags.',
    keywords: ['embed', 'code'],
    attributes: { html: { type: 'string', default: '' } },
    supports: {},
    edit: 'html',
    inserter: true,
    transforms: [],
  },
  {
    name: 'embed',
    title: 'Embed',
    category: 'embeds',
    icon: 'embed',
    description: 'Add a link to embedded content.',
    keywords: ['youtube', 'twitter', 'url'],
    attributes: { url: { type: 'string', default: '' } },
    supports: {},
    edit: 'url',
    inserter: true,
    transforms: [],
  },
  {
    name: 'reusable',
    title: 'Reusable block',
    category: 'design',
    icon: 'reusable-block',
    description: 'A saved block reference.',
    keywords: [],
    attributes: { ref: { type: 'string', default: '' } },
    supports: { children: true },
    edit: 'container',
    inserter: false,
    transforms: [],
  },
  {
    name: 'pluginBlock',
    title: 'Plugin block',
    category: 'widgets',
    icon: 'plugins',
    description: 'A block registered by a plugin.',
    keywords: [],
    attributes: { name: { type: 'string', default: '' }, title: { type: 'string', default: '' } },
    supports: {},
    edit: 'url',
    inserter: false,
    transforms: [],
  },
];

for (const definition of CORE) registerBlockType(definition);

/**
 * Dynamic blocks: their content comes from live site data at render time
 * (the API/theme renderers resolve them; the editor shows a placeholder
 * with the attributes below). All support block styles.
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

function dynamicBlock(
  partial: Pick<BlockDefinition, 'name' | 'title' | 'icon' | 'description' | 'keywords' | 'attributes'> &
    Partial<Pick<BlockDefinition, 'category'>>,
): BlockDefinition {
  return {
    name: partial.name,
    title: partial.title,
    category: partial.category ?? 'widgets',
    icon: partial.icon,
    description: partial.description,
    keywords: partial.keywords,
    attributes: partial.attributes,
    supports: { styles: true },
    edit: 'dynamic',
    inserter: true,
    transforms: [],
  };
}

const DYNAMIC: BlockDefinition[] = [
  dynamicBlock({
    name: 'queryLoop',
    title: 'Query Loop',
    category: 'design',
    icon: 'post-list',
    description: 'Display a list of posts or other content matching a query.',
    keywords: ['posts', 'loop', 'archive', 'query'],
    attributes: {
      postType: { type: 'string', default: 'post' },
      count: { type: 'number', default: 6 },
      order: { type: 'string', default: 'desc' },
      orderBy: { type: 'string', default: 'date' },
      category: { type: 'string', default: '' },
      showExcerpt: { type: 'boolean', default: true },
      showDate: { type: 'boolean', default: true },
      layout: { type: 'string', default: 'list' },
    },
  }),
  dynamicBlock({
    name: 'latestPosts',
    title: 'Latest Posts',
    icon: 'post-list',
    description: 'Display a list of your most recent posts.',
    keywords: ['recent', 'posts'],
    attributes: {
      count: { type: 'number', default: 5 },
      showDate: { type: 'boolean', default: false },
      showExcerpt: { type: 'boolean', default: false },
      category: { type: 'string', default: '' },
    },
  }),
  dynamicBlock({
    name: 'latestComments',
    title: 'Latest Comments',
    icon: 'comment',
    description: 'Display a list of your most recent comments.',
    keywords: ['recent', 'comments'],
    attributes: { count: { type: 'number', default: 5 } },
  }),
  dynamicBlock({
    name: 'navigation',
    title: 'Navigation',
    category: 'design',
    icon: 'navigation',
    description: 'Display a navigation menu.',
    keywords: ['menu', 'links'],
    attributes: {
      location: { type: 'string', default: 'primary' },
      menuSlug: { type: 'string', default: '' },
    },
  }),
  dynamicBlock({
    name: 'siteTitle',
    title: 'Site Title',
    category: 'design',
    icon: 'site-title',
    description: 'Display the title of this site.',
    keywords: ['title', 'name'],
    attributes: {
      level: { type: 'number', default: 1 },
      link: { type: 'boolean', default: true },
    },
  }),
  dynamicBlock({
    name: 'siteTagline',
    title: 'Site Tagline',
    category: 'design',
    icon: 'site-tagline',
    description: 'Display the tagline of this site.',
    keywords: ['description', 'subtitle'],
    attributes: {},
  }),
  dynamicBlock({
    name: 'siteLogo',
    title: 'Site Logo',
    category: 'design',
    icon: 'site-logo',
    description: 'Display the logo of this site.',
    keywords: ['logo', 'brand'],
    attributes: { width: { type: 'number', default: 120 } },
  }),
  dynamicBlock({
    name: 'postTitle',
    title: 'Post Title',
    category: 'design',
    icon: 'post-title',
    description: 'Display the title of the current post.',
    keywords: ['title'],
    attributes: {
      level: { type: 'number', default: 2 },
      link: { type: 'boolean', default: true },
    },
  }),
  dynamicBlock({
    name: 'postDate',
    title: 'Post Date',
    category: 'design',
    icon: 'post-date',
    description: 'Display the publish date of the current post.',
    keywords: ['date', 'published'],
    attributes: { format: { type: 'string', default: '' } },
  }),
  dynamicBlock({
    name: 'postAuthor',
    title: 'Post Author',
    category: 'design',
    icon: 'post-author',
    description: 'Display the author of the current post.',
    keywords: ['author', 'byline'],
    attributes: {
      showAvatar: { type: 'boolean', default: false },
      link: { type: 'boolean', default: true },
    },
  }),
  dynamicBlock({
    name: 'postFeaturedImage',
    title: 'Post Featured Image',
    category: 'design',
    icon: 'post-featured-image',
    description: 'Display the featured image of the current post.',
    keywords: ['featured', 'image', 'thumbnail'],
    attributes: {
      size: { type: 'string', default: 'large' },
      link: { type: 'boolean', default: false },
    },
  }),
  dynamicBlock({
    name: 'postExcerpt',
    title: 'Post Excerpt',
    category: 'design',
    icon: 'post-excerpt',
    description: 'Display the excerpt of the current post.',
    keywords: ['excerpt', 'summary'],
    attributes: { length: { type: 'number', default: 55 } },
  }),
  dynamicBlock({
    name: 'postContent',
    title: 'Post Content',
    category: 'design',
    icon: 'post-content',
    description: 'Display the content of the current post.',
    keywords: ['content', 'body'],
    attributes: {},
  }),
  dynamicBlock({
    name: 'socialLinks',
    title: 'Social Links',
    icon: 'share',
    description: 'Display icons linking to your social profiles.',
    keywords: ['social', 'share', 'icons'],
    attributes: {
      // Comma-separated "service=url" pairs, e.g.
      // "x=https://x.com/you,github=https://github.com/you".
      links: { type: 'string', default: '' },
    },
  }),
  dynamicBlock({
    name: 'search',
    title: 'Search',
    icon: 'search',
    description: 'Display a search form.',
    keywords: ['find', 'form'],
    attributes: {
      label: { type: 'string', default: 'Search' },
      placeholder: { type: 'string', default: '' },
      buttonText: { type: 'string', default: 'Search' },
    },
  }),
  dynamicBlock({
    name: 'calendar',
    title: 'Calendar',
    icon: 'calendar',
    description: 'Display a calendar of your posts.',
    keywords: ['archive', 'month'],
    attributes: {
      // "YYYY-MM"; empty means the current month.
      month: { type: 'string', default: '' },
    },
  }),
  dynamicBlock({
    name: 'archives',
    title: 'Archives',
    icon: 'archive',
    description: 'Display a monthly archive of your posts.',
    keywords: ['archive', 'months'],
    attributes: {
      count: { type: 'number', default: 12 },
      showCount: { type: 'boolean', default: false },
    },
  }),
  dynamicBlock({
    name: 'tagCloud',
    title: 'Tag Cloud',
    icon: 'tag',
    description: 'Display your most used tags.',
    keywords: ['tags', 'cloud'],
    attributes: { count: { type: 'number', default: 30 } },
  }),
  dynamicBlock({
    name: 'categories',
    title: 'Categories',
    icon: 'category',
    description: 'Display a list of categories.',
    keywords: ['category', 'taxonomy'],
    attributes: {
      showCount: { type: 'boolean', default: false },
      hierarchical: { type: 'boolean', default: false },
    },
  }),
  dynamicBlock({
    name: 'loginOut',
    title: 'Login/out',
    icon: 'login',
    description: 'Display a login or logout link.',
    keywords: ['login', 'logout'],
    attributes: { redirect: { type: 'string', default: '' } },
  }),
  dynamicBlock({
    name: 'pageList',
    title: 'Page List',
    icon: 'page-list',
    description: 'Display a list of pages.',
    keywords: ['pages', 'menu'],
    attributes: { count: { type: 'number', default: 20 } },
  }),
];

for (const definition of DYNAMIC) registerBlockType(definition);

/**
 * Block variations: named presets of an existing block (attributes plus an
 * optional inner-block template) shown in the inserter next to the block.
 *
 * Plugin API: plugins register variations with this same function, e.g.
 *   registerBlockVariation('heading', {
 *     name: 'my-plugin/display', title: 'Display heading',
 *     description: '…', icon: 'heading', keywords: ['hero'],
 *     attributes: { level: 1 },
 *   });
 * Registering a variation whose name already exists for that block replaces
 * the previous one. There is no separate plugin-only registration path.
 */
export interface BlockTemplate {
  name: string;
  attributes?: Record<string, string | number | boolean>;
  innerBlocks?: BlockTemplate[];
}

export interface BlockVariation {
  name: string;
  title: string;
  description: string;
  icon: string;
  keywords: string[];
  attributes: Record<string, string | number | boolean>;
  innerBlocks?: BlockTemplate[];
  isDefault?: boolean;
}

const variations = new Map<string, BlockVariation[]>();

export function registerBlockVariation(blockName: string, variation: BlockVariation): BlockVariation {
  const list = variations.get(blockName) ?? [];
  const existing = list.findIndex((entry) => entry.name === variation.name);
  if (existing >= 0) list[existing] = variation;
  else list.push(variation);
  variations.set(blockName, list);
  return variation;
}

export function getBlockVariations(blockName: string): BlockVariation[] {
  return [...(variations.get(blockName) ?? [])];
}

/** All registered variations, keyed by block name. */
export function getAllBlockVariations(): Record<string, BlockVariation[]> {
  return Object.fromEntries([...variations.entries()].map(([name, list]) => [name, [...list]]));
}

export function getDefaultBlockVariation(blockName: string): BlockVariation | undefined {
  return variations.get(blockName)?.find((variation) => variation.isDefault);
}

function columnTemplate(width: string): BlockTemplate {
  return { name: 'column', attributes: { width }, innerBlocks: [{ name: 'paragraph' }] };
}

const CORE_VARIATIONS: [string, BlockVariation][] = [
  [
    'heading',
    {
      name: 'display',
      title: 'Display heading',
      description: 'A large heading for hero sections.',
      icon: 'heading',
      keywords: ['hero', 'display', 'large'],
      attributes: { level: 1, fontSize: 'xx-large' },
    },
  ],
  [
    'heading',
    {
      name: 'section',
      title: 'Section heading',
      description: 'A heading that introduces a section.',
      icon: 'heading',
      keywords: ['section'],
      attributes: { level: 2 },
      isDefault: true,
    },
  ],
  ...([1, 2, 3, 4, 5, 6] as const).map(
    (level): [string, BlockVariation] => [
      'heading',
      {
        name: `h${level}`,
        title: `Heading ${level}`,
        description: `A level ${level} heading.`,
        icon: 'heading',
        keywords: [`h${level}`],
        attributes: { level },
      },
    ],
  ),
  [
    'columns',
    {
      name: 'two-columns-equal',
      title: 'Two columns',
      description: 'Two columns of equal width.',
      icon: 'columns',
      keywords: ['layout', '50/50'],
      attributes: {},
      innerBlocks: [columnTemplate('50%'), columnTemplate('50%')],
      isDefault: true,
    },
  ],
  [
    'columns',
    {
      name: 'three-columns',
      title: 'Three columns',
      description: 'Three columns of equal width.',
      icon: 'columns',
      keywords: ['layout'],
      attributes: {},
      innerBlocks: [columnTemplate('33.33%'), columnTemplate('33.33%'), columnTemplate('33.33%')],
    },
  ],
  [
    'columns',
    {
      name: 'sidebar',
      title: 'Content + sidebar',
      description: 'A wide content column with a narrower sidebar.',
      icon: 'columns',
      keywords: ['layout', 'sidebar', '70/30'],
      attributes: {},
      innerBlocks: [columnTemplate('70%'), columnTemplate('30%')],
    },
  ],
  [
    'group',
    {
      name: 'stack',
      title: 'Stack',
      description: 'Arrange blocks vertically.',
      icon: 'group',
      keywords: ['vertical', 'column'],
      attributes: { layout: 'stack' },
      isDefault: true,
    },
  ],
  [
    'group',
    {
      name: 'row',
      title: 'Row',
      description: 'Arrange blocks horizontally.',
      icon: 'group',
      keywords: ['horizontal', 'flex'],
      attributes: { layout: 'row' },
    },
  ],
  [
    'group',
    {
      name: 'grid',
      title: 'Grid',
      description: 'Arrange blocks in a grid.',
      icon: 'group',
      keywords: ['grid', 'layout'],
      attributes: { layout: 'grid' },
    },
  ],
  [
    'buttons',
    {
      name: 'cta',
      title: 'Call to action',
      description: 'A single prominent button.',
      icon: 'buttons',
      keywords: ['cta', 'button'],
      attributes: {},
      innerBlocks: [{ name: 'button', attributes: { label: 'Get started', url: '' } }],
      isDefault: true,
    },
  ],
  [
    'queryLoop',
    {
      name: 'list',
      title: 'Post list',
      description: 'Posts in a vertical list.',
      icon: 'post-list',
      keywords: ['posts', 'list'],
      attributes: { layout: 'list', count: 6 },
      isDefault: true,
    },
  ],
  [
    'queryLoop',
    {
      name: 'grid',
      title: 'Post grid',
      description: 'Posts in a grid.',
      icon: 'post-list',
      keywords: ['posts', 'grid'],
      attributes: { layout: 'grid', count: 6 },
    },
  ],
  [
    'socialLinks',
    {
      name: 'social-profiles',
      title: 'Social profiles',
      description: 'Links to common social profiles; edit the URLs.',
      icon: 'share',
      keywords: ['social', 'profiles'],
      attributes: {
        links: 'x=https://x.com/,facebook=https://facebook.com/,instagram=https://instagram.com/',
      },
      isDefault: true,
    },
  ],
  ...(
    [
      ['small', 'Small spacer', 24],
      ['medium', 'Medium spacer', 48],
      ['large', 'Large spacer', 96],
      ['x-large', 'Extra large spacer', 160],
    ] as const
  ).map(
    ([name, title, height]): [string, BlockVariation] => [
      'spacer',
      {
        name,
        title,
        description: `White space, ${height}px tall.`,
        icon: 'resize-corner-ne',
        keywords: ['gap', 'space'],
        attributes: { height },
        isDefault: name === 'medium',
      },
    ],
  ),
];

for (const [blockName, variation] of CORE_VARIATIONS) registerBlockVariation(blockName, variation);

/** Pattern categories, analogous to registerBlockPatternCategory. */
export const PATTERN_CATEGORIES = [
  { name: 'featured', title: 'Featured' },
  { name: 'header', title: 'Headers' },
  { name: 'footer', title: 'Footers' },
  { name: 'banner', title: 'Banners' },
  { name: 'call-to-action', title: 'Call to Action' },
  { name: 'text', title: 'Text' },
  { name: 'gallery', title: 'Gallery' },
  { name: 'posts', title: 'Posts' },
  { name: 'about', title: 'About' },
  { name: 'services', title: 'Services' },
  { name: 'portfolio', title: 'Portfolio' },
  { name: 'team', title: 'Team' },
  { name: 'testimonials', title: 'Testimonials' },
  { name: 'contact', title: 'Contact' },
] as const;

export type PatternCategory = (typeof PATTERN_CATEGORIES)[number]['name'];

/**
 * Block locking. A block's props may carry:
 *   lock: { move?, remove?, edit? }        (object, or its JSON string form,
 *                                           since stored props are scalars)
 *   lockMove / lockRemove / lockEdit       (individual boolean props)
 *   templateLock: 'all' | 'insert' | 'contentOnly' | false
 *     'all'         — move, remove and edit are locked
 *     'contentOnly' — move and remove are locked, content stays editable
 *     'insert'      — only inserting new blocks is prevented (not an action
 *                     here), so move/remove/edit stay unlocked
 */
export interface BlockLock {
  move?: boolean;
  remove?: boolean;
  edit?: boolean;
}

export type BlockLockAction = 'move' | 'remove' | 'edit';

export const TEMPLATE_LOCK_VALUES = ['all', 'insert', 'contentOnly'] as const;

export type TemplateLock = (typeof TEMPLATE_LOCK_VALUES)[number] | false;

function lockFromObject(value: Record<string, unknown>): BlockLock {
  return {
    move: value.move === true,
    remove: value.remove === true,
    edit: value.edit === true,
  };
}

/** Normalize any supported lock representation in block props. */
export function parseBlockLock(props: Record<string, unknown> | undefined | null): BlockLock {
  if (!props) return {};
  // A bare BlockLock passed directly.
  if (typeof props.move === 'boolean' || typeof props.remove === 'boolean' || typeof props.edit === 'boolean') {
    return lockFromObject(props);
  }
  const lock: BlockLock = {};
  const raw = props.lock;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    Object.assign(lock, lockFromObject(raw as Record<string, unknown>));
  } else if (typeof raw === 'string' && raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(lock, lockFromObject(parsed as Record<string, unknown>));
      }
    } catch {
      // Unparseable lock strings lock nothing.
    }
  }
  if (props.lockMove === true) lock.move = true;
  if (props.lockRemove === true) lock.remove = true;
  if (props.lockEdit === true) lock.edit = true;
  if (props.templateLock === 'all') {
    lock.move = true;
    lock.remove = true;
    lock.edit = true;
  } else if (props.templateLock === 'contentOnly') {
    lock.move = true;
    lock.remove = true;
  }
  return lock;
}

export function isBlockLocked(
  props: Record<string, unknown> | undefined | null,
  action: BlockLockAction,
): boolean {
  return parseBlockLock(props)[action] === true;
}
