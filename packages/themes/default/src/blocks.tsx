import React from 'react';
import { blockStyleObject } from '@openpress/shared';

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
      return (
        <a key={key} href={node.href} className="op-link">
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

function BlockView({ block }: { block: Block }) {
  const key = block.id ?? Math.random().toString(36);
  const inline = Array.isArray(block.content)
    ? renderInline(block.content, key)
    : null;
  const children = block.children?.length ? (
    <BlockList blocks={block.children} />
  ) : null;
  const style = blockStyleObject(block.props);
  const wrap = (node: React.ReactNode) =>
    Object.keys(style).length ? (
      <div className="op-block-style" style={style}>
        {node}
      </div>
    ) : (
      node
    );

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
      const src = String(block.props?.url ?? '');
      const srcSet = String(block.props?.srcset ?? block.props?.srcSet ?? '');
      const webp = String(block.props?.webpSrcset ?? '');
      const focalX = Number(block.props?.focalX ?? 0.5);
      const focalY = Number(block.props?.focalY ?? 0.5);
      const img = (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          srcSet={srcSet || undefined}
          sizes={srcSet ? '(min-width: 900px) 720px, 100vw' : undefined}
          alt={String(block.props?.alt ?? block.props?.caption ?? '')}
          style={{ objectPosition: `${focalX * 100}% ${focalY * 100}%` }}
        />
      );
      return wrap(
        <figure>
          {webp ? (
            <picture>
              <source type="image/webp" srcSet={webp} sizes="(min-width: 900px) 720px, 100vw" />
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
      const url = String(block.props?.url ?? '');
      const dim = Math.min(100, Math.max(0, Number(block.props?.dim ?? 50))) / 100;
      return wrap(
        <div
          className="op-cover"
          style={{
            position: 'relative',
            minHeight: 180,
            backgroundImage: url ? `url(${url})` : undefined,
            backgroundSize: 'cover',
            color: '#fff',
          }}
        >
          <div style={{ background: `rgba(0,0,0,${dim})`, padding: 24 }}>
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
      const href = String(block.props?.url ?? '');
      const label = String(block.props?.label ?? 'Button');
      return wrap(href ? <a className="op-button" href={href}>{label}</a> : <span className="op-button">{label}</span>);
    }
    case 'buttons':
      return wrap(<div className="op-buttons">{children}</div>);
    case 'pluginBlock':
      return wrap(
        <aside className={`my-4 rounded border border-zinc-200 px-3 py-2 text-sm${styleClass(block.props)}`}>
          {String(block.props?.text || block.props?.title || block.props?.name || 'Plugin block')}
        </aside>,
      );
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

export function BlockList({ blocks }: { blocks: Block[] }) {
  if (!Array.isArray(blocks)) return null;
  return (
    <>
      {blocks.map((block, i) => (
        <BlockView key={block.id ?? i} block={block} />
      ))}
    </>
  );
}

export function BlockRenderer({ blocks }: { blocks: unknown }) {
  return (
    <div className="op-prose">
      <BlockList blocks={(blocks as Block[]) ?? []} />
    </div>
  );
}
