'use client';

import { useEffect, useRef, useState } from 'react';
import { blockStyleObject, embedIframeSrc, getBlockType, sanitizeHtml } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { effectiveLocks, type BlockLocks } from './editor-helpers';
import { BlockToolbar } from './block-toolbar';
import { SlashMenu } from './inserter';
import { textOf, type CanvasBlock } from './tree';
import { IsolatedFrame } from '@/components/admin/isolated-frame';
import { blockOwner } from './block-owners';

export function BlockCanvas({
  blocks,
  selected,
  onSelect,
  onText,
  onProps,
  onMove,
  onTransform,
  onAlign,
  onDuplicate,
  onRemove,
  onCopy,
  onGroup,
  onLevel,
  onInsert,
  onAddChild,
  onReorder,
}: {
  blocks: CanvasBlock[];
  selected: string | null;
  onSelect: (id: string) => void;
  onText: (id: string, text: string) => void;
  onProps: (id: string, props: CanvasBlock['props']) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  onTransform: (id: string, type: string) => void;
  onAlign: (id: string, align: string) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
  onCopy: (id: string) => void;
  onGroup: (id: string) => void;
  onLevel: (id: string, level: number) => void;
  onInsert: (type: string) => void;
  onAddChild: (parentId: string, type: string) => void;
  onReorder: (fromId: string, toId: string) => void;
  ancestors?: CanvasBlock[];
}) {
  return (
    <>
      {blocks.map((block) => (
        <BlockFrame
          key={block.id}
          block={block}
          selected={selected}
          onSelect={onSelect}
          onText={onText}
          onProps={onProps}
          onMove={onMove}
          onTransform={onTransform}
          onAlign={onAlign}
          onDuplicate={onDuplicate}
          onRemove={onRemove}
          onCopy={onCopy}
          onGroup={onGroup}
          onLevel={onLevel}
          onInsert={onInsert}
          onAddChild={onAddChild}
          onReorder={onReorder}
        />
      ))}
    </>
  );
}

