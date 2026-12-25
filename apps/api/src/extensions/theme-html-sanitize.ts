/**
 * Server-side copy of the theme-sdk HTML sanitizer
 * (packages/theme-sdk/src/templates.ts). The API package does not depend on
 * @openpress/theme-sdk, so the allowlist tokenizer is duplicated here; keep
 * the two implementations in sync. Template HTML served by the API is run
 * through sanitizeThemeHtml, and the web renderer sanitizes again after
 * substituting {{values}}, so neither layer trusts the other.
 */

/* --- HTML sanitizer -------------------------------------------------------
 * Hand-rolled tokenizer + allowlist. No regex stripping: tags and attributes
 * are parsed the way a browser tokenizes them (slash attribute separators,
 * unquoted/single-quoted values, comments, bogus comments, raw-text elements,
 * malformed nesting), then re-serialized from the allowlist only. Anything not
 * explicitly allowed is dropped or unwrapped, so parser differentials between
 * this code and a browser can only lose markup, never create active content:
 * the output contains no script-capable element or attribute at all.
 */

const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'article', 'aside', 'audio', 'b', 'blockquote', 'br', 'button',
  'caption', 'cite', 'code', 'col', 'colgroup', 'data', 'dd', 'details', 'dfn',
  'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img', 'li', 'main', 'mark', 'meter',
  'nav', 'ol', 'p', 'picture', 'pre', 'progress', 'q', 's', 'section', 'small',
  'source', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'time', 'track', 'tr', 'u', 'ul', 'video', 'wbr',
]);

const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'source', 'track', 'wbr']);

// Elements removed together with everything inside them.
const DROP_WITH_CONTENTS = new Set([
  'applet', 'form', 'frameset', 'head', 'math', 'object', 'select', 'svg',
  'template',
]);
// Raw-text elements: contents are text until the matching close tag, exactly
// as a browser tokenizes them (noscript included: scripting is on wherever
// this HTML is inserted). Also removed with contents.
const RAW_TEXT_DROP = new Set([
  'iframe', 'noembed', 'noframes', 'noscript', 'script', 'style', 'textarea',
  'title', 'xmp',
]);
// Void/empty elements that must never survive (meta refresh, base hijack,
// form controls, plugin embeds). Tag only; following siblings are kept.
const DROP_TAG_ONLY = new Set([
  'area', 'base', 'embed', 'frame', 'input', 'keygen', 'link', 'map', 'meta',
  'param',
]);

const GLOBAL_ATTRS = new Set(['class', 'dir', 'hidden', 'id', 'lang', 'role', 'tabindex', 'title']);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['download', 'href', 'hreflang', 'rel', 'target', 'type']),
  audio: new Set(['controls', 'loop', 'muted', 'preload', 'src']),
  blockquote: new Set(['cite']),
  button: new Set(['disabled', 'type']),
  col: new Set(['span']),
  data: new Set(['value']),
  details: new Set(['open']),
  img: new Set(['alt', 'decoding', 'height', 'loading', 'referrerpolicy', 'sizes', 'src', 'srcset', 'width']),
  li: new Set(['value']),
  meter: new Set(['high', 'low', 'max', 'min', 'optimum', 'value']),
  ol: new Set(['reversed', 'start', 'type']),
  progress: new Set(['max', 'value']),
  q: new Set(['cite']),
  source: new Set(['media', 'sizes', 'src', 'srcset', 'type']),
  td: new Set(['colspan', 'headers', 'rowspan']),
  th: new Set(['colspan', 'headers', 'rowspan', 'scope']),
  time: new Set(['datetime']),
  track: new Set(['default', 'kind', 'label', 'src', 'srclang']),
  video: new Set(['controls', 'height', 'loop', 'muted', 'playsinline', 'poster', 'preload', 'src', 'width']),
};
const BOOLEAN_ATTRS = new Set([
  'controls', 'default', 'disabled', 'hidden', 'loop', 'muted', 'open',
  'playsinline', 'reversed',
]);
const URL_ATTRS = new Set(['cite', 'href', 'poster', 'src']);
const IMAGE_URL_ATTRS = new Set(['poster', 'src']);
const REL_TOKENS = new Set([
  'alternate', 'author', 'bookmark', 'external', 'help', 'license', 'me',
  'next', 'nofollow', 'noopener', 'noreferrer', 'prev', 'search',
  'sponsored', 'tag', 'ugc',
]);

