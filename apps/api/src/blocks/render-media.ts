import { duotoneFilterDefs, sanitizeBlockStyles } from './block-styles';
import { registerServerBlock } from './render-types';

function figure(url: string, caption: string, inner: string) {
  if (!url) return '';
  return `<figure>${inner}${caption ? `<figcaption>${caption}</figcaption>` : ''}</figure>`;
}

registerServerBlock('image', (block, ctx) => {
  const url = ctx.url(String(block.props?.url ?? ''));
  const caption = ctx.escape(String(block.props?.caption ?? block.props?.alt ?? ''));
  const alt = ctx.escape(String(block.props?.alt ?? block.props?.caption ?? ''));
  const styles = sanitizeBlockStyles(block.props);
  const imgStyle = [
    styles.objectFit ? `object-fit:${styles.objectFit}` : '',
    styles.aspectRatio ? `aspect-ratio:${styles.aspectRatio}` : '',
  ]
    .filter(Boolean)
    .join(';');
  // The duotone filter itself is emitted on the style wrapper by
  // blockStyleCss; the SVG filter definition must be present in the page.
  const defs = duotoneFilterDefs(block.props?.duotone);
  const img = `<img src="${ctx.escape(url)}" alt="${alt}"${imgStyle ? ` style="${ctx.escape(imgStyle)}"` : ''} />`;
  return figure(url, caption, `${defs}${img}`);
});

registerServerBlock('gallery', (block, ctx) => `<figure class="op-gallery">${ctx.children(block)}</figure>`);

export function cssUrl(url: string) {
  // Quoted url("...") with every character that could end the url() token
  // or the declaration percent-encoded (quotes, parens, semicolons,
  // backslashes, braces, angle brackets, whitespace and control chars):
  // breakout text such as `a.png);position:fixed` cannot survive as CSS.
  // Ordinary URLs (scheme, host, path, query) pass through unchanged.
  // Manual percent-encoding: encodeURIComponent leaves ()' untouched.
  const encoded = url.replace(/["'();\\{}\s<>`\u0000-\u001f\u007f]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
  return `url(&quot;${encoded}&quot;)`;
}

registerServerBlock('cover', (block, ctx) => {
  const url = ctx.url(String(block.props?.url ?? ''));
  const rawDim = Number(block.props?.dim ?? 50);
  const dim = (Number.isFinite(rawDim) ? Math.min(100, Math.max(0, rawDim)) : 50) / 100;
  const image = url ? `background-image:${cssUrl(url)};` : '';
  const defs = duotoneFilterDefs(block.props?.duotone);
  return `<div class="op-cover" style="${image}position:relative">${defs}<div style="background:rgba(0,0,0,${dim})"></div><div class="op-cover-inner">${ctx.inline(block.content)}${ctx.children(block)}</div></div>`;
});

registerServerBlock('video', (block, ctx) => {
  const url = ctx.url(String(block.props?.url ?? ''));
  const caption = ctx.escape(String(block.props?.caption ?? ''));
  return figure(url, caption, `<video src="${ctx.escape(url)}" controls></video>`);
});

registerServerBlock('audio', (block, ctx) => {
  const url = ctx.url(String(block.props?.url ?? ''));
  const caption = ctx.escape(String(block.props?.caption ?? ''));
  return figure(url, caption, `<audio src="${ctx.escape(url)}" controls></audio>`);
});

registerServerBlock('file', (block, ctx) => {
  const url = ctx.url(String(block.props?.url ?? ''));
  const label = ctx.escape(String(block.props?.label ?? 'Download'));
  if (!url) return '';
  return `<p><a href="${ctx.escape(url)}">${label}</a></p>`;
});
