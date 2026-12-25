import React from 'react';
import {
  DYNAMIC_BLOCK_NAMES,
  blockStyleObject,
  duotoneFilterDefs,
  duotoneFilterId,
  embedIframeSrc,
  safeMediaUrl,
  safeUrl,
  sanitizeBlockStyles,
  sanitizeHtml,
} from '@openpress/shared';
import { imageSizes, imageSources } from './image';

const DYNAMIC_BLOCKS = new Set<string>(DYNAMIC_BLOCK_NAMES);

// Renders BlockNote-style block JSON into semantic HTML.
// Themes can override this to style blocks differently.

interface InlineNode {
  type: string;
  text?: string;
  href?: string;
  content?: InlineNode[];
  styles?: Record<string, boolean | string>;
}

export interface Block {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: InlineNode[] | { type: string; rows?: unknown[] };
  children?: Block[];
}

function renderInline(nodes: InlineNode[] | undefined, keyPrefix: string) {
  if (!Array.isArray(nodes)) return null;
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    if (node.type === 'link') {
      const href = safeUrl(node.href);
      if (!href) return <React.Fragment key={key}>{renderInline(node.content, key)}</React.Fragment>;
      return (
        <a key={key} href={href} className="op-link">
          {renderInline(node.content, key)}
        </a>
      );
    }
    let el: React.ReactNode = node.text ?? '';
    const s = node.styles ?? {};
    if (s.code) el = <code>{el}</code>;
    if (s.bold) el = <strong>{el}</strong>;
    if (s.italic) el = <em>{el}</em>;
    if (s.underline) el = <u>{el}</u>;
    if (s.strike) el = <s>{el}</s>;
    return <React.Fragment key={key}>{el}</React.Fragment>;
  });
}

function tableRows(block: Block): string[][] {
  try {
    const parsed = JSON.parse(String(block.props?.rows ?? '[]'));
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, 40).map((row) => (Array.isArray(row) ? row.slice(0, 12).map((cell) => String(cell ?? '')) : ['']));
  } catch {
    return [];
  }
}

const sanitizeMedia = (url: string) => safeMediaUrl(url, { allowDataImage: true });

interface BlockContext {
  /** Path of the first image/cover block: it loads eager + high priority. */
  priorityPath?: string;
  inGallery?: boolean;
}

/** First image/cover block in render order (depth-first, children last). */
function firstMediaPath(blocks: Block[], prefix = ''): string | undefined {
  for (let i = 0; i < blocks.length; i += 1) {
    const path = `${prefix}${i}`;
    if (blocks[i].type === 'image' || blocks[i].type === 'cover') return path;
    if (blocks[i].children?.length) {
      const found = firstMediaPath(blocks[i].children as Block[], `${path}.`);
      if (found) return found;
    }
  }
  return undefined;
}