function BlockFrame(props: {
  block: CanvasBlock;
  selected: string | null;
  onSelect: (id: string) => void;
  onText: (id: string, text: string) => void;
  onProps: (id: string, props: CanvasBlock['props']) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  onTransform: (id: string, type: string) => void;
  onAlign: (id: string, align: string) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
  onCopy: (id: string) => void;
  onGroup: (id: string) => void;
  onLevel: (id: string, level: number) => void;
  onInsert: (type: string) => void;
  onAddChild: (parentId: string, type: string) => void;
  onReorder: (fromId: string, toId: string) => void;
  ancestors?: CanvasBlock[];
}) {
  const { block, selected } = props;
  const ancestors = props.ancestors ?? [];
  const locks: BlockLocks = effectiveLocks(block.props, ancestors.map((item) => item.props));
  const childAncestors = [...ancestors, block];
  const definition = getBlockType(block.type);
  const isSelected = selected === block.id;
  const [slash, setSlash] = useState('');
  const edit = definition?.edit ?? 'text';
  const columns = block.type === 'columns' || block.type === 'gallery' || block.type === 'buttons';

  function changeText(value: string) {
    if (value.startsWith('/')) {
      setSlash(value.slice(1));
      props.onText(block.id, value);
      return;
    }
    setSlash('');
    props.onText(block.id, value);
  }

  return (
    <div
      className={`op-gb-block ${isSelected ? 'is-selected' : ''}`}
      style={blockStyleObject(block.props)}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const from = event.dataTransfer.getData('text/plain');
        if (from) props.onReorder(from, block.id);
      }}
      onClick={(event) => {
        event.stopPropagation();
        props.onSelect(block.id);
      }}
    >
      {isSelected ? (
        <BlockToolbar
          block={block}
          locks={locks}
          onMove={(direction) => props.onMove(block.id, direction)}
          onTransform={(type) => props.onTransform(block.id, type)}
          onAlign={(align) => props.onAlign(block.id, align)}
          onDuplicate={() => props.onDuplicate(block.id)}
          onRemove={() => props.onRemove(block.id)}
          onCopy={() => props.onCopy(block.id)}
          onGroup={() => props.onGroup(block.id)}
          onLevel={(level) => props.onLevel(block.id, level)}
        />
      ) : null}
      {edit === 'text' ? (
        <div style={{ position: 'relative' }}>
          <textarea
            className={`op-gb-write ${block.type === 'heading' ? 'is-heading' : ''} ${block.type === 'codeBlock' || block.type === 'preformatted' || block.type === 'verse' ? 'is-code' : ''}`}
            rows={block.type === 'paragraph' ? 2 : 1}
            aria-label={definition?.title ?? block.type}
            placeholder={block.type === 'paragraph' ? 'Type / to choose a block' : definition?.title}
            value={textOf(block)}
            readOnly={locks.edit}
            onChange={(event) => changeText(event.target.value)}
            onKeyDown={(event) => {
              if (slash && event.key === 'Enter') {
                event.preventDefault();
                const match = definition && getBlockType(slash) ? slash : '';
                const picked = match || slash;
                if (getBlockType(picked)?.inserter) {
                  props.onTransform(block.id, picked);
                  props.onText(block.id, '');
                  setSlash('');
                }
              }
            }}
          />
          {slash ? (
            <SlashMenu
              query={slash}
              onPick={(type) => {
                props.onTransform(block.id, type);
                props.onText(block.id, '');
                setSlash('');
              }}
            />
          ) : null}
        </div>
      ) : null}
      {edit === 'fields' ? (
        <div className="op-gb-panel">
          {Object.entries(definition?.attributes ?? {}).map(([key, attribute]) => (
            <label key={key} className="op-gb-field">
              {attributeLabel(key)}
              <input
                disabled={locks.edit}
                type={attribute.type === 'number' ? 'number' : 'text'}
                value={String(block.props[key] ?? attribute.default ?? '')}
                onChange={(event) =>
                  props.onProps(block.id, {
                    ...block.props,
                    [key]: attribute.type === 'number' ? Number(event.target.value) : event.target.value,
                  })
                }
              />
            </label>
          ))}
        </div>
      ) : null}
      {edit === 'app' ? (
        <IsolatedFrame
          title={`${definition?.title ?? block.type} editor`}
          pluginId={blockOwner(block.type)}
          src={`/api/plugins/block-editor?name=${encodeURIComponent(block.type)}`}
          className="min-h-40 w-full border border-[#c3c4c7] bg-white"
          attributes={block.props}
          allowedKeys={Object.keys(definition?.attributes ?? {})}
          onAttributes={(next) => props.onProps(block.id, { ...block.props, ...next })}
        />
      ) : null}
      {edit === 'separator' ? <hr /> : null}
      {edit === 'spacer' ? <div style={{ height: Number(block.props.height ?? 48), background: 'repeating-linear-gradient(45deg,#f0f0f0,#f0f0f0 6px,#fff 6px,#fff 12px)' }} /> : null}
      {edit === 'html' ? (
        <textarea
          className="op-gb-write is-code"
          rows={4}
          aria-label="Custom HTML"
          readOnly={locks.edit}
          value={String(block.props.html ?? '')}
          onChange={(event) => props.onProps(block.id, { ...block.props, html: event.target.value })}
        />
      ) : null}
      {edit === 'table' ? <TableGrid block={block} onProps={(next) => props.onProps(block.id, next)} /> : null}
      {(edit as string) === 'dynamic' || (definition as { dynamic?: boolean } | undefined)?.dynamic ? (
        <DynamicPreview block={block} title={definition?.title ?? block.type} />
      ) : null}
      {block.type === 'embed' ? (
        <EmbedPreview block={block} readOnly={locks.edit} onProps={(next) => props.onProps(block.id, next)} />
      ) : edit === 'media' || edit === 'url' ? (
        <MediaPreview block={block} />
      ) : null}
      {definition?.supports.text && edit !== 'text' ? (
        <textarea
          className="op-gb-write"
          rows={2}
          aria-label={`${definition.title} text`}
          readOnly={locks.edit}
          value={textOf(block)}
          onChange={(event) => props.onText(block.id, event.target.value)}
        />
      ) : null}
      {block.type === 'details' ? (
        <details className="op-gb-details" open>
          <summary>{String(block.props.summary ?? 'Details')}</summary>
          <div>
            {block.children.map((child) => (
              <BlockFrame key={child.id} {...props} block={child} ancestors={childAncestors} />
            ))}
          </div>
        </details>
      ) : null}
      {block.type !== 'details' && (edit === 'container' || block.children.length) ? (
        <div className={columns ? 'op-gb-columns' : undefined}>
          {block.children.map((child) => (
            <div key={child.id} className={columns ? 'op-gb-column' : undefined}>
              <BlockFrame {...props} block={child} ancestors={childAncestors} />
            </div>
          ))}
        </div>
      ) : null}
      {isSelected && !['all', 'insert', 'contentOnly'].includes(String(block.props.templateLock ?? '')) && (block.type === 'columns' || block.type === 'group' || block.type === 'list' || block.type === 'gallery' || block.type === 'buttons' || block.type === 'details') ? (
        <button
          type="button"
          className="op-gb-textbtn"
          onClick={() => props.onAddChild(block.id, childType(block.type))}
        >
          Add {childLabel(block.type)}
        </button>
      ) : null}
    </div>
  );
}