const NAMED_ENTITIES: Record<string, string> = {
  Tab: '\t', NewLine: '\n', excl: '!', quot: '"', num: '#', dollar: '$',
  percnt: '%', amp: '&', apos: "'", lpar: '(', rpar: ')', ast: '*',
  plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';',
  lt: '<', equals: '=', gt: '>', quest: '?', commat: '@', lsqb: '[',
  bsol: '\\', rsqb: ']', Hat: '^', lowbar: '_', grave: '`', lcub: '{',
  verbar: '|', rcub: '}', tilde: '~', nbsp: '\u00a0', iexcl: '¡',
  cent: '¢', pound: '£', curren: '¤', yen: '¥', brvbar: '¦', sect: '§',
  uml: '¨', copy: '©', ordf: 'ª', laquo: '«', not: '¬', shy: '\u00ad',
  reg: '®', macr: '¯', deg: '°', plusmn: '±', sup2: '²', sup3: '³',
  acute: '´', micro: 'µ', para: '¶', middot: '·', cedil: '¸', sup1: '¹',
  ordm: 'º', raquo: '»', frac14: '¼', frac12: '½', frac34: '¾',
  iquest: '¿', times: '×', divide: '÷', ensp: '\u2002', emsp: '\u2003',
  thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e',
  rlm: '\u200f', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’',
  sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', dagger: '†',
  Dagger: '‡', bull: '•', hellip: '…', permil: '‰', prime: '′',
  Prime: '″', lsaquo: '‹', rsaquo: '›', oline: '‾', frasl: '⁄',
  euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓',
  harr: '↔', minus: '−', lowast: '∗', radic: '√', infin: '∞',
  cap: '∩', cup: '∪', ne: '≠', equiv: '≡', le: '≤', ge: '≥',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε',
  theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', tau: 'τ',
  phi: 'φ', omega: 'ω', Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Delta: 'Δ',
  Theta: 'Θ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Omega: 'Ω',
  hearts: '♥', spades: '♠', clubs: '♣', diams: '♦', check: '✓',
  cross: '✗', star: '★',
};

export function decodeHtmlEntities(value: string): string {
  return String(value ?? '').replace(
    /&(#(?:[xX][0-9a-fA-F]+|[0-9]+);?|[A-Za-z][A-Za-z0-9]+;)/g,
    (whole, body: string) => {
      if (body.startsWith('#')) {
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = parseInt(body.slice(hex ? 2 : 1).replace(/;$/, ''), hex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          return '\ufffd';
        }
        return String.fromCodePoint(code);
      }
      const named = NAMED_ENTITIES[body.slice(0, -1)];
      return named ?? whole;
    },
  );
}

/** Escape a value for HTML text and for double/single/unquoted attributes. */
export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function cleanText(raw: string): string {
  // NUL and other C0 controls (except tab/newline/CR) never reach the output.
  return escapeText(decodeHtmlEntities(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''));
}

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'sms', 'tel']);

/**
 * Scheme check the way a browser resolves the URL: entities decoded first,
 * tab/newline removed everywhere, leading C0 controls/space trimmed. Relative
 * URLs, fragments and protocol-relative URLs are allowed. `data:` is allowed
 * only for raster images when `image` is set (never SVG, never text/html).
 */
export function isSafeThemeUrl(raw: string, options: { image?: boolean } = {}): boolean {
  const decoded = decodeHtmlEntities(String(raw ?? ''));
  const compact = decoded.replace(/[\u0000-\u0020\u007f]/g, '');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(compact);
  if (!scheme) return true;
  const name = scheme[1].toLowerCase();
  if (SAFE_SCHEMES.has(name)) return true;
  if (name === 'data' && options.image) {
    return /^data:image\/(?:png|jpe?g|gif|webp|avif|x-icon)[;,]/i.test(compact);
  }
  return false;
}

function cleanUrl(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000-\u0020\u007f]+/, '')
    .replace(/[\u0000-\u001f\u007f]/g, '');
}

