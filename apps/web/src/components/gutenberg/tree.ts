import { getBlockType, type BlockDefinition } from '@openpress/shared';
import { effectiveLocks, insertLocked, type BlockLocks } from './editor-helpers';

export type { BlockLocks } from './editor-helpers';

export type Inline = { type: 'text'; text: string; styles: Record<string, boolean> };

export type CanvasBlock = {
  id: string;
  type: string;
  props: Record<string, string | number | boolean>;
  content: Inline[];
  children: CanvasBlock[];
};

export function newId() {
  return globalThis.crypto?.randomUUID?.() ?? `b-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function textOf(block: CanvasBlock) {
  return (block.content ?? []).map((part) => part.text).join('');
}

export function asBlocks(value: unknown[]): CanvasBlock[] {
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Partial<CanvasBlock> & { type?: string };
    if (!record.type) return [];
    return [
      {
        id: record.id || newId(),
        type: record.type,
        props: record.props && typeof record.props === 'object' ? { ...record.props } : {},
        content: Array.isArray(record.content)
          ? (record.content as Inline[])
          : [],
        children: asBlocks(Array.isArray(record.children) ? record.children : []),
      },
    ];
  });
}

function defaultsFor(definition: BlockDefinition | undefined) {
  const props: Record<string, string | number | boolean> = {};
  for (const [key, attribute] of Object.entries(definition?.attributes ?? {})) {
    if (attribute.default !== undefined) props[key] = attribute.default;
  }
  return props;
}

export function createBlock(type: string): CanvasBlock {
  const definition = getBlockType(type);
  const block: CanvasBlock = {
    id: newId(),
    type,
    props: defaultsFor(definition),
    content: definition?.supports.text ? [{ type: 'text', text: '', styles: {} }] : [],
    children: [],
  };
  if (type === 'columns') {
    block.children = [createBlock('column'), createBlock('column')];
  }
  if (type === 'list') {
    block.children = [createBlock('bulletListItem'), createBlock('bulletListItem')];
  }
  if (type === 'buttons') {
    block.children = [createBlock('button')];
  }
  if (type === 'details') {
    block.children = [createBlock('paragraph')];
  }
  return block;
}

export function findBlock(blocks: CanvasBlock[], id: string): CanvasBlock | null {
  for (const block of blocks) {
    if (block.id === id) return block;
    const nested = findBlock(block.children, id);
    if (nested) return nested;
  }
  return null;
}

/** Ancestor chain for a block, outermost first, including the block itself. */
export function findPath(blocks: CanvasBlock[], id: string): CanvasBlock[] | null {
  for (const block of blocks) {
    if (block.id === id) return [block];
    const nested = findPath(block.children, id);
    if (nested) return [block, ...nested];
  }
  return null;
}

/** Effective locks (own lock props + ancestor templateLock) for a block. */
export function lockState(blocks: CanvasBlock[], id: string): BlockLocks {
  const path = findPath(blocks, id);
  if (!path) return { move: false, remove: false, edit: false };
  return effectiveLocks(path[path.length - 1].props, path.slice(0, -1).map((block) => block.props));
}

function mapList(blocks: CanvasBlock[], id: string, map: (list: CanvasBlock[], index: number) => CanvasBlock[] | null): CanvasBlock[] | null {
  const index = blocks.findIndex((block) => block.id === id);
  if (index >= 0) return map(blocks, index);
  for (let i = 0; i < blocks.length; i += 1) {
    const next = mapList(blocks[i].children, id, map);
    if (next) {
      const copy = blocks.slice();
      copy[i] = { ...blocks[i], children: next };
      return copy;
    }
  }
  return null;
}

export function updateBlock(blocks: CanvasBlock[], id: string, patch: (block: CanvasBlock) => CanvasBlock) {
  return mapList(blocks, id, (list, index) => {
    const copy = list.slice();
    copy[index] = patch(list[index]);
    return copy;
  }) ?? blocks;
}

export function removeBlock(blocks: CanvasBlock[], id: string) {
  if (lockState(blocks, id).remove) return blocks;
  return mapList(blocks, id, (list, index) => list.filter((_, item) => item !== index)) ?? blocks;
}

export function insertAfter(blocks: CanvasBlock[], id: string | null, block: CanvasBlock) {
  if (!id) return [...blocks, block];
  const path = findPath(blocks, id);
  if (path && insertLocked(path.slice(0, -1).map((item) => item.props))) return blocks;
  return mapList(blocks, id, (list, index) => {
    const copy = list.slice();
    copy.splice(index + 1, 0, block);
    return copy;
  }) ?? [...blocks, block];
}

export function insertChild(blocks: CanvasBlock[], parentId: string, block: CanvasBlock) {
  const path = findPath(blocks, parentId);
  if (path && insertLocked(path.map((item) => item.props))) return blocks;
  return updateBlock(blocks, parentId, (current) => ({ ...current, children: [...current.children, block] }));
}

export function duplicateBlock(blocks: CanvasBlock[], id: string) {
  // Duplicating inserts a sibling, so a remove/template lock blocks it too.
  if (lockState(blocks, id).remove) return blocks;
  const path = findPath(blocks, id);
  if (path && insertLocked(path.slice(0, -1).map((item) => item.props))) return blocks;
  const source = findBlock(blocks, id);
  if (!source) return blocks;
  const clone = structuredClone(source) as CanvasBlock;
  const retarget = (block: CanvasBlock) => {
    block.id = newId();
    block.children.forEach(retarget);
  };
  retarget(clone);
  return insertAfter(blocks, id, clone);
}

export function moveSibling(blocks: CanvasBlock[], id: string, direction: -1 | 1) {
  if (lockState(blocks, id).move) return blocks;
  return mapList(blocks, id, (list, index) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= list.length) return list;
    const copy = list.slice();
    const [moved] = copy.splice(index, 1);
    copy.splice(nextIndex, 0, moved);
    return copy;
  }) ?? blocks;
}

export function wrapInGroup(blocks: CanvasBlock[], id: string) {
  if (lockState(blocks, id).move) return blocks;
  return mapList(blocks, id, (list, index) => {
    const copy = list.slice();
    const group = createBlock('group');
    group.children = [list[index]];
    copy[index] = group;
    return copy;
  }) ?? blocks;
}

export function transformBlock(blocks: CanvasBlock[], id: string, type: string) {
  if (lockState(blocks, id).edit) return blocks;
  return updateBlock(blocks, id, (block) => {
    const next = createBlock(type);
    next.id = block.id;
    if (getBlockType(type)?.supports.text && block.content.length) next.content = block.content;
    return next;
  });
}

export interface OutlineRow {
  block: CanvasBlock;
  depth: number;
}

export function reorder(blocks: CanvasBlock[], fromId: string, toId: string) {
  if (fromId === toId) return blocks;
  const source = findBlock(blocks, fromId);
  if (!source || findBlock([source], toId)) return blocks;
  const locks = lockState(blocks, fromId);
  if (locks.move || locks.remove) return blocks;
  const targetPath = findPath(blocks, toId);
  if (targetPath && insertLocked(targetPath.slice(0, -1).map((item) => item.props))) return blocks;
  return insertAfter(removeBlock(blocks, fromId), toId, source);
}

export function outline(blocks: CanvasBlock[], depth = 0): OutlineRow[] {
  return blocks.flatMap((block) => [{ block, depth }, ...outline(block.children, depth + 1)]);
}

export interface BlockVariationLike {
  name?: string;
  title?: string;
  blockName?: string;
  type?: string;
  attributes?: Record<string, string | number | boolean>;
  props?: Record<string, string | number | boolean>;
  innerBlocks?: unknown[];
  children?: unknown[];
  content?: unknown[];
}

function variationChildren(value: unknown[] | undefined): CanvasBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    // WordPress tuple form: [blockName, attributes, innerBlocks].
    if (Array.isArray(item) && typeof item[0] === 'string') {
      const child = createBlock(item[0]);
      if (item[1] && typeof item[1] === 'object') {
        child.props = { ...child.props, ...(item[1] as CanvasBlock['props']) };
      }
      child.children = variationChildren(Array.isArray(item[2]) ? item[2] : undefined);
      return [child];
    }
    // Shared BlockTemplate form: { name, attributes, innerBlocks }.
    if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string' && !(item as { type?: unknown }).type) {
      const template = item as { name: string; attributes?: CanvasBlock['props']; innerBlocks?: unknown[] };
      const child = createBlock(template.name);
      child.props = { ...child.props, ...(template.attributes ?? {}) };
      child.children = variationChildren(template.innerBlocks);
      return [child];
    }
    return asBlocks([item]);
  });
}

/** Instantiate a registered block variation with its attributes/inner blocks. */
export function blockFromVariation(variation: BlockVariationLike): CanvasBlock | null {
  const type = variation.blockName ?? variation.type;
  if (!type) return null;
  const block = createBlock(type);
  block.props = { ...block.props, ...(variation.attributes ?? variation.props ?? {}) };
  const children = variationChildren(variation.innerBlocks ?? variation.children);
  if (children.length) block.children = children;
  if (Array.isArray(variation.content) && variation.content.length) {
    block.content = variation.content as CanvasBlock['content'];
  }
  return block;
}