function childType(type: string) {
  if (type === 'columns') return 'column';
  if (type === 'list') return 'bulletListItem';
  if (type === 'gallery') return 'image';
  if (type === 'buttons') return 'button';
  if (type === 'details') return 'paragraph';
  return 'paragraph';
}

function childLabel(type: string) {
  if (type === 'columns') return 'column';
  if (type === 'list') return 'list item';
  if (type === 'gallery') return 'image';
  if (type === 'buttons') return 'button';
  if (type === 'details') return 'block';
  return 'block';
}

function MediaPreview({ block }: { block: CanvasBlock }) {
  const url = String(block.props.url ?? '');
  if (block.type === 'image' && url) {
    return <img className="op-gb-preview" src={url} alt={String(block.props.alt ?? '')} />;
  }
  if (block.type === 'cover') {
    return (
      <div style={{ minHeight: 120, padding: 16, color: '#fff', background: url ? `linear-gradient(rgba(0,0,0,.4), rgba(0,0,0,.4)), url(${url}) center/cover` : '#1e1e1e' }}>
        {textOf(block) || 'Cover'}
      </div>
    );
  }
  return <p style={{ color: '#757575' }}>{url || 'Add a URL in the block settings.'}</p>;
}

function attributeLabel(key: string) {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function TableGrid({ block, onProps }: { block: CanvasBlock; onProps: (props: CanvasBlock['props']) => void }) {
  let rows: string[][] = [['', ''], ['', '']];
  try {
    const parsed = JSON.parse(String(block.props.rows ?? '[]'));
    if (Array.isArray(parsed)) rows = parsed.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : ['']));
  } catch (err) {
    console.error('Failed to parse table rows', err);
    rows = [['', '']];
  }
  function write(next: string[][]) {
    onProps({ ...block.props, rows: JSON.stringify(next) });
  }
  return (
    <div>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} style={{ border: '1px solid #e0e0e0' }}>
                  <input
                    aria-label={`Row ${rowIndex + 1} column ${cellIndex + 1}`}
                    value={cell}
                    style={{ width: '100%', border: 0, padding: 6 }}
                    onChange={(event) => {
                      const next = rows.map((line) => line.slice());
                      next[rowIndex][cellIndex] = event.target.value;
                      write(next);
                    }}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="op-gb-textbtn" onClick={() => write([...rows, rows[0].map(() => '')])}>Add row</button>
    </div>
  );
}

/** Extract rendered HTML from expanded preview blocks (props.html / html / text). */
function previewHtml(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      const record = item as { props?: Record<string, unknown>; html?: unknown; content?: { text?: string }[]; children?: unknown };
      if (typeof record.props?.html === 'string') return record.props.html;
      if (typeof record.html === 'string') return record.html;
      const text = (record.content ?? []).map((part) => part.text ?? '').join('');
      return text + previewHtml(record.children);
    })
    .join('');
}

/**
 * Server-rendered (dynamic) blocks: ask the API to expand the block and
 * show the sanitized HTML, debounced while attributes change. Falls back
 * to a labelled placeholder when the preview is unavailable.
 */
