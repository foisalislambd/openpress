import type { HooksService } from '../hooks/hooks.service';
import { safeMenuUrl, type MenuNode } from './menu-tree';

/**
 * Public menu rendering hooks, shared by the settings overlay and the
 * dynamic navigation block. Admin list()/settings persistence stay
 * unfiltered so a filter can never rewrite the stored menu.
 *
 * Semantics:
 * - menu.items may only reorder/subset the top-level items: returned
 *   entries are intersected by id against the originals (which are what
 *   gets rendered), so a plugin cannot inject items or mutate fields
 *   through the list. Children keep their stored order/membership.
 * - menu.item_title renames an item's label (string, capped).
 * - menu.item_link_attrs returns extra anchor attributes; only the
 *   allowlisted names below survive, values are validated per attribute
 *   and escaped by the renderer. A valid `href` overrides the item URL.
 */

const LINK_ATTR_NAMES = new Set(['class', 'id', 'title', 'target', 'rel', 'aria-label', 'href']);
const REL_TOKENS = new Set(['noopener', 'noreferrer', 'nofollow', 'ugc', 'sponsored', 'external']);

export function validateMenuLinkAttrs(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const attrs: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!LINK_ATTR_NAMES.has(name) || typeof raw !== 'string') continue;
    const text = raw.trim();
    if (!text || text.length > 500 || /[\u0000-\u001f\u007f<>"]/.test(text)) continue;
    if (name === 'class' || name === 'id') {
      const tokens = text.split(/\s+/).filter((token) => /^[A-Za-z][A-Za-z0-9_-]{0,60}$/.test(token));
      if (tokens.length) attrs[name] = [...new Set(tokens)].slice(0, 10).join(' ');
    } else if (name === 'target') {
      if (text === '_blank' || text === '_self') attrs[name] = text;
    } else if (name === 'rel') {
      const tokens = text.toLowerCase().split(/\s+/).filter((token) => REL_TOKENS.has(token));
      if (tokens.length) attrs[name] = [...new Set(tokens)].join(' ');
    } else if (name === 'href') {
      const url = safeMenuUrl(text);
      if (url) attrs[name] = url;
    } else {
      attrs[name] = text.slice(0, 200);
    }
  }
  return attrs;
}

function subsetById(filtered: unknown, original: MenuNode[]): MenuNode[] {
  if (!Array.isArray(filtered)) return original;
  const byId = new Map(original.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const out: MenuNode[] = [];
  for (const entry of filtered.slice(0, original.length)) {
    const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
    if (typeof id !== 'string' || seen.has(id)) continue;
    const match = byId.get(id);
    if (!match) continue;
    seen.add(id);
    out.push(match);
  }
  return out;
}

export async function filterMenuItems(
  hooks: HooksService,
  items: MenuNode[],
  context: { menu: { id: string; name?: string; slug?: string }; location: string | null },
): Promise<MenuNode[]> {
  const listed = subsetById(
    await hooks.applyFilters('menu.items', structuredClone(items), {
      menu: context.menu,
      location: context.location,
    }),
    items,
  );
  const walk = async (nodes: MenuNode[], depth: number): Promise<MenuNode[]> => {
    if (depth > 10) return nodes;
    return Promise.all(
      nodes.map(async (node) => {
        const item = { id: node.id, title: node.title, url: node.url, type: node.type, objectId: node.objectId };
        const titled = await hooks.applyFilters('menu.item_title', node.title, { item });
        const title =
          typeof titled === 'string' && titled.trim() ? titled.trim().slice(0, 200) : node.title;
        const linkAttrs = validateMenuLinkAttrs(
          await hooks.applyFilters('menu.item_link_attrs', {}, { item }),
        );
        return {
          ...node,
          title,
          ...(Object.keys(linkAttrs).length ? { linkAttrs } : {}),
          children: await walk(node.children ?? [], depth + 1),
        };
      }),
    );
  };
  return walk(listed, 0);
}
