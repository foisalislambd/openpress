/**
 * Server-side block document model.
 * This is the foundation for a later editor: documents are validated and
 * serialized here, not trusted as opaque JSON from the browser.
 * It understands the BlockNote-shaped trees OpenPress already stores.
 */

import './render-widgets';
import { BLOCK_STYLE_KEYS, blockStyleCss, sanitizeBlockStyles } from './block-styles';
import { renderServerBlock, serverBlockNames } from './render-types';
import {
  sanitizeFilteredHtml,
  sanitizePluginHtml,
  type RenderHooks,
} from './render-hooks';

const MAX_NODES = 2000;
const MAX_DEPTH = 12;
const MAX_INLINE = 8;

export interface BlockNode {
  id?: string;
  type: string;
  props?: Record<string, string | number | boolean>;
  content?: unknown;
  children?: BlockNode[];
}

export type BlockValidation =
  | { ok: true; blocks: BlockNode[] }
  | { ok: false; errors: string[] };

export function validateBlocks(input: unknown, extraTypes: readonly string[] = []): BlockValidation {
  if (!Array.isArray(input)) return { ok: false, errors: ['Blocks must be an array'] };
  const allowed = new Set([...serverBlockNames(), ...extraTypes]);
  const errors: string[] = [];
  let count = 0;
  const blocks = input.map((node, index) => readBlock(node, allowed, errors, `blocks[${index}]`, 0, () => {
    count += 1;
    if (count > MAX_NODES) errors.push('Block document exceeds 2000 nodes');
  }));
  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 12) };
  return { ok: true, blocks: blocks.filter((block): block is BlockNode => block !== null) };
}

export function serializeBlocks(blocks: BlockNode[]): string {
  return blocks.slice(0, MAX_NODES).map((block) => serializeBlock(block)).join('');
}

/** Content summary handed to render filters: identity only, no body/PII. */
export interface RenderContentSummary {
  id?: string;
  slug?: string;
  type?: string;
  postType?: string;
}

/**
 * Hook-aware rendering (render_block_data / pre_render_block /
 * render_block). The sync serializeBlocks stays for internal callers
 * without a HooksService; public render paths use this so plugin filters
 * run before the sanitizer, never after it:
 * - render_block_data may reshape a block, but the result must keep the
 *   same type and pass validateBlocks again (props/content/children are
 *   re-sanitized exactly as on save); anything else keeps the core block.
 * - pre_render_block returning a string short-circuits core rendering;
 *   that HTML is plugin-produced, so it is allowlist-sanitized.
 * - render_block filters the final HTML; a changed result is sanitized
 *   (see sanitizeFilteredHtml for why unchanged core HTML passes through).
 */
export async function serializeBlocksWithHooks(
  blocks: BlockNode[],
  hooks: RenderHooks,
  content?: RenderContentSummary,
): Promise<string> {
  const parts: string[] = [];
  for (const block of blocks.slice(0, MAX_NODES)) {
    parts.push(await serializeBlockWithHooks(block, hooks, content, undefined, 0));
  }
  return parts.join('');
}

async function serializeBlockWithHooks(
  block: BlockNode,
  hooks: RenderHooks,
  content: RenderContentSummary | undefined,
  parent: string | undefined,
  depth: number,
): Promise<string> {
  if (depth > MAX_DEPTH) return '';
  const summary = content ?? null;
  const filteredData = await hooks.applyFilters('render_block_data', block, summary);
  const current = revalidateFilteredBlock(block, filteredData);
  const preRender = (await hooks.applyFilters('pre_render_block', null as string | null, current, summary)) as string | null;
  let html: string;
  if (typeof preRender === 'string') {
    html = sanitizePluginHtml(preRender);
  } else {
    const childParts: string[] = [];
    for (const child of (current.children ?? []).slice(0, 500)) {
      childParts.push(
        await serializeBlockWithHooks(child, hooks, content, current.type, depth + 1),
      );
    }
    const childrenHtml = childParts.join('');
    html = wrapBlockHtml(
      current,
      renderServerBlock(current, {
        parent,
        inline: inlineHtml,
        children: () => childrenHtml,
        escape: escapeHtml,
        url: safeUrl,
        align: aligned,
      }),
    );
  }
  const filteredHtml = await hooks.applyFilters('render_block', html, current, summary);
  return sanitizeFilteredHtml(html, filteredHtml);
}

function revalidateFilteredBlock(original: BlockNode, filtered: unknown): BlockNode {
  if (filtered === original) return original;
  if (!filtered || typeof filtered !== 'object' || Array.isArray(filtered)) return original;
  if ((filtered as BlockNode).type !== original.type) return original;
  const validated = validateBlocks([filtered], [original.type, 'pattern']);
  if (!validated.ok || validated.blocks.length !== 1) return original;
  return validated.blocks[0];
}

function serializeBlock(block: BlockNode, parent?: string, depth = 0): string {
  if (depth > MAX_DEPTH) return '';
  const html = renderServerBlock(block, {
    parent,
    inline: inlineHtml,
    children: (current) => (current.children ?? []).slice(0, 500).map((child) => serializeBlock(child, current.type, depth + 1)).join(''),
    escape: escapeHtml,
    url: safeUrl,
    align: aligned,
  });
  return wrapBlockHtml(block, html);
}