function cleanSrcset(raw: string): string | null {
  const candidates: string[] = [];
  for (const part of decodeHtmlEntities(raw).split(',')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const [url, descriptor] = tokens;
    if (tokens.length > 2 || url.toLowerCase().startsWith('data:') || !isSafeThemeUrl(url, { image: true })) {
      return null;
    }
    if (descriptor !== undefined && !/^[0-9]+(?:\.[0-9]+)?[wx]$/.test(descriptor)) return null;
    candidates.push(descriptor ? `${cleanUrl(url)} ${descriptor}` : cleanUrl(url));
  }
  return candidates.length ? candidates.join(', ') : null;
}

interface ParsedAttr {
  name: string;
  value: string;
}

function renderAttrs(tag: string, attrs: ParsedAttr[], report: { active: boolean }): string {
  const allowed = TAG_ATTRS[tag];
  const seen = new Set<string>();
  const out: string[] = [];
  let targetBlank = false;
  let relIndex = -1;
  for (const attr of attrs) {
    const name = attr.name;
    if (seen.has(name)) continue; // first occurrence wins, as in a browser
    seen.add(name);
    if (name.startsWith('on') || name === 'style' || name === 'srcdoc' || name === 'formaction' || name === 'xlink:href') {
      report.active = true;
      continue;
    }
    const isDataOrAria = /^(?:aria|data)-[a-z0-9][a-z0-9-]*$/.test(name);
    if (!GLOBAL_ATTRS.has(name) && !allowed?.has(name) && !isDataOrAria) continue;
    const value = decodeHtmlEntities(attr.value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (BOOLEAN_ATTRS.has(name)) {
      out.push(` ${name}`);
      continue;
    }
    if (URL_ATTRS.has(name)) {
      if (!isSafeThemeUrl(attr.value, { image: IMAGE_URL_ATTRS.has(name) && (tag === 'img' || tag === 'source' || tag === 'video') })) {
        report.active = true;
        continue;
      }
      out.push(` ${name}="${escapeHtml(cleanUrl(attr.value))}"`);
      continue;
    }
    if (name === 'srcset') {
      const srcset = cleanSrcset(attr.value);
      if (srcset === null) {
        report.active = true;
        continue;
      }
      out.push(` srcset="${escapeHtml(srcset)}"`);
      continue;
    }
    if (name === 'target') {
      if (!/^(?:_blank|_self|_parent|_top|[A-Za-z][A-Za-z0-9_-]{0,40})$/.test(value)) continue;
      targetBlank = value === '_blank';
    } else if (name === 'rel') {
      const tokens = value.toLowerCase().split(/\s+/).filter((token) => REL_TOKENS.has(token));
      if (!tokens.length) continue;
      relIndex = out.length;
      out.push(` rel="${escapeHtml([...new Set(tokens)].join(' '))}"`);
      continue;
    } else if (name === 'type' && tag === 'button') {
      // A template button must never submit a host form it lands inside.
      out.push(' type="button"');
      continue;
    } else if (name === 'type' && tag === 'ol') {
      if (!/^[1aAiI]$/.test(value)) continue;
    } else if (name === 'dir') {
      if (!/^(?:ltr|rtl|auto)$/i.test(value)) continue;
    } else if (name === 'loading') {
      if (!/^(?:lazy|eager)$/i.test(value)) continue;
    } else if (name === 'decoding') {
      if (!/^(?:async|sync|auto)$/i.test(value)) continue;
    } else if (name === 'preload') {
      if (!/^(?:none|metadata|auto)$/i.test(value)) continue;
    } else if (name === 'referrerpolicy') {
      if (!/^(?:no-referrer|origin|same-origin|strict-origin|strict-origin-when-cross-origin)$/i.test(value)) continue;
    } else if (name === 'scope') {
      if (!/^(?:row|col|rowgroup|colgroup)$/i.test(value)) continue;
    } else if (name === 'kind') {
      if (!/^(?:subtitles|captions|descriptions|chapters|metadata)$/i.test(value)) continue;
    } else if (['colspan', 'rowspan', 'span'].includes(name)) {
      if (!/^[0-9]{1,3}$/.test(value)) continue;
    } else if (['width', 'height'].includes(name)) {
      if (!/^[0-9]{1,5}%?$/.test(value)) continue;
    } else if (['start', 'value'].includes(name) && (tag === 'ol' || tag === 'li')) {
      if (!/^-?[0-9]{1,9}$/.test(value)) continue;
    } else if (name === 'tabindex') {
      if (!/^-?[0-9]{1,5}$/.test(value)) continue;
    }
    const capped = value.slice(0, name === 'class' ? 500 : name === 'title' || name === 'alt' ? 1000 : 2000);
    out.push(` ${name}="${escapeHtml(capped)}"`);
  }
  if (tag === 'button' && !seen.has('type')) out.push(' type="button"');
  if (targetBlank) {
    if (relIndex >= 0) {
      const current = out[relIndex];
      const tokens = new Set(current.slice(' rel="'.length, -1).split(' '));
      tokens.add('noopener');
      tokens.add('noreferrer');
      out[relIndex] = ` rel="${[...tokens].join(' ')}"`;
    } else {
      out.push(' rel="noopener noreferrer"');
    }
  }
  return out.join('');
}

const WS = /[\t\n\f\r ]/;

function skipTagTail(html: string, index: number): number {
  // Skip to just past the next '>', respecting quoted attribute values.
  let i = index;
  while (i < html.length) {
    const ch = html[i];
    if (ch === '"' || ch === "'") {
      const end = html.indexOf(ch, i + 1);
      if (end < 0) return html.length;
      i = end + 1;
    } else if (ch === '>') {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return html.length;
}

function consumeRawText(html: string, index: number, tag: string): number {
  const lower = html.toLowerCase();
  const needle = `</${tag}`;
  let from = index;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) return html.length;
    const after = html[at + needle.length];
    if (after === undefined || WS.test(after) || after === '/' || after === '>') {
      return skipTagTail(html, at + needle.length);
    }
    from = at + needle.length;
  }
}

function consumeContainer(html: string, index: number, tag: string): number {
  // Drop a non-raw-text container with its contents, counting nested same-tag
  // elements. Anything misjudged here is still passed through the allowlist
  // afterwards, so an early exit cannot produce active content.
  const pattern = new RegExp(`<(/?)${tag}(?=[\\s/>])`, 'gi');
  pattern.lastIndex = index;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const tail = skipTagTail(html, match.index + match[0].length);
    if (match[1] === '/') {
      depth -= 1;
      if (depth === 0) return tail;
    } else if (!/\/\s*>$/.test(html.slice(match.index, tail))) {
      depth += 1;
    }
    pattern.lastIndex = tail;
  }
  return html.length;
}

