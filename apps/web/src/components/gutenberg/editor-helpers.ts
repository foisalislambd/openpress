/**
 * Pure editor helpers (no React, no imports) so node:test can cover them
 * directly: block locking, code-editor JSON validation, pattern filtering,
 * command-palette matching, media crop geometry and the shortcut list.
 */

export type BlockProps = Record<string, string | number | boolean>;

export interface BlockLocks {
  move: boolean;
  remove: boolean;
  edit: boolean;
}

export type TemplateLock = '' | 'all' | 'insert' | 'contentOnly';

export function blockLocks(props: BlockProps | undefined): BlockLocks {
  return {
    move: props?.lockMove === true,
    remove: props?.lockRemove === true,
    edit: props?.lockEdit === true,
  };
}

export function templateLockOf(props: BlockProps | undefined): TemplateLock {
  const value = props?.templateLock;
  return value === 'all' || value === 'insert' || value === 'contentOnly' ? value : '';
}

/**
 * Effective locks for a block given its own props and its ancestors' props
 * (outermost first). Ancestor templateLock semantics mirror WordPress:
 * - 'all': children cannot be inserted, moved or removed.
 * - 'insert': children cannot be inserted or removed, but may move.
 * - 'contentOnly': structure is fixed; only block content stays editable,
 *   so move/remove are locked but edit is not.
 */
export function effectiveLocks(own: BlockProps | undefined, ancestors: (BlockProps | undefined)[]): BlockLocks {
  const locks = blockLocks(own);
  for (const ancestor of ancestors) {
    const template = templateLockOf(ancestor);
    if (template === 'all' || template === 'contentOnly') {
      locks.move = true;
      locks.remove = true;
    } else if (template === 'insert') {
      locks.remove = true;
    }
  }
  return locks;
}

/** Whether inserting a sibling/child is blocked by an ancestor templateLock. */
export function insertLocked(ancestors: (BlockProps | undefined)[]): boolean {
  return ancestors.some((ancestor) => {
    const template = templateLockOf(ancestor);
    return template === 'all' || template === 'insert' || template === 'contentOnly';
  });
}

export interface BlockShape {
  id?: string;
  type: string;
  props: BlockProps;
  content: { type: 'text'; text: string; styles: Record<string, boolean> }[];
  children: BlockShape[];
}

function validateBlock(value: unknown, path: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `${path} must be an object.`;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== 'string' || !record.type.trim()) return `${path}.type must be a non-empty string.`;
  if (record.id !== undefined && typeof record.id !== 'string') return `${path}.id must be a string.`;
  if (record.props !== undefined) {
    if (!record.props || typeof record.props !== 'object' || Array.isArray(record.props)) {
      return `${path}.props must be an object.`;
    }
    for (const [key, prop] of Object.entries(record.props as Record<string, unknown>)) {
      if (!['string', 'number', 'boolean'].includes(typeof prop)) {
        return `${path}.props.${key} must be a string, number or boolean.`;
      }
    }
  }
  if (record.content !== undefined) {
    if (!Array.isArray(record.content)) return `${path}.content must be an array.`;
    for (let i = 0; i < record.content.length; i += 1) {
      const part = record.content[i] as Record<string, unknown> | null;
      if (!part || typeof part !== 'object' || typeof part.text !== 'string') {
        return `${path}.content[${i}] must be an object with a text string.`;
      }
    }
  }
  if (record.children !== undefined) {
    if (!Array.isArray(record.children)) return `${path}.children must be an array.`;
    for (let i = 0; i < record.children.length; i += 1) {
      const error = validateBlock(record.children[i], `${path}.children[${i}]`);
      if (error) return error;
    }
  }
  return null;
}