function BlockView({
  block,
  path = '',
  context = {},
}: {
  block: Block;
  path?: string;
  context?: BlockContext;
}) {
  const key = block.id ?? Math.random().toString(36);
  const inline = Array.isArray(block.content)
    ? renderInline(block.content, key)
    : null;
  const children = block.children?.length ? (
    <BlockList
      blocks={block.children}
      pathPrefix={`${path}.`}
      context={{ ...context, inGallery: context.inGallery || block.type === 'gallery' }}
    />
  ) : null;
  const isPriorityMedia = path !== '' && path === context.priorityPath;
  const style = blockStyleObject(block.props);
  // Duotone is applied to the image/cover background itself (below), not to
  // the style wrapper, so captions and overlay text stay unfiltered.
  const duotoneId = duotoneFilterId(block.props?.duotone);
  if (duotoneId && (block.type === 'image' || block.type === 'cover')) delete style.filter;
  const duotoneDefs =
    duotoneId && (block.type === 'image' || block.type === 'cover') ? (
      <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: duotoneFilterDefs(block.props?.duotone) }} />
    ) : null;
  const wrap = (node: React.ReactNode) =>
    Object.keys(style).length ? (
      <div className="op-block-style" style={style}>
        {node}
      </div>
    ) : (
      node
    );

  // Dynamic blocks are resolved from live site data by the API/theme data
  // layer. When pre-rendered HTML is supplied in props.html it is shown
  // (allowlist-sanitized); otherwise an empty placeholder keeps the layout
  // slot and any inner blocks.
  if (DYNAMIC_BLOCKS.has(block.type)) {
    if (typeof block.props?.html === 'string' && block.props.html) {
      return wrap(
        <div
          className="op-dynamic-block"
          data-block={block.type}
          dangerouslySetInnerHTML={{ __html: sanitizeHtml(block.props.html) }}
        />,
      );
    }
    return wrap(
      <div className="op-dynamic-block" data-block={block.type}>
        {inline}
        {children}
      </div>,
    );
  }

  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(block.props?.level ?? 2)));
      const Tag = `h${level}` as keyof React.JSX.IntrinsicElements;
      return wrap(<Tag>{inline}</Tag>);
    }
    case 'list': {
      const Tag = block.props?.ordered === true ? 'ol' : 'ul';
      return wrap(<Tag className="op-list">{children}</Tag>);
    }
    case 'bulletListItem':
      return wrap(
        <ul>
          <li>
            {inline}
            {children}
          </li>
        </ul>,
      );
    case 'numberedListItem':
      return wrap(
        <ol>
          <li>
            {inline}
            {children}
          </li>
        </ol>,
      );
    case 'checkListItem':
      return wrap(
        <div className="op-checkitem">
          <input type="checkbox" disabled checked={Boolean(block.props?.checked)} />
          <span>{inline}</span>
        </div>,
      );
    case 'quote':
      return wrap(<blockquote>{inline}</blockquote>);
    case 'pullquote':
      return wrap(
        <figure className="op-pullquote">
          <blockquote>{inline}</blockquote>
        </figure>,
      );
    case 'verse':
      return wrap(<pre className="op-verse">{inline}</pre>);
    case 'preformatted':
      return wrap(<pre className="op-preformatted">{inline}</pre>);
    case 'codeBlock':
      return wrap(
        <pre>
          <code>
            {Array.isArray(block.content)
              ? block.content.map((c) => c.text ?? '').join('')
              : ''}
          </code>
        </pre>,
      );
    case 'image': {
      const src = safeMediaUrl(block.props?.url, { allowDataImage: true }) ?? '';
      const sources = imageSources(src, block.props, sanitizeMedia);
      const sizes = imageSizes(
        block.props?.sizes,
        context.inGallery ? '(min-width: 900px) 360px, 50vw' : '(min-width: 900px) 720px, 100vw',
      );
      const focalX = Number(block.props?.focalX ?? 0.5);
      const focalY = Number(block.props?.focalY ?? 0.5);
      const mediaStyles = sanitizeBlockStyles(block.props);
      const img = (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          srcSet={sources.srcSet}
          sizes={sources.srcSet || sources.webpSrcSet || sources.avifSrcSet ? sizes : undefined}
          alt={String(block.props?.alt ?? block.props?.caption ?? '')}
          width={sources.width}
          height={sources.height}
          loading={isPriorityMedia ? 'eager' : 'lazy'}
          fetchPriority={isPriorityMedia ? 'high' : undefined}
          decoding="async"
          style={{
            objectPosition: `${focalX * 100}% ${focalY * 100}%`,
            objectFit: mediaStyles.objectFit as React.CSSProperties['objectFit'],
            aspectRatio: mediaStyles.aspectRatio,
            filter: duotoneId ? `url(#${duotoneId})` : undefined,
          }}
        />
      );
      return wrap(
        <figure>
          {duotoneDefs}
          {sources.avifSrcSet || sources.webpSrcSet ? (
            <picture>
              {sources.avifSrcSet ? (
                <source type="image/avif" srcSet={sources.avifSrcSet} sizes={sizes} />
              ) : null}
              {sources.webpSrcSet ? (
                <source type="image/webp" srcSet={sources.webpSrcSet} sizes={sizes} />
              ) : null}
              {img}
            </picture>
          ) : (
            img
          )}
          {block.props?.caption ? (
            <figcaption>{String(block.props.caption)}</figcaption>
          ) : null}
        </figure>,
      );
    }
    case 'gallery':
      return wrap(<figure className="op-gallery">{children}</figure>);
    case 'cover': {
      const url = safeMediaUrl(block.props?.url, { allowDataImage: true }) ?? '';
      const sources = imageSources(url, block.props, sanitizeMedia);
      const sizes = imageSizes(block.props?.sizes, '(min-width: 900px) 720px, 100vw');
      const dim = Math.min(100, Math.max(0, Number(block.props?.dim ?? 50))) / 100;
      const mediaStyles = sanitizeBlockStyles(block.props);
      // A real <img> (not a CSS background) so the hero gets srcset,
      // avif/webp variants and fetch priority like other images.
      const coverImg = url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          srcSet={sources.srcSet}
          sizes={sources.srcSet || sources.webpSrcSet || sources.avifSrcSet ? sizes : undefined}
          alt=""
          aria-hidden="true"
          width={sources.width}
          height={sources.height}
          loading={isPriorityMedia ? 'eager' : 'lazy'}
          fetchPriority={isPriorityMedia ? 'high' : undefined}
          decoding="async"
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            objectPosition: 'center',
            filter: duotoneId ? `url(#${duotoneId})` : undefined,
          }}
        />
      ) : null;
      return wrap(
        <div
          className="op-cover"
          style={{
            position: 'relative',
            minHeight: mediaStyles.minHeight ?? 180,
            color: '#fff',
            overflow: 'hidden',
          }}
        >
          {duotoneDefs}
          {coverImg && (sources.avifSrcSet || sources.webpSrcSet) ? (
            <picture>
              {sources.avifSrcSet ? (
                <source type="image/avif" srcSet={sources.avifSrcSet} sizes={sizes} />
              ) : null}
              {sources.webpSrcSet ? (
                <source type="image/webp" srcSet={sources.webpSrcSet} sizes={sizes} />
              ) : null}
              {coverImg}
            </picture>
          ) : (
            coverImg
          )}
          <div style={{ position: 'relative', background: `rgba(0,0,0,${dim})`, padding: 24 }}>
            {inline}
            {children}
          </div>
        </div>,
      );
    }
    case 'columns':
      return wrap(<div className="op-columns">{children}</div>);
    case 'column':
      return wrap(
        <div className="op-column">
          {inline}
          {children}
        </div>,
      );
    case 'group':
      return wrap(
        <div className="op-group">
          {inline}
          {children}
        </div>,
      );
    case 'table':
      return wrap(
        <table>
          <tbody>
            {tableRows(block).map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
    case 'details':
      return wrap(
        <details className="op-details">
          <summary>{String(block.props?.summary ?? 'Details')}</summary>
          {children}
        </details>,
      );
    case 'separator':
      return wrap(<hr />);
    case 'spacer': {
      const height = Math.min(240, Math.max(0, Number(block.props?.height ?? 24)));
      return wrap(<div style={{ height }} aria-hidden="true" />);
    }
    case 'button': {
      const href = safeUrl(block.props?.url) ?? '';
      const label = String(block.props?.label ?? 'Button');
      return wrap(href ? <a className="op-button" href={href}>{label}</a> : <span className="op-button">{label}</span>);
    }
    case 'buttons':
      return wrap(<div className="op-buttons">{children}</div>);
    case 'video': {
      const src = safeMediaUrl(block.props?.url);
      const poster = safeMediaUrl(block.props?.poster, { allowDataImage: true });
      if (!src) return wrap(<p>{String(block.props?.caption ?? '')}</p>);
      return wrap(
        <figure className="op-video">
          <video controls preload="metadata" src={src} poster={poster} style={{ maxWidth: '100%' }} />
          {block.props?.caption ? <figcaption>{String(block.props.caption)}</figcaption> : null}
        </figure>,
      );
    }
    case 'audio': {
      const src = safeMediaUrl(block.props?.url);
      if (!src) return wrap(<p>{String(block.props?.caption ?? '')}</p>);
      return wrap(
        <figure className="op-audio">
          <audio controls preload="metadata" src={src} style={{ width: '100%' }} />
          {block.props?.caption ? <figcaption>{String(block.props.caption)}</figcaption> : null}
        </figure>,
      );
    }
    case 'file': {
      const href = safeMediaUrl(block.props?.url) ?? safeUrl(block.props?.url);
      const label = String(block.props?.label ?? block.props?.fileName ?? 'Download');
      if (!href) return wrap(<p>{label}</p>);
      return wrap(
        <p className="op-file">
          <a href={href} download>{label}</a>
        </p>,
      );
    }
    case 'embed': {
      const url = String(block.props?.url ?? '');
      const iframeSrc = embedIframeSrc(url);
      if (iframeSrc) {
        return wrap(
          <figure className="op-embed" style={{ aspectRatio: '16 / 9', maxWidth: '100%' }}>
            <iframe
              src={iframeSrc}
              title={String(block.props?.title ?? 'Embedded content')}
              loading="lazy"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
              style={{ width: '100%', height: '100%', border: 0 }}
            />
          </figure>,
        );
      }
      const href = safeUrl(url);
      if (!href) return wrap(<p>{url}</p>);
      return wrap(
        <p className="op-embed-link">
          <a href={href} target="_blank" rel="noreferrer noopener">{href}</a>
        </p>,
      );
    }
    case 'html': {
      // Custom HTML is allowlist-sanitized here (same policy class as the
      // API's kses) so contributors never get unfiltered HTML on the site.
      const html = sanitizeHtml(block.props?.html);
      if (!html) return null;
      return wrap(<div className="op-html" dangerouslySetInnerHTML={{ __html: html }} />);
    }
    case 'toggleListItem':
      return wrap(
        <details className="op-toggle" open={Boolean(block.props?.open)}>
          <summary>{inline}</summary>
          {children}
        </details>,
      );
    case 'reusable':
      return wrap(
        <>
          {inline}
          {children}
        </>,
      );
    case 'pluginBlock': {
      if (typeof block.props?.html === 'string' && block.props.html) {
        return wrap(
          <div
            className={`op-plugin-block${styleClass(block.props)}`}
            dangerouslySetInnerHTML={{ __html: sanitizeHtml(block.props.html) }}
          />,
        );
      }
      return wrap(
        <aside className={`my-4 rounded border border-zinc-200 px-3 py-2 text-sm${styleClass(block.props)}`}>
          {String(block.props?.text || block.props?.title || block.props?.name || 'Plugin block')}
        </aside>,
      );
    }
    case 'paragraph':
    default:
      if (block.type.includes('/')) {
        return wrap(
          <aside className={`my-4 rounded border border-zinc-200 px-3 py-2 text-sm${styleClass(block.props)}`}>
            {String(block.props?.text || block.props?.title || '')}
          </aside>,
        );
      }
      return wrap(
        <>
          <p>{inline}</p>
          {children}
        </>,
      );
  }
}

function styleClass(props?: Block['props']) {
  const style = typeof props?.blockStyle === 'string' ? props.blockStyle : '';
  return /^[a-z0-9-]{1,40}$/.test(style) ? ` is-style-${style}` : '';
}

export function BlockList({
  blocks,
  pathPrefix = '',
  context = {},
}: {
  blocks: Block[];
  pathPrefix?: string;
  context?: BlockContext;
}) {
  if (!Array.isArray(blocks)) return null;
  return (
    <>
      {blocks.map((block, i) => (
        <BlockView
          key={block.id ?? i}
          block={block}
          path={`${pathPrefix}${i}`}
          context={context}
        />
      ))}
    </>
  );
}

export function BlockRenderer({ blocks }: { blocks: unknown }) {
  const list = Array.isArray(blocks) ? (blocks as Block[]) : [];
  return (
    <div className="op-prose">
      <BlockList blocks={list} context={{ priorityPath: firstMediaPath(list) }} />
    </div>
  );
}
