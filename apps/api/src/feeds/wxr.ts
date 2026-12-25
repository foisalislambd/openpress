export interface WxrTerm {
  slug: string;
  name: string;
}

export type WxrCommentStatus = 'PENDING' | 'APPROVED' | 'SPAM' | 'TRASHED';

export interface WxrComment {
  wpId?: string;
  parent?: string;
  author: string;
  email: string;
  content: string;
  /** Site-local naive datetime as exported (`wp:comment_date`). */
  date: string;
  /** UTC datetime as exported (`wp:comment_date_gmt`), when present. */
  dateGmt?: string;
  status: WxrCommentStatus;
  /** Backwards-compatible shorthand for `status === 'APPROVED'`. */
  approved: boolean;
}

export interface WxrItem {
  title: string;
  slug: string;
  type: 'POST' | 'PAGE';
  status: 'DRAFT' | 'PENDING' | 'PUBLISHED' | 'SCHEDULED' | 'TRASHED';
  visibility: 'PUBLIC' | 'PRIVATE' | 'PASSWORD';
  excerpt: string;
  blocks: unknown[];
  categories: WxrTerm[];
  tags: WxrTerm[];
  password?: string;
  /** Pre-hashed password, set when the bundle is queued so no plaintext is stored. */
  passwordHash?: string;
  sticky?: boolean;
  wpId?: string;
  author?: string;
  /** Site-local naive datetime (`wp:post_date`). */
  date?: string;
  /** UTC datetime (`wp:post_date_gmt`); preferred over `date` when present. */
  dateGmt?: string;
  link?: string;
  featuredId?: string;
  meta?: { key: string; value: string }[];
  comments?: WxrComment[];
  /** Non-fatal fidelity notes (truncation, dropped embeds, invalid dates). */
  warnings?: string[];
}

export interface WxrAttachment {
  wpId: string;
  url: string;
  title: string;
  filename: string;
}

export interface WxrMenuItem {
  title: string;
  url: string;
  order: number;
}

export interface WxrBundle {
  items: WxrItem[];
  attachments: WxrAttachment[];
  menuItems: WxrMenuItem[];
  warnings?: string[];
}

/** Import caps. A hostile or broken export must not exhaust CPU, disk, or DB. */
export const WXR_LIMITS = {
  items: 5000,
  attachments: 1000,
  menuItems: 200,
  commentsPerItem: 1000,
  metaPerItem: 100,
  termsPerItem: 50,
  titleChars: 500,
  excerptChars: 10_000,
  slugChars: 200,
  commentChars: 10_000,
  metaKeyChars: 80,
  metaValueChars: 5000,
  /** Per-post `content:encoded` budget; anything past it is cut with a warning. */
  contentChars: 2_000_000,
  blocksPerItem: 2000,
} as const;

const BLOCK_MARK = 'openpress-blocks:';