/** Parse + shape-validate the code editor's JSON. Never throws. */
export function parseBlocksJson(text: string): { ok: true; blocks: unknown[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}` };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: 'The document must be a JSON array of blocks.' };
  for (let i = 0; i < parsed.length; i += 1) {
    const error = validateBlock(parsed[i], `blocks[${i}]`);
    if (error) return { ok: false, error };
  }
  return { ok: true, blocks: parsed };
}

export interface PatternLike {
  id: string;
  title: string;
  category?: string;
  categories?: string[];
  keywords?: string[];
  description?: string;
}

export function patternCategories(patterns: PatternLike[]): string[] {
  const seen = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.category) seen.add(pattern.category);
    for (const category of pattern.categories ?? []) if (category) seen.add(category);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

export function filterPatterns<T extends PatternLike>(patterns: T[], query: string, category: string): T[] {
  const needle = query.trim().toLowerCase();
  return patterns.filter((pattern) => {
    if (category && category !== 'all') {
      const categories = [pattern.category, ...(pattern.categories ?? [])].filter(Boolean);
      if (!categories.includes(category)) return false;
    }
    if (!needle) return true;
    return [pattern.title, pattern.description ?? '', pattern.category ?? '', ...(pattern.keywords ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(needle);
  });
}

/** Case-insensitive substring match over a command's label + keywords. */
export function commandMatches(label: string, keywords: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = `${label} ${keywords}`.toLowerCase();
  return needle.split(/\s+/).every((word) => haystack.includes(word));
}

export interface CropBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Clamp a crop box (natural image pixels) inside the image, min 1x1. */
export function clampCrop(box: CropBox, imageWidth: number, imageHeight: number): CropBox {
  const width = Math.min(Math.max(1, Math.round(box.width)), Math.max(1, imageWidth));
  const height = Math.min(Math.max(1, Math.round(box.height)), Math.max(1, imageHeight));
  return {
    x: Math.min(Math.max(0, Math.round(box.x)), Math.max(0, imageWidth - width)),
    y: Math.min(Math.max(0, Math.round(box.y)), Math.max(0, imageHeight - height)),
    width,
    height,
  };
}

/**
 * Crop box from a drag between two points given as fractions (0..1) of the
 * displayed image, converted to natural pixels. `aspect` is width/height
 * (0 = free); when set, height follows width from the drag anchor corner.
 */
export function cropFromDrag(
  start: { fx: number; fy: number },
  end: { fx: number; fy: number },
  imageWidth: number,
  imageHeight: number,
  aspect: number,
): CropBox {
  const x1 = Math.min(start.fx, end.fx) * imageWidth;
  const x2 = Math.max(start.fx, end.fx) * imageWidth;
  let y1 = Math.min(start.fy, end.fy) * imageHeight;
  let y2 = Math.max(start.fy, end.fy) * imageHeight;
  if (aspect > 0) {
    const height = (x2 - x1) / aspect;
    if (end.fy >= start.fy) y2 = y1 + height;
    else y1 = y2 - height;
  }
  return clampCrop({ x: x1, y: y1, width: x2 - x1, height: y2 - y1 }, imageWidth, imageHeight);
}

/** Resize a crop box to an aspect ratio (width/height), keeping x/y. */
export function cropWithAspect(box: CropBox, imageWidth: number, imageHeight: number, aspect: number): CropBox {
  if (aspect <= 0) return clampCrop(box, imageWidth, imageHeight);
  let width = box.width;
  let height = width / aspect;
  if (box.y + height > imageHeight) {
    height = Math.max(1, imageHeight - box.y);
    width = height * aspect;
  }
  return clampCrop({ x: box.x, y: box.y, width, height }, imageWidth, imageHeight);
}

export const EDITOR_SHORTCUTS: { keys: string; action: string }[] = [
  { keys: 'Ctrl/Cmd + K', action: 'Command palette' },
  { keys: 'Ctrl/Cmd + S', action: 'Save draft' },
  { keys: 'Ctrl/Cmd + Shift + P', action: 'Publish / update' },
  { keys: 'Ctrl/Cmd + Z', action: 'Undo' },
  { keys: 'Ctrl/Cmd + Shift + Z', action: 'Redo' },
  { keys: 'Alt + Shift + O', action: 'Toggle list view' },
  { keys: 'Alt + Shift + I', action: 'Toggle block inserter' },
  { keys: 'Ctrl/Cmd + Shift + D', action: 'Duplicate selected block' },
  { keys: 'Shift + Alt + Z', action: 'Remove selected block' },
  { keys: 'Alt + Shift + ↑ / ↓', action: 'Move selected block up / down' },
  { keys: 'Ctrl/Cmd + Shift + Alt + M', action: 'Toggle code (JSON) editor' },
  { keys: 'Esc', action: 'Close inserter / menus / dialogs' },
];