function sanitizeInternal(html: string, report: { active: boolean }): string {
  const source = String(html ?? '');
  const out: string[] = [];
  const stack: string[] = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) {
      out.push(cleanText(source.slice(i)));
      break;
    }
    if (lt > i) out.push(cleanText(source.slice(i, lt)));
    i = lt;
    const next = source[i + 1] ?? '';
    if (next === '!') {
      if (source.startsWith('<!--', i)) {
        const end = source.indexOf('-->', i + 4);
        const bangEnd = source.indexOf('--!>', i + 4);
        if (bangEnd >= 0 && (end < 0 || bangEnd < end)) i = bangEnd + 4;
        else i = end < 0 ? source.length : end + 3;
      } else {
        // Doctype, CDATA and other declarations are bogus comments in HTML.
        i = skipTagTail(source, i + 2);
      }
      continue;
    }
    if (next === '?') {
      i = skipTagTail(source, i + 2);
      continue;
    }
    if (next === '/') {
      const nameMatch = /^<\/([A-Za-z][A-Za-z0-9-]*)/.exec(source.slice(i));
      if (!nameMatch) {
        i = skipTagTail(source, i + 2);
        continue;
      }
      const tag = nameMatch[1].toLowerCase();
      i = skipTagTail(source, i + nameMatch[0].length);
      const at = stack.lastIndexOf(tag);
      if (at >= 0) {
        while (stack.length > at) out.push(`</${stack.pop()}>`);
      }
      continue;
    }
    if (!/[A-Za-z]/.test(next)) {
      out.push('&lt;');
      i += 1;
      continue;
    }
    // Open tag.
    const nameMatch = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(source.slice(i)) as RegExpExecArray;
    const tag = nameMatch[1].toLowerCase();
    let j = i + nameMatch[0].length;
    const attrs: ParsedAttr[] = [];
    let selfClosing = false;
    let closed = false;
    while (j < source.length) {
      while (j < source.length && WS.test(source[j])) j += 1;
      if (j >= source.length) break;
      const ch = source[j];
      if (ch === '>') {
        j += 1;
        closed = true;
        break;
      }
      if (ch === '/') {
        if (source[j + 1] === '>') {
          selfClosing = true;
          closed = true;
          j += 2;
          break;
        }
        j += 1; // slash is an attribute separator: <img src=x/onerror=...>
        continue;
      }
      const nameStart = j;
      while (j < source.length && !WS.test(source[j]) && source[j] !== '=' && source[j] !== '/' && source[j] !== '>') j += 1;
      const attrName = source.slice(nameStart, j).toLowerCase();
      if (!attrName) {
        j += 1;
        continue;
      }
      while (j < source.length && WS.test(source[j])) j += 1;
      let value = '';
      if (source[j] === '=') {
        j += 1;
        while (j < source.length && WS.test(source[j])) j += 1;
        const quote = source[j];
        if (quote === '"' || quote === "'") {
          const end = source.indexOf(quote, j + 1);
          if (end < 0) {
            value = source.slice(j + 1);
            j = source.length;
          } else {
            value = source.slice(j + 1, end);
            j = end + 1;
          }
        } else {
          const valueStart = j;
          while (j < source.length && !WS.test(source[j]) && source[j] !== '>') j += 1;
          value = source.slice(valueStart, j);
        }
      }
      attrs.push({ name: attrName, value });
    }
    if (!closed) break; // EOF inside a tag: browsers drop the partial tag.
    i = j;
    if (tag === 'plaintext') {
      report.active = true;
      break; // everything after <plaintext> is text; drop it all
    }
    if (RAW_TEXT_DROP.has(tag)) {
      report.active = true;
      i = consumeRawText(source, i, tag);
      continue;
    }
    if (DROP_WITH_CONTENTS.has(tag)) {
      report.active = true;
      // Foreign elements (svg/math) honor self-closing; HTML containers don't.
      if (!(selfClosing && (tag === 'svg' || tag === 'math'))) {
        i = consumeContainer(source, i, tag);
      }
      continue;
    }
    if (DROP_TAG_ONLY.has(tag)) {
      report.active = true;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue; // unwrap unknown elements
    out.push(`<${tag}${renderAttrs(tag, attrs, report)}>`);
    if (!VOID_TAGS.has(tag)) stack.push(tag);
  }
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join('');
}

