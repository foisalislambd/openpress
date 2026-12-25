// Plugin metabox helpers for the content editor. Definitions arrive from
// /plugins/chrome (metaBoxes, full AdminField types); values are stored
// as content meta and saved through the content payload's `fields` map.
// Pure helpers so they can be unit-tested without rendering.

import {
  coerceFieldValue,
  type AdminField,
} from './admin/admin-field-value.ts';

export interface MetaBoxDefinition {
  pluginId?: string;
  id: string;
  title: string;
  postTypes: string[];
  fields: AdminField[];
}

/** Boxes applying to this editor: exact post type, or the generic post/page. */
export function visibleMetaBoxes(
  boxes: MetaBoxDefinition[],
  postType: string,
  type: 'POST' | 'PAGE',
): MetaBoxDefinition[] {
  const generic = type === 'PAGE' ? 'page' : 'post';
  return boxes.filter(
    (box) => box.postTypes.includes(postType) || box.postTypes.includes(generic),
  );
}

/**
 * Values to merge into the save payload's fields map: every visible
 * metabox field, coerced to its declared type (checkbox -> boolean,
 * number -> number, empty number -> '' so the API stores an empty
 * value rather than null). Untouched fields fall back to the stored
 * meta value; a field with neither is omitted so saving never invents
 * meta rows for boxes the author never filled in.
 */
export function metaboxFieldValues(
  boxes: MetaBoxDefinition[],
  edited: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const box of boxes) {
    for (const field of box.fields) {
      if (field.key in out) continue;
      const raw =
        field.key in edited ? edited[field.key] : (stored[field.key] ?? field.default);
      if (raw === undefined) continue;
      const coerced = coerceFieldValue(field, raw);
      out[field.key] = coerced === null ? '' : coerced;
    }
  }
  return out;
}
