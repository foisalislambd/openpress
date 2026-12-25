/**
 * URL + HTML allowlist helpers shared by the public renderer and admin.
 * Pure functions (no DOM), so they run identically on server and client.
 *
 * sanitizeHtml is a small allowlist sanitizer in the spirit of WordPress
 * kses_post: known-safe tags only, attributes rebuilt from scratch (only
 * href/src/alt/title and numeric dimensions survive), URL schemes checked
 * after entity decoding. It is not a full HTML parser; anything it does not
 * positively recognise is escaped or dropped, never passed through raw.
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  Tab: '\t',
  NewLine: '\n',
  colon: ':',
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-zA-Z]+);?/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Returns the URL if it is safe to put in an href, else undefined.
 * Allows http/https/mailto/tel, root-relative paths, fragments, queries and
 * plain relative paths. Rejects javascript:/data:/vbscript:/file: and
 * protocol-relative //host URLs, including entity/control-char disguises.
 */
export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = decodeEntities(value).replace(/[\u0000-\u0020\u007f]/g, '');
  if (!url || url.length > 4096) return undefined;
  if (url.startsWith('//') || url.startsWith('\\\\')) return undefined;
  if (url.startsWith('/') || url.startsWith('#') || url.startsWith('?')) return url;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    return name === 'http' || name === 'https' || name === 'mailto' || name === 'tel'
      ? url
      : undefined;
  }
  // Relative path: no scheme, no backslash tricks.
  if (url.includes('\\')) return undefined;
  return url;
}

/**
 * Safe URL for media src attributes (img/video/audio/source/track poster).
 * http/https and relative paths only; data: only for raster images when
 * allowDataImage is set (never SVG, which can carry script).
 */
export function safeMediaUrl(
  value: unknown,
  options: { allowDataImage?: boolean } = {},
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = decodeEntities(value).replace(/[\u0000-\u0020\u007f]/g, '');
  if (!url || url.length > 8192) return undefined;
  if (options.allowDataImage && /^data:image\/(png|jpe?g|gif|webp|avif);/i.test(url)) {
    return url;
  }
  if (url.startsWith('//') || url.startsWith('\\\\')) return undefined;
  if (url.startsWith('/')) return url;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    return name === 'http' || name === 'https' ? url : undefined;
  }
  if (url.includes('\\')) return undefined;
  return url;
}

/**
 * Maps a user-supplied embed URL to an allowlisted provider iframe src
 * (YouTube privacy-enhanced host, Vimeo player). Returns undefined for
 * anything else; callers should render a plain link instead of an iframe.
 */
export function embedIframeSrc(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(decodeEntities(value).trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const host = parsed.hostname.toLowerCase();
  const id = /^[A-Za-z0-9_-]{1,64}$/;
  if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
    const v = parsed.searchParams.get('v');
    if (parsed.pathname === '/watch' && v && id.test(v)) {
      return `https://www.youtube-nocookie.com/embed/${v}`;
    }
    const match = /^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{1,64})$/.exec(parsed.pathname);
    if (match) return `https://www.youtube-nocookie.com/embed/${match[1]}`;
    return undefined;
  }
  if (host === 'youtu.be') {
    const match = /^\/([A-Za-z0-9_-]{1,64})$/.exec(parsed.pathname);
    if (match) return `https://www.youtube-nocookie.com/embed/${match[1]}`;
    return undefined;
  }
  if (host === 'vimeo.com' || host === 'www.vimeo.com') {
    const match = /^\/(\d{1,20})$/.exec(parsed.pathname);
    if (match) return `https://player.vimeo.com/video/${match[1]}`;
    return undefined;
  }
  if (host === 'player.vimeo.com') {
    const match = /^\/video\/(\d{1,20})$/.exec(parsed.pathname);
    if (match) return `https://player.vimeo.com/video/${match[1]}`;
    return undefined;
  }
  return undefined;
}