/** Allowlist-sanitize theme HTML. Safe to insert with innerHTML. */
export function sanitizeThemeHtml(html: string): string {
  return sanitizeInternal(html, { active: false });
}

/**
 * True when the source contains markup the sanitizer would remove for safety:
 * script-capable elements, event handlers, inline style, or unsafe URLs.
 */
export function themeTemplateHasActiveContent(source: string): boolean {
  const report = { active: false };
  sanitizeInternal(String(source ?? ''), report);
  return report.active;
}

/* --- Theme tokens ---------------------------------------------------------
 * Runtime-theme design tokens are interpolated into style objects by the web
 * renderer, so values are validated against per-token allowlists at install
 * time and again when manifests are merged/served.
 */

const COLOR_TOKENS = new Set([
  'background', 'surface', 'text', 'muted', 'accent', 'accentText',
  'headerBackground', 'headerText',
]);
const LENGTH_TOKENS = new Set(['radius', 'maxWidth']);
export const THEME_TOKEN_KEYS = new Set([...COLOR_TOKENS, ...LENGTH_TOKENS, 'font', 'layout']);

const NAMED_COLORS = new Set([
  'black', 'white', 'red', 'green', 'blue', 'yellow', 'orange', 'purple',
  'pink', 'brown', 'gray', 'grey', 'silver', 'gold', 'teal', 'navy', 'maroon',
  'olive', 'lime', 'aqua', 'fuchsia', 'coral', 'salmon', 'khaki', 'beige',
  'ivory', 'tan', 'turquoise', 'violet', 'indigo', 'crimson', 'transparent',
  'currentcolor',
]);