/** Style/anchor/class wrapper shared by sync and hook-aware rendering. */
function wrapBlockHtml(block: BlockNode, rendered: string): string {
  let html = rendered;
  const css = blockStyleCss(block.props);
  if (css) html = `<div class="op-block-style" style="${escapeHtml(css)}">${html}</div>`;
  const anchor = typeof block.props?.anchor === 'string' ? block.props.anchor : '';
  const className = typeof block.props?.className === 'string' ? block.props.className : '';
  const safeClasses = className
    .split(/\s+/)
    .filter((name) => /^[A-Za-z_-][A-Za-z0-9_-]{0,60}$/.test(name))
    .slice(0, 8)
    .join(' ');
  const id = /^[A-Za-z][\w:-]{0,60}$/.test(anchor) ? ` id="${escapeHtml(anchor)}"` : '';
  const cls = safeClasses ? ` class="${escapeHtml(safeClasses)}"` : '';
  if (!id && !cls) return html;
  return `<div${id}${cls}>${html}</div>`;
}

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readBlock(
  node: unknown,
  allowed: Set<string>,
  errors: string[],
  path: string,
  depth: number,
  count: () => void,
): BlockNode | null {
  count();
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  if (depth > MAX_DEPTH) {
    errors.push(`${path} is nested too deeply`);
    return null;
  }
  const record = node as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : '';
  if (!type || type.length > 80 || !allowed.has(type)) {
    errors.push(`${path} has unknown block type "${type || 'missing'}"`);
    return null;
  }
  const props = readProps(record.props, errors, path);
  const content = readContent(record.content, errors, path);
  const children = Array.isArray(record.children)
    ? record.children
        .map((child, index) => readBlock(child, allowed, errors, `${path}.children[${index}]`, depth + 1, count))
        .filter((child): child is BlockNode => child !== null)
    : [];
  const id = typeof record.id === 'string' && record.id.length <= 80 ? record.id : undefined;
  return { id, type, props, content, children };
}

function readProps(value: unknown, errors: string[], path: string) {
  if (value == null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${path}.props must be an object`);
    return {};
  }
  const props: Record<string, string | number | boolean> = {};
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 32);
  for (const [key, raw] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
    if (typeof raw === 'string') props[key] = raw.slice(0, 5000);
    else if (typeof raw === 'boolean') props[key] = raw;
    else if (typeof raw === 'number' && Number.isFinite(raw)) props[key] = raw;
  }
  const styles = sanitizeBlockStyles(props);
  for (const key of BLOCK_STYLE_KEYS) {
    if (styles[key as keyof typeof styles]) props[key] = styles[key as keyof typeof styles] as string;
    else delete props[key];
  }
  return props;
}

function readContent(value: unknown, errors: string[], path: string) {
  if (value == null) return [];
  if (Array.isArray(value)) {
    if (value.length > 500) errors.push(`${path}.content is too long`);
    return value.slice(0, 500).map((node) => readInline(node, 0)).filter((node) => node !== null);
  }
  if (typeof value === 'object') {
    const encoded = JSON.stringify(value);
    if (encoded.length > 50_000) {
      errors.push(`${path}.content is too large`);
      return [];
    }
    return value;
  }
  errors.push(`${path}.content must be inline text or a table object`);
  return [];
}

function readInline(node: unknown, depth: number): unknown {
  if (!node || typeof node !== 'object' || depth > MAX_INLINE) return null;
  const record = node as Record<string, unknown>;
  const type = record.type === 'link' ? 'link' : 'text';
  const text = typeof record.text === 'string' ? record.text.slice(0, 20_000) : '';
  const href = typeof record.href === 'string' ? safeUrl(record.href) : '';
  const styles: Record<string, boolean> = {};
  if (record.styles && typeof record.styles === 'object') {
    for (const [key, raw] of Object.entries(record.styles as Record<string, unknown>)) {
      if (typeof raw === 'boolean' && /^[a-z]{1,20}$/.test(key)) styles[key] = raw;
    }
  }
  const content = Array.isArray(record.content)
    ? record.content.map((child) => readInline(child, depth + 1)).filter((child) => child !== null)
    : undefined;
  return { type, text, href, styles, content };
}

function aligned(html: string, props?: Record<string, string | number | boolean>) {
  const align = props?.align;
  if (align === 'center' || align === 'right') return `<div style="text-align:${align}">${html}</div>`;
  return html;
}

function inlineHtml(content: unknown): string {
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') return escapeHtml(JSON.stringify(content).slice(0, 2000));
    return '';
  }
  return content.map((node) => renderInline(node)).join('');
}

function renderInline(node: unknown, depth = 0): string {
  if (!node || typeof node !== 'object' || depth > MAX_INLINE) return '';
  const record = node as { type?: string; text?: string; href?: string; styles?: Record<string, boolean>; content?: unknown[] };
  const text = escapeHtml(record.text ?? '');
  const nested = Array.isArray(record.content) ? record.content.slice(0, 500).map((child) => renderInline(child, depth + 1)).join('') : '';
  let body = record.type === 'link' ? nested || text : text;
  const styles = record.styles ?? {};
  if (styles.code) body = `<code>${body}</code>`;
  if (styles.bold) body = `<strong>${body}</strong>`;
  if (styles.italic) body = `<em>${body}</em>`;
  if (styles.strike) body = `<s>${body}</s>`;
  if (record.type === 'link') {
    const href = safeUrl(record.href ?? '');
    if (!href) return body;
    return `<a href="${escapeHtml(href)}">${body}</a>`;
  }
  return body;
}

export function safeUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000) return '';
  if (trimmed.includes('\\')) return '';
  if (/[\u0000-\u0020\u007f]/.test(trimmed)) return '';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') return url.toString();
  } catch {
    return '';
  }
  return '';
}