const ALLOWED_TAGS = new Set([
  'a', 'p', 'br', 'hr', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'sub', 'sup',
  'mark', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'span', 'div',
  'h2', 'h3', 'h4', 'h5', 'h6', 'figure', 'figcaption', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

/** Tags whose *contents* are dropped too, not just the tag itself. */
const DROP_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'form',
  'textarea', 'select', 'button', 'template', 'noscript', 'title', 'head',
  'link', 'meta', 'base', 'frame', 'frameset', 'audio', 'video', 'source',
  'track', 'input', 'keygen', 'menuitem',
]);

function attrValue(attrs: string, name: string): string | undefined {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`,
    'i',
  ).exec(attrs);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function numericAttr(attrs: string, name: string): string {
  const raw = attrValue(attrs, name);
  if (!raw || !/^\d{1,5}$/.test(raw.trim())) return '';
  return ` ${name}="${raw.trim()}"`;
}

function renderOpenTag(tag: string, attrs: string): string {
  if (tag === 'a') {
    const href = safeUrl(attrValue(attrs, 'href') ?? '');
    const title = attrValue(attrs, 'title');
    const titleAttr = title ? ` title="${escapeAttr(decodeEntities(title))}"` : '';
    return href ? `<a href="${escapeAttr(href)}"${titleAttr}>` : `<a${titleAttr}>`;
  }
  if (tag === 'img') {
    const src = safeMediaUrl(attrValue(attrs, 'src') ?? '', { allowDataImage: true });
    if (!src) return '';
    const alt = attrValue(attrs, 'alt') ?? '';
    const title = attrValue(attrs, 'title');
    const titleAttr = title ? ` title="${escapeAttr(decodeEntities(title))}"` : '';
    return `<img src="${escapeAttr(src)}" alt="${escapeAttr(decodeEntities(alt))}"${titleAttr}${numericAttr(attrs, 'width')}${numericAttr(attrs, 'height')} loading="lazy">`;
  }
  if (tag === 'td' || tag === 'th') {
    return `<${tag}${numericAttr(attrs, 'colspan')}${numericAttr(attrs, 'rowspan')}>`;
  }
  if (tag === 'ol') {
    return `<ol${numericAttr(attrs, 'start')}>`;
  }
  return `<${tag}>`;
}

/**
 * Allowlist-sanitizes author HTML (custom-HTML blocks, HTML widgets).
 * Contributors therefore never get unfiltered HTML: scripts, event
 * handlers, forms, iframes, styles and unsafe URL schemes are removed.
 */
export function sanitizeHtml(html: unknown): string {
  const input = String(html ?? '').replace(/\u0000/g, '').slice(0, 100_000);
  const withoutComments = input.replace(/<!--[\s\S]*?-->/g, '');
  const tagPattern = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g;
  let output = '';
  let lastIndex = 0;
  let dropUntil: string | null = null;
  let dropDepth = 0;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(withoutComments)) !== null) {
    const [full, closingSlash, rawTag, attrs] = match;
    const tag = rawTag.toLowerCase();
    const textBefore = withoutComments.slice(lastIndex, match.index);
    lastIndex = match.index + full.length;
    if (dropUntil) {
      if (tag === dropUntil) {
        if (closingSlash) {
          dropDepth -= 1;
          if (dropDepth <= 0) dropUntil = null;
        } else if (!full.endsWith('/>')) {
          dropDepth += 1;
        }
      }
      continue;
    }
    output += escapeText(decodeEntities(textBefore));
    if (DROP_CONTENT_TAGS.has(tag)) {
      const voidDrop = ['input', 'link', 'meta', 'base', 'embed', 'source', 'track', 'keygen', 'menuitem', 'frame'].includes(tag);
      if (!closingSlash && !full.endsWith('/>') && !voidDrop) {
        dropUntil = tag;
        dropDepth = 1;
      }
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;
    if (closingSlash) {
      if (!VOID_TAGS.has(tag)) output += `</${tag}>`;
      continue;
    }
    output += renderOpenTag(tag, attrs);
  }
  if (!dropUntil) {
    output += escapeText(decodeEntities(withoutComments.slice(lastIndex)));
  }
  return output;
}