function DynamicPreview({ block, title }: { block: CanvasBlock; title: string }) {
  const [html, setHtml] = useState('');
  const [failed, setFailed] = useState(false);
  const blockRef = useRef(block);
  useEffect(() => {
    blockRef.current = block;
  });
  const signature = `${block.type}:${JSON.stringify(block.props)}`;

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      api<{ blocks?: unknown[] }>('/dynamic-blocks/preview', {
        method: 'POST',
        body: JSON.stringify({ blocks: [blockRef.current] }),
      })
        .then((data) => {
          if (cancelled) return;
          setHtml(sanitizeHtml(previewHtml(data.blocks)));
          setFailed(false);
        })
        .catch((err: unknown) => {
          console.error('Dynamic block preview failed', err);
          if (!cancelled) setFailed(true);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [signature]);

  if (html && !failed) {
    return <div className="op-gb-dynamic" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return (
    <div className="op-gb-dynamic op-gb-dynamic-fallback">
      <p style={{ color: '#757575', margin: 0 }}>
        {title} (dynamic block{failed ? ' — preview unavailable' : ' — loading preview…'})
      </p>
    </div>
  );
}

interface OembedDescriptor {
  title?: string;
  providerName?: string;
  iframeSrc?: string;
  html?: string;
}

/**
 * Embed block: on URL set/blur, resolve oEmbed discovery, store the
 * provider/title on the block, and render only an allowlisted iframe
 * (embedIframeSrc) or sanitized provider HTML; otherwise a plain link.
 */
function EmbedPreview({
  block,
  readOnly,
  onProps,
}: {
  block: CanvasBlock;
  readOnly: boolean;
  onProps: (props: CanvasBlock['props']) => void;
}) {
  const url = String(block.props.url ?? '');
  const [error, setError] = useState('');
  const propsRef = useRef(block.props);
  useEffect(() => {
    propsRef.current = block.props;
  });

  async function discover(target: string) {
    const trimmed = target.trim();
    if (!trimmed || propsRef.current.providerUrl === trimmed) return;
    try {
      const data = await api<OembedDescriptor>(`/oembed/discover?url=${encodeURIComponent(trimmed)}`);
      setError('');
      onProps({
        ...propsRef.current,
        url: trimmed,
        provider: data.providerName ?? '',
        title: data.title ?? '',
        providerUrl: trimmed,
        ...(data.iframeSrc ? { iframeSrc: data.iframeSrc } : {}),
        ...(data.html ? { embedHtml: data.html } : {}),
      });
    } catch (err) {
      console.error('oEmbed discovery failed', err);
      setError('Could not embed that URL.');
    }
  }

  // Resolve when a URL arrives from elsewhere (inspector, paste, load).
  useEffect(() => {
    if (!url.trim() || block.props.providerUrl === url.trim()) return;
    const timer = setTimeout(() => void discover(url), 600);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const iframeSrc = embedIframeSrc(url) ?? embedIframeSrc(String(block.props.iframeSrc ?? ''));
  const providerHtml = typeof block.props.embedHtml === 'string' ? sanitizeHtml(block.props.embedHtml) : '';
  return (
    <div className="op-gb-embed">
      <input
        type="url"
        className="op-gb-embed-url"
        aria-label="Embed URL"
        placeholder="Paste a URL to embed…"
        value={url}
        readOnly={readOnly}
        onChange={(event) => onProps({ ...block.props, url: event.target.value, providerUrl: '' })}
        onBlur={(event) => void discover(event.target.value)}
      />
      {error ? (
        <p role="alert" style={{ color: '#b32d2e' }}>{error}</p>
      ) : null}
      {iframeSrc ? (
        <iframe
          className="op-gb-embed-frame"
          src={iframeSrc}
          title={String(block.props.title || block.props.provider || 'Embedded content')}
          loading="lazy"
          allowFullScreen
          sandbox="allow-scripts allow-same-origin allow-presentation"
        />
      ) : providerHtml ? (
        <div dangerouslySetInnerHTML={{ __html: providerHtml }} />
      ) : url ? (
        <p style={{ color: '#757575' }}>
          {block.props.provider ? `${String(block.props.provider)}: ` : ''}
          {block.props.title ? String(block.props.title) : url}
        </p>
      ) : null}
    </div>
  );
}