export function xmlEscape(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cdata(value: string) {
  return `<![CDATA[${value.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®',
  trade: '™', deg: '°', middot: '·', bull: '•', eacute: 'é', agrave: 'à',
  ccedil: 'ç', ouml: 'ö', uuml: 'ü', auml: 'ä', szlig: 'ß', ntilde: 'ñ',
};

export function decodeEntities(value: string) {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function decodeXml(value: string) {
  return decodeEntities(value);
}

function stripCdata(value: string) {
  const trimmed = value.trim();
  const match = trimmed.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  return match ? match[1] : value;
}

/**
 * First `<name>...</name>` value in `source`, found with index scans instead
 * of a backtracking regex so a crafted export cannot make parsing quadratic.
 */
function tag(source: string, name: string) {
  const lower = source.toLowerCase();
  const open = `<${name.toLowerCase()}`;
  let at = lower.indexOf(open);
  while (at >= 0) {
    const after = source[at + open.length];
    if (after === '>' || after === ' ' || after === '\t' || after === '\n' || after === '\r') break;
    at = lower.indexOf(open, at + 1);
  }
  if (at < 0) return '';
  const openEnd = source.indexOf('>', at);
  if (openEnd < 0) return '';
  if (source[openEnd - 1] === '/') return '';
  const close = lower.indexOf(`</${name.toLowerCase()}>`, openEnd + 1);
  if (close < 0) return '';
  return decodeXml(stripCdata(source.slice(openEnd + 1, close).trim()));
}

/** Inner XML of every `<name>...</name>` section, via linear scans. */
function sections(source: string, name: string, cap: number): string[] {
  const lower = source.toLowerCase();
  const open = `<${name.toLowerCase()}`;
  const closeTag = `</${name.toLowerCase()}>`;
  const found: string[] = [];
  let at = lower.indexOf(open);
  while (at >= 0 && found.length < cap) {
    const after = source[at + open.length];
    if (after !== '>' && after !== ' ' && after !== '\t' && after !== '\n' && after !== '\r') {
      at = lower.indexOf(open, at + 1);
      continue;
    }
    const openEnd = source.indexOf('>', at);
    if (openEnd < 0) break;
    const close = lower.indexOf(closeTag, openEnd + 1);
    if (close < 0) break;
    found.push(source.slice(openEnd + 1, close));
    at = lower.indexOf(open, close + closeTag.length);
  }
  return found;
}

/**
 * WordPress status + password to OpenPress status/visibility. Private wins
 * over password (visibility is a single field): a private+password post must
 * never become published, and pending/trash/draft keep their status.
 */
export function mapStatus(
  status: string,
  password?: string | boolean,
): Pick<WxrItem, 'status' | 'visibility'> {
  const normalized = status.trim().toLowerCase();
  const hasPassword = password === true || (typeof password === 'string' && password.length > 0);
  if (normalized === 'private') return { status: 'PUBLISHED', visibility: 'PRIVATE' };
  // A trashed post's password is meaningless; never carry PASSWORD (or a
  // publishable visibility) out of the trash.
  if (normalized === 'trash') return { status: 'TRASHED', visibility: 'PUBLIC' };
  const visibility: WxrItem['visibility'] = hasPassword ? 'PASSWORD' : 'PUBLIC';
  switch (normalized) {
    case 'publish':
      return { status: 'PUBLISHED', visibility };
    case 'future':
      return { status: 'SCHEDULED', visibility };
    case 'pending':
      return { status: 'PENDING', visibility };
    default:
      return { status: 'DRAFT', visibility };
  }
}

/** Alias used by importers/tests; same mapper as {@link mapStatus}. */
export const mapWxrStatus = mapStatus;

/** `wp:comment_approved` values: `1`, `0`, `spam`, `trash` (plus words). */
export function mapCommentStatus(approved: string): WxrCommentStatus {
  const value = approved.trim().toLowerCase();
  if (value === '1' || value === 'approve' || value === 'approved') return 'APPROVED';
  if (value === 'spam') return 'SPAM';
  if (value === 'trash' || value === 'trashed' || value === 'delete' || value === 'deleted') {
    return 'TRASHED';
  }
  return 'PENDING';
}

const RESERVED_META_KEYS = new Set([
  'wxrId', 'wxr_id', 'emdashId', 'importId', 'password', 'passwordHash',
  'authorId', 'siteId', 'role', 'capabilities', 'slug', 'status', 'visibility',
]);

/**
 * Meta keys an import may never write: private (`_`-prefixed) keys, the
 * import-identity keys used to match re-imports, and core-owned fields.
 */
export function isReservedMetaKey(key: string) {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith('_')) return true;
  if (RESERVED_META_KEYS.has(trimmed)) return true;
  if (/^openpress/i.test(trimmed)) return true;
  return !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(trimmed);
}

/* ------------------------------------------------------------------ */
/* content:encoded HTML -> OpenPress blocks                            */
/*                                                                     */
/* Block shape matches the stored BlockNode JSON used by the editor    */
/* and renderers: { id, type, props, content: Inline[], children }.    */
/* Inline nodes are { type:'text', text, styles } and                  */
/* { type:'link', href, content:[text...] }.                           */
/* ------------------------------------------------------------------ */

interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: (HtmlNode | string)[];
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'col']);
const DROP_WITH_CONTENT = new Set(['script', 'style', 'noscript', 'template', 'form', 'object', 'select', 'textarea', 'button', 'svg', 'canvas']);
const MAX_HTML_NODES = 20_000;
const MAX_HTML_DEPTH = 64;

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of source.matchAll(re)) {
    const name = match[1].toLowerCase();
    if (name in attrs) continue;
    attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

/** Small forgiving HTML tree builder; no external parser dependency. */
function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: '#root', attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  let nodes = 0;
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+|</g;
  for (const match of html.matchAll(tokenRe)) {
    const token = match[0];
    const parent = stack[stack.length - 1];
    if (token.startsWith('<!--')) {
      // Gutenberg block delimiters are handled before parsing; other
      // comments carry no content.
      continue;
    }
    if (token.startsWith('<![CDATA[')) {
      parent.children.push(token.slice(9, -3));
      continue;
    }
    if (token.startsWith('<!')) continue;
    if (!token.startsWith('<') || token === '<') {
      parent.children.push(decodeEntities(token));
      continue;
    }
    const closing = token.startsWith('</');
    const nameMatch = token.match(/^<\/?([a-zA-Z][a-zA-Z0-9-]*)/);
    if (!nameMatch) continue;
    const name = nameMatch[1].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    nodes += 1;
    if (nodes > MAX_HTML_NODES) break;
    // Implied end tags for the common WordPress shapes.
    if ((name === 'p' || name === 'li' || name === 'tr') && parent.tag === name) stack.pop();
    if ((name === 'td' || name === 'th') && (parent.tag === 'td' || parent.tag === 'th')) stack.pop();
    const selfClosing = /\/\s*>$/.test(token) || VOID_TAGS.has(name);
    const attrSource = token.slice(nameMatch[0].length, token.endsWith('/>') ? -2 : -1);
    const node: HtmlNode = { tag: name, attrs: parseAttrs(attrSource), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing && stack.length <= MAX_HTML_DEPTH) stack.push(node);
  }
  return root;
}

function textOf(node: HtmlNode | string): string {
  if (typeof node === 'string') return node;
  if (DROP_WITH_CONTENT.has(node.tag)) return '';
  if (node.tag === 'br') return '\n';
  return node.children.map(textOf).join('');
}

export function safeImportUrl(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed.length > 2000) return '';
  if (/[\u0000-\u0020\\]/.test(trimmed)) return '';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (trimmed.startsWith('#')) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      return url.toString();
    }
  } catch {
    return '';
  }
  return '';
}

/** First path segments an import or redirect may never claim. */
export const RESERVED_PATH_SEGMENTS = new Set([
  'admin', 'api', 'login', 'logout', 'register', 'wp-admin', 'wp-login.php',
  'wp-json', 'uploads', '_next', 'feed', 'sitemap.xml', 'robots.txt',
  'category', 'tag', 'search', 'author', 'preview',
]);

/**
 * A safe site-internal path: single leading slash, no protocol-relative
 * `//host`, no backslashes or traversal, and not a reserved route.
 */
export function isSafeInternalPath(path: string | undefined): boolean {
  const value = (path ?? '').trim();
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (value.length > 500 || /[\u0000-\u0020\\]/.test(value)) return false;
  if (value.includes('..') || value.includes('://')) return false;
  const first = value.split('/').filter(Boolean)[0]?.toLowerCase() ?? '';
  return !RESERVED_PATH_SEGMENTS.has(first);
}

type Inline = Record<string, unknown>;

function pushText(out: Inline[], text: string, styles: Record<string, boolean>) {
  if (!text) return;
  // Chunk very long runs so a single inline node stays editor-sized.
  for (let at = 0; at < text.length; at += 10_000) {
    out.push({ type: 'text', text: text.slice(at, at + 10_000), styles: { ...styles } });
  }
}

function inlineOf(children: (HtmlNode | string)[], styles: Record<string, boolean> = {}): Inline[] {
  const out: Inline[] = [];
  for (const child of children) {
    if (typeof child === 'string') {
      pushText(out, child.replace(/\s+/g, ' '), styles);
      continue;
    }
    if (DROP_WITH_CONTENT.has(child.tag)) continue;
    switch (child.tag) {
      case 'br':
        pushText(out, '\n', styles);
        break;
      case 'strong':
      case 'b':
        out.push(...inlineOf(child.children, { ...styles, bold: true }));
        break;
      case 'em':
      case 'i':
        out.push(...inlineOf(child.children, { ...styles, italic: true }));
        break;
      case 'code':
      case 'kbd':
      case 'samp':
        out.push(...inlineOf(child.children, { ...styles, code: true }));
        break;
      case 's':
      case 'del':
      case 'strike':
        out.push(...inlineOf(child.children, { ...styles, strike: true }));
        break;
      case 'u':
      case 'ins':
        out.push(...inlineOf(child.children, { ...styles, underline: true }));
        break;
      case 'a': {
        const href = safeImportUrl(child.attrs.href);
        const inner = inlineOf(child.children, styles);
        if (href && inner.length) out.push({ type: 'link', href, content: inner });
        else out.push(...inner);
        break;
      }
      case 'img': {
        const alt = (child.attrs.alt ?? '').trim();
        if (alt) pushText(out, alt, styles);
        break;
      }
      default:
        out.push(...inlineOf(child.children, styles));
    }
  }
  return out;
}

function inlineHasText(inline: Inline[]) {
  return inline.some((node) => {
    if (typeof node.text === 'string' && node.text.trim()) return true;
    return Array.isArray(node.content) && inlineHasText(node.content as Inline[]);
  });
}

function trimInline(inline: Inline[]): Inline[] {
  const copy = inline.map((node) => ({ ...node }));
  while (copy.length && typeof copy[0].text === 'string') {
    copy[0].text = (copy[0].text as string).replace(/^\s+/, '');
    if (copy[0].text) break;
    copy.shift();
  }
  while (copy.length && typeof copy[copy.length - 1].text === 'string') {
    const last = copy[copy.length - 1];
    last.text = (last.text as string).replace(/\s+$/, '');
    if (last.text) break;
    copy.pop();
  }
  return copy;
}

interface BlockBuilder {
  blocks: Record<string, unknown>[];
  counter: number;
  warnings: string[];
}

function makeBlock(
  builder: BlockBuilder,
  type: string,
  props: Record<string, string | number | boolean>,
  content: Inline[],
  children: Record<string, unknown>[] = [],
): Record<string, unknown> {
  builder.counter += 1;
  return { id: `wxr-${builder.counter}`, type, props, content, children };
}

function imageBlock(builder: BlockBuilder, img: HtmlNode, caption = ''): Record<string, unknown> | null {
  const srcsetFirst = (img.attrs.srcset ?? '').split(',')[0]?.trim().split(/\s+/)[0];
  const url = safeImportUrl(img.attrs.src || img.attrs['data-src'] || srcsetFirst);
  if (!url) return null;
  return makeBlock(builder, 'image', {
    url,
    alt: (img.attrs.alt ?? '').slice(0, 500),
    caption: caption.slice(0, 1000),
  }, []);
}

function findFirst(node: HtmlNode, tagName: string): HtmlNode | null {
  for (const child of node.children) {
    if (typeof child === 'string') continue;
    if (child.tag === tagName) return child;
    const nested = findFirst(child, tagName);
    if (nested) return nested;
  }
  return null;
}

function listBlock(builder: BlockBuilder, node: HtmlNode): Record<string, unknown> {
  const ordered = node.tag === 'ol';
  const items: Record<string, unknown>[] = [];
  for (const child of node.children) {
    if (typeof child === 'string' || child.tag !== 'li') continue;
    const nestedLists = child.children.filter(
      (entry): entry is HtmlNode => typeof entry !== 'string' && (entry.tag === 'ul' || entry.tag === 'ol'),
    );
    const own = child.children.filter(
      (entry) => typeof entry === 'string' || (entry.tag !== 'ul' && entry.tag !== 'ol'),
    );
    const nested = nestedLists.map((list) => listBlock(builder, list));
    items.push(
      makeBlock(builder, ordered ? 'numberedListItem' : 'bulletListItem', {}, trimInline(inlineOf(own)), nested),
    );
  }
  return makeBlock(builder, 'list', { ordered }, [], items);
}

function tableBlock(builder: BlockBuilder, node: HtmlNode): Record<string, unknown> {
  const rows: string[][] = [];
  const walk = (current: HtmlNode) => {
    for (const child of current.children) {
      if (typeof child === 'string') continue;
      if (child.tag === 'tr') {
        const cells = child.children
          .filter((cell): cell is HtmlNode => typeof cell !== 'string' && (cell.tag === 'td' || cell.tag === 'th'))
          .map((cell) => textOf(cell).replace(/\s+/g, ' ').trim().slice(0, 2000));
        if (cells.length) rows.push(cells.slice(0, 20));
        if (rows.length >= 200) return;
      } else {
        walk(child);
      }
    }
  };
  walk(node);
  return makeBlock(builder, 'table', { rows: JSON.stringify(rows) }, []);
}

const CONTAINER_TAGS = new Set([
  'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav',
  'span', 'center', 'body', 'html', '#root',
]);

function blocksFromChildren(
  builder: BlockBuilder,
  children: (HtmlNode | string)[],
  out: Record<string, unknown>[],
) {
  let pendingText: (HtmlNode | string)[] = [];
  const flushText = () => {
    if (!pendingText.length) return;
    // Classic-editor content: blank lines separate paragraphs.
    const raw = pendingText
      .map((entry) => (typeof entry === 'string' ? entry : textOf(entry)))
      .join('');
    const hasMarkup = pendingText.some((entry) => typeof entry !== 'string');
    if (!hasMarkup && raw.includes('\n')) {
      for (const part of raw.split(/\n\s*\n/)) {
        const text = part.replace(/\s+/g, ' ').trim();
        if (text) {
          const inline: Inline[] = [];
          pushText(inline, text, {});
          out.push(makeBlock(builder, 'paragraph', {}, inline));
        }
      }
    } else {
      const inline = trimInline(inlineOf(pendingText));
      if (inlineHasText(inline)) out.push(makeBlock(builder, 'paragraph', {}, inline));
    }
    pendingText = [];
  };

  for (const child of children) {
    if (typeof child === 'string') {
      if (child.trim() || pendingText.length) pendingText.push(child);
      continue;
    }
    const name = child.tag;
    if (DROP_WITH_CONTENT.has(name)) continue;
    if (/^h[1-6]$/.test(name)) {
      flushText();
      const inline = trimInline(inlineOf(child.children));
      if (inlineHasText(inline)) {
        out.push(makeBlock(builder, 'heading', { level: Number(name[1]) }, inline));
      }
    } else if (name === 'p') {
      flushText();
      // A paragraph wrapping an image becomes an image block; mixed
      // text+image paragraphs keep both, in order.
      let run: (HtmlNode | string)[] = [];
      const flushRun = () => {
        const inline = trimInline(inlineOf(run));
        if (inlineHasText(inline)) out.push(makeBlock(builder, 'paragraph', {}, inline));
        run = [];
      };
      const walkInline = (entries: (HtmlNode | string)[]) => {
        for (const entry of entries) {
          if (typeof entry !== 'string' && entry.tag === 'img') {
            flushRun();
            const block = imageBlock(builder, entry);
            if (block) out.push(block);
          } else if (typeof entry !== 'string' && entry.tag === 'a' && findFirst(entry, 'img')) {
            walkInline(entry.children);
          } else {
            run.push(entry);
          }
        }
      };
      walkInline(child.children);
      flushRun();
    } else if (name === 'ul' || name === 'ol') {
      flushText();
      out.push(listBlock(builder, child));
    } else if (name === 'blockquote') {
      flushText();
      const cite = findFirst(child, 'cite') ?? findFirst(child, 'footer');
      const bodyChildren = child.children.filter((entry) => entry !== cite);
      const paragraphs = bodyChildren.filter(
        (entry): entry is HtmlNode => typeof entry !== 'string' && entry.tag === 'p',
      );
      const inline = paragraphs.length
        ? paragraphs.flatMap((paragraph, index) => [
            ...(index ? [{ type: 'text', text: '\n\n', styles: {} }] : []),
            ...trimInline(inlineOf(paragraph.children)),
          ])
        : trimInline(inlineOf(bodyChildren));
      if (inlineHasText(inline)) {
        out.push(makeBlock(builder, 'quote', {
          citation: cite ? textOf(cite).replace(/\s+/g, ' ').trim().slice(0, 500) : '',
        }, inline));
      }
    } else if (name === 'pre') {
      flushText();
      const code = findFirst(child, 'code');
      const className = `${child.attrs.class ?? ''} ${code?.attrs.class ?? ''}`;
      const language = className.match(/language-([a-z0-9+#-]+)/i)?.[1] ?? '';
      const text = textOf(child).replace(/\n$/, '');
      if (text.trim()) {
        const inline: Inline[] = [];
        pushText(inline, text, {});
        out.push(makeBlock(builder, 'codeBlock', { language }, inline));
      }
    } else if (name === 'figure') {
      flushText();
      const img = findFirst(child, 'img');
      const captionNode = findFirst(child, 'figcaption');
      const caption = captionNode ? textOf(captionNode).replace(/\s+/g, ' ').trim() : '';
      if (img) {
        const block = imageBlock(builder, img, caption);
        if (block) out.push(block);
      } else {
        blocksFromChildren(builder, child.children, out);
      }
    } else if (name === 'img') {
      flushText();
      const block = imageBlock(builder, child);
      if (block) out.push(block);
    } else if (name === 'hr') {
      flushText();
      out.push(makeBlock(builder, 'separator', {}, []));
    } else if (name === 'table') {
      flushText();
      out.push(tableBlock(builder, child));
    } else if (name === 'details') {
      flushText();
      const summary = findFirst(child, 'summary');
      const inner: Record<string, unknown>[] = [];
      blocksFromChildren(builder, child.children.filter((entry) => entry !== summary), inner);
      out.push(makeBlock(builder, 'details', {
        summary: summary ? textOf(summary).replace(/\s+/g, ' ').trim().slice(0, 200) : 'Details',
      }, [], inner));
    } else if (name === 'video' || name === 'audio') {
      flushText();
      const source = findFirst(child, 'source');
      const url = safeImportUrl(child.attrs.src || source?.attrs.src);
      if (url) out.push(makeBlock(builder, name, { url, caption: '' }, []));
    } else if (name === 'iframe') {
      flushText();
      const url = safeImportUrl(child.attrs.src);
      if (url && /^https?:\/\//.test(url)) out.push(makeBlock(builder, 'embed', { url }, []));
      else builder.warnings.push('Dropped an iframe embed with an unsafe or missing URL.');
    } else if (CONTAINER_TAGS.has(name)) {
      flushText();
      blocksFromChildren(builder, child.children, out);
    } else {
      // Inline-level markup at block level (a, strong, em, code, ...).
      pendingText.push(child);
    }
    if (out.length > WXR_LIMITS.blocksPerItem * 2) break;
  }
  flushText();
}

/**
 * Converts `content:encoded` HTML (classic or Gutenberg) into blocks,
 * preserving headings, inline links/emphasis, lists, images, quotes, code,
 * tables, and embeds. Nothing is flattened to plain text.
 */
export function blocksFromEncoded(encoded: string, warnings: string[] = []): unknown[] {
  const source = encoded ?? '';
  const marker = source.match(/<!--\s*openpress-blocks:([A-Za-z0-9+/=_-]+)\s*-->/);
  if (marker) {
    try {
      const parsed = JSON.parse(Buffer.from(marker[1], 'base64url').toString('utf8'));
      if (
        Array.isArray(parsed) &&
        parsed.every((block) => block && typeof block === 'object' && typeof block.type === 'string')
      ) {
        return parsed.slice(0, WXR_LIMITS.blocksPerItem);
      }
    } catch {
      /* fall through to HTML parsing */
    }
  }
  let html = source;
  if (html.length > WXR_LIMITS.contentChars) {
    warnings.push(
      `Post content exceeded ${WXR_LIMITS.contentChars} characters and was truncated on import.`,
    );
    html = html.slice(0, WXR_LIMITS.contentChars);
  }
  // Gutenberg delimiters: self-closing blocks become placeholders, paired
  // delimiters are removed so their inner HTML parses as ordinary markup.
  html = html.replace(
    /<!--\s*wp:([a-z0-9/_-]+)(\s+\{[\s\S]*?\})?\s*\/-->/gi,
    (_whole, name: string, attrs?: string) => {
      const short = name.split('/').pop();
      if (short === 'separator') return '<hr />';
      if (short === 'spacer') return '<hr />';
      if (short === 'embed' || short === 'video' || short === 'audio') {
        try {
          const parsed = JSON.parse((attrs ?? '').trim() || '{}') as { url?: string };
          const url = safeImportUrl(parsed.url);
          if (url) return `<iframe src="${xmlEscape(url)}"></iframe>`;
        } catch {
          /* no usable embed URL */
        }
        warnings.push(`Dropped a self-closing wp:${name} block with no usable URL.`);
        return '';
      }
      warnings.push(`Dropped a self-closing wp:${name} block that has no HTML form.`);
      return '';
    },
  );
  html = html.replace(/<!--\s*\/?wp:[a-z0-9/_-]+(\s+\{[\s\S]*?\})?\s*-->/gi, '');
  // WordPress "more" / nextpage markers carry no block content.
  html = html.replace(/<!--\s*(more|nextpage)(\s[^>]*)?-->/gi, '');

  const builder: BlockBuilder = { blocks: [], counter: 0, warnings };
  const blocks: Record<string, unknown>[] = [];
  blocksFromChildren(builder, parseHtml(html).children, blocks);
  if (blocks.length > WXR_LIMITS.blocksPerItem) {
    warnings.push(
      `Post produced more than ${WXR_LIMITS.blocksPerItem} blocks; the rest were dropped on import.`,
    );
    return blocks.slice(0, WXR_LIMITS.blocksPerItem);
  }
  return blocks;
}

function terms(itemXml: string, domain: string): WxrTerm[] {
  const found: WxrTerm[] = [];
  const re = new RegExp(`<category([^>]*)domain="${domain}"([^>]*)>([\\s\\S]*?)</category>`, 'gi');
  for (const match of itemXml.matchAll(re)) {
    if (found.length >= WXR_LIMITS.termsPerItem) break;
    const attrs = `${match[1]} ${match[2]}`;
    const nice = attrs.match(/nicename="([^"]*)"/i)?.[1] ?? '';
    const name = (decodeXml(stripCdata(match[3].trim())) || nice).slice(0, 200);
    const slug = (decodeXml(nice) || name).slice(0, WXR_LIMITS.slugChars);
    if (slug) found.push({ slug, name });
  }
  return found;
}

function postMeta(raw: string) {
  const meta: { key: string; value: string }[] = [];
  for (const section of sections(raw, 'wp:postmeta', WXR_LIMITS.metaPerItem)) {
    const key = tag(section, 'wp:meta_key').slice(0, WXR_LIMITS.metaKeyChars);
    const value = tag(section, 'wp:meta_value').slice(0, WXR_LIMITS.metaValueChars);
    if (key) meta.push({ key, value });
  }
  return meta;
}

function commentsOf(raw: string): WxrComment[] {
  const comments: WxrComment[] = [];
  for (const section of sections(raw, 'wp:comment', WXR_LIMITS.commentsPerItem)) {
    const status = mapCommentStatus(tag(section, 'wp:comment_approved'));
    comments.push({
      wpId: tag(section, 'wp:comment_id') || undefined,
      parent: tag(section, 'wp:comment_parent') || undefined,
      author: tag(section, 'wp:comment_author').slice(0, 200),
      email: tag(section, 'wp:comment_author_email').slice(0, 320),
      content: tag(section, 'wp:comment_content').slice(0, WXR_LIMITS.commentChars),
      date: tag(section, 'wp:comment_date'),
      dateGmt: tag(section, 'wp:comment_date_gmt') || undefined,
      status,
      approved: status === 'APPROVED',
    });
  }
  return comments;
}

export function parseWxrBundle(xml: string): WxrBundle {
  const items: WxrItem[] = [];
  const attachments: WxrAttachment[] = [];
  const menuItems: WxrMenuItem[] = [];
  const warnings: string[] = [];
  const itemCap = WXR_LIMITS.items + WXR_LIMITS.attachments + WXR_LIMITS.menuItems;
  const rawItems = sections(xml, 'item', itemCap + 1);
  if (rawItems.length > itemCap) {
    warnings.push(`Export contained more than ${itemCap} items; the rest were ignored.`);
  }
  for (const raw of rawItems.slice(0, itemCap)) {
    const postType = tag(raw, 'wp:post_type') || 'post';
    const title = (tag(raw, 'title') || 'Untitled').slice(0, WXR_LIMITS.titleChars);
    const wpId = tag(raw, 'wp:post_id').slice(0, 64);
    if (postType === 'attachment') {
      if (attachments.length >= WXR_LIMITS.attachments) continue;
      const url = tag(raw, 'wp:attachment_url').slice(0, 2000);
      if (url) {
        attachments.push({
          wpId,
          url,
          title,
          filename: (url.split('/').pop() || 'file').slice(0, 200),
        });
      }
      continue;
    }
    if (postType === 'nav_menu_item') {
      if (menuItems.length >= WXR_LIMITS.menuItems) continue;
      const meta = postMeta(raw);
      const url = (meta.find((row) => row.key === '_menu_item_url')?.value || tag(raw, 'link')).slice(0, 2000);
      if (title && url) {
        menuItems.push({ title, url, order: Number(tag(raw, 'wp:menu_order') || 0) || 0 });
      }
      continue;
    }
    if (postType !== 'post' && postType !== 'page') continue;
    if (items.length >= WXR_LIMITS.items) continue;
    const slug = (tag(raw, 'wp:post_name') || title).slice(0, WXR_LIMITS.slugChars);
    const postPassword = tag(raw, 'wp:post_password');
    const mapped = mapStatus(tag(raw, 'wp:status') || 'draft', postPassword);
    const meta = postMeta(raw);
    const itemWarnings: string[] = [];
    const blocks = blocksFromEncoded(tag(raw, 'content:encoded'), itemWarnings);
    items.push({
      title,
      slug,
      type: postType === 'page' ? 'PAGE' : 'POST',
      status: mapped.status,
      visibility: mapped.visibility,
      excerpt: tag(raw, 'excerpt:encoded').slice(0, WXR_LIMITS.excerptChars),
      blocks,
      categories: terms(raw, 'category'),
      tags: terms(raw, 'post_tag'),
      password: postPassword || undefined,
      sticky: tag(raw, 'wp:is_sticky') === '1',
      wpId: wpId || undefined,
      author: tag(raw, 'dc:creator').slice(0, 200) || undefined,
      date: tag(raw, 'wp:post_date') || undefined,
      dateGmt: tag(raw, 'wp:post_date_gmt') || undefined,
      link: tag(raw, 'link').slice(0, 2000) || undefined,
      featuredId: meta.find((row) => row.key === '_thumbnail_id')?.value,
      meta,
      comments: commentsOf(raw),
      warnings: itemWarnings.length ? itemWarnings : undefined,
    });
  }
  return { items, attachments, menuItems, warnings: warnings.length ? warnings : undefined };
}

export function parseWxr(xml: string): WxrItem[] {
  return parseWxrBundle(xml).items;
}

export function buildWxr(input: {
  siteTitle: string;
  siteUrl: string;
  items: WxrItem[];
}) {
  const siteUrl = input.siteUrl.replace(/\/$/, '');
  const body = input.items
    .map((item) => {
      const encoded = blocksToEncoded(item.blocks);
      // A password post exported without its plaintext password must not
      // re-import as public; export it as private instead.
      const wpStatus =
        item.visibility === 'PRIVATE' || (item.visibility === 'PASSWORD' && !item.password)
          ? 'private'
          : item.status === 'PUBLISHED'
            ? 'publish'
            : item.status === 'SCHEDULED'
              ? 'future'
              : item.status === 'TRASHED'
                ? 'trash'
                : item.status === 'PENDING'
                  ? 'pending'
                  : 'draft';
      const cats = item.categories
        .map(
          (term) =>
            `<category domain="category" nicename="${xmlEscape(term.slug)}">${cdata(term.name)}</category>`,
        )
        .join('');
      const tags = item.tags
        .map(
          (term) =>
            `<category domain="post_tag" nicename="${xmlEscape(term.slug)}">${cdata(term.name)}</category>`,
        )
        .join('');
      return `<item>
<title>${xmlEscape(item.title)}</title>
<link>${xmlEscape(`${siteUrl}/${item.slug}`)}</link>
<wp:post_id>${xmlEscape(item.wpId ?? '')}</wp:post_id>
<dc:creator>${cdata(item.author ?? '')}</dc:creator>
<wp:post_date>${xmlEscape(item.date ?? '')}</wp:post_date>
<wp:post_date_gmt>${xmlEscape(item.dateGmt ?? '')}</wp:post_date_gmt>
<wp:post_name>${xmlEscape(item.slug)}</wp:post_name>
<wp:post_type>${item.type === 'PAGE' ? 'page' : 'post'}</wp:post_type>
<wp:status>${wpStatus}</wp:status>
<wp:post_password>${xmlEscape(item.visibility === 'PASSWORD' ? item.password ?? '' : '')}</wp:post_password>
<wp:is_sticky>${item.sticky ? '1' : '0'}</wp:is_sticky>
<excerpt:encoded>${cdata(item.excerpt)}</excerpt:encoded>
<content:encoded>${cdata(encoded)}</content:encoded>
${cats}${tags}
</item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0"
  xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:wp="http://wordpress.org/export/1.2/">
<channel>
<title>${xmlEscape(input.siteTitle)}</title>
<link>${xmlEscape(siteUrl)}</link>
<description>OpenPress WXR export</description>
<wp:wxr_version>1.2</wp:wxr_version>
${body}
</channel>
</rss>`;
}

export function blocksToEncoded(blocks: unknown[]) {
  const marker = `<!--${BLOCK_MARK}${Buffer.from(JSON.stringify(blocks ?? [])).toString('base64url')}-->`;
  const text = plainText(blocks);
  return text ? `${marker}\n${text}` : marker;
}

function plainText(blocks: unknown[]): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  const walk = (nodes: unknown[]) => {
    for (const block of nodes) {
      if (!block || typeof block !== 'object') continue;
      const record = block as { content?: unknown; children?: unknown };
      if (Array.isArray(record.content)) {
        const inline = (nodes: unknown[]) => {
          for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            const entry = node as { text?: unknown; content?: unknown };
            if (typeof entry.text === 'string') parts.push(entry.text);
            if (Array.isArray(entry.content)) inline(entry.content);
          }
        };
        inline(record.content);
      }
      if (Array.isArray(record.children)) walk(record.children);
    }
  };
  walk(blocks);
  return parts.join(' ').trim();
}
