import { registerServerBlock } from './render-types';
import { DYNAMIC_BLOCK_NAMES } from '../dynamic-blocks/dynamic-names';

// Dynamic blocks render on the server at decoration time
// (DynamicBlocksService.expand replaces them with html blocks).
// Registering placeholder renderers here is what lets validateBlocks
// accept them on save; serializing an unexpanded one yields nothing.
for (const name of DYNAMIC_BLOCK_NAMES) {
  registerServerBlock(name, () => '');
}

registerServerBlock('embed', (block, ctx) => {
  const href = ctx.url(String(block.props?.url ?? ''));
  return href ? `<p><a href="${ctx.escape(href)}">${ctx.escape(href)}</a></p>` : '';
});

registerServerBlock('table', (block, ctx) => {
  let rows: unknown = [];
  try {
    rows = JSON.parse(String(block.props?.rows ?? '[]'));
  } catch {
    rows = [];
  }
  if (!Array.isArray(rows)) return '<table></table>';
  const body = rows
    .slice(0, 40)
    .map((row) => {
      const cells = Array.isArray(row) ? row : [];
      return `<tr>${cells.slice(0, 12).map((cell) => `<td>${ctx.escape(String(cell ?? ''))}</td>`).join('')}</tr>`;
    })
    .join('');
  return `<table><tbody>${body}</tbody></table>`;
});

import './render-text';
import './render-media';
import './render-design';