export function isValidThemeToken(key: string, value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  if (COLOR_TOKENS.has(key)) {
    if (/^#[0-9a-fA-F]{3,4}$/.test(value) || /^#[0-9a-fA-F]{6}$/.test(value) || /^#[0-9a-fA-F]{8}$/.test(value)) return true;
    if (NAMED_COLORS.has(value.toLowerCase())) return true;
    const fn = /^(?:rgb|rgba|hsl|hsla)\(([^()]*)\)$/.exec(value);
    return !!fn && /^[0-9.,%\s/deg]+$/.test(fn[1]);
  }
  if (LENGTH_TOKENS.has(key)) {
    if (value === '0') return true;
    if (/^[0-9]+(?:\.[0-9]+)?(?:px|rem|em|%|vw|vh|ch)$/.test(value)) return true;
    const fn = /^(?:clamp|min|max)\(([^()]*)\)$/.exec(value);
    return !!fn && fn[1].split(',').every((part) => isValidThemeToken(key, part.trim()));
  }
  if (key === 'font') return value === 'sans' || value === 'serif' || value === 'mono';
  if (key === 'layout') return value === 'cards' || value === 'list';
  return false;
}

/** Returns an error message, or null when every token is valid. */
export function validateThemeTokens(tokens: unknown): string | null {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
    return 'tokens must be an object';
  }
  for (const [key, value] of Object.entries(tokens as Record<string, unknown>)) {
    if (!THEME_TOKEN_KEYS.has(key)) return `Unknown theme token "${key}"`;
    if (!isValidThemeToken(key, value)) return `Invalid value for theme token "${key}"`;
  }
  return null;
}

/** Drop invalid/unknown tokens; used when serving or merging manifests. */
export function sanitizeThemeTokens(tokens: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return out;
  for (const [key, value] of Object.entries(tokens as Record<string, unknown>)) {
    if (isValidThemeToken(key, value)) out[key] = value as string;
  }
  return out;
}

/* --- Theme CSS ------------------------------------------------------------
 * Installed style.css is linked on every page. External @import/url() loads
 * are tracking and UI-redress vectors, so only relative url() references
 * (files inside the theme) and small raster data: images are allowed.
 * CSS comments and backslash escapes are decoded before checking so
 * `@\69mport` or `url(\68ttps://...)` cannot slip past.
 */

export const THEME_CSS_MAX_BYTES = 512_000;

function decodeCssEscapes(css: string): string {
  return css.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_whole, hex: string, ch: string) => {
    if (hex) {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ch ?? '';
  });
}

/** Returns an error message, or null when the stylesheet is acceptable. */
export function themeCssError(source: string): string | null {
  if (typeof source !== 'string') return 'style.css must be text';
  if (Buffer.byteLength(source, 'utf8') > THEME_CSS_MAX_BYTES) return 'style.css is too large';
  const decoded = decodeCssEscapes(source.replace(/\/\*[\s\S]*?\*\//g, ''));
  const lowered = decoded.toLowerCase();
  if (
    lowered.includes('@import') ||
    lowered.includes('expression(') ||
    lowered.includes('javascript:') ||
    lowered.includes('vbscript:') ||
    lowered.includes('behavior:') ||
    lowered.includes('-moz-binding') ||
    decoded.includes('<')
  ) {
    return 'That CSS is not allowed in a theme file';
  }
  for (const match of decoded.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi)) {
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (/^data:image\/(?:png|jpe?g|gif|webp|avif|x-icon)[;,]/i.test(target)) {
      if (target.length > 100_000) return 'That CSS is not allowed in a theme file';
      continue;
    }
    // Relative references only: no scheme, no protocol-relative, no absolute
    // path escaping the theme, no backslash or control tricks.
    if (
      target.length === 0 ||
      target.length > 512 ||
      /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) ||
      target.startsWith('//') ||
      target.startsWith('/') ||
      target.includes('\\') ||
      target.split('/').includes('..') ||
      /[\u0000-\u0020\u007f"'()]/.test(target)
    ) {
      return 'That CSS is not allowed in a theme file';
    }
  }
  return null;
}
