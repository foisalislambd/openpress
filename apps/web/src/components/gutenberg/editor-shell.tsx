'use client';

import { ReactNode, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/client-api';
import { registerBlockVariation, registerDynamicBlock, type BlockVariation } from '@openpress/shared';
import { rememberBlockOwner } from './block-owners';
import { BlockInspector } from './block-inspector';
import { BlockCanvas } from './canvas';
import { Inserter, rememberBlock } from './inserter';
import { ListView } from './list-view';
import { EDITOR_SHORTCUTS, parseBlocksJson } from './editor-helpers';
import { OpenPressMark } from '@/components/brand/openpress-mark';
import { WpIcon } from './wp-icons';
import './editor.css';
import {
  asBlocks,
  createBlock,
  duplicateBlock,
  findBlock,
  insertAfter,
  insertChild,
  moveSibling,
  removeBlock,
  reorder,
  transformBlock,
  updateBlock,
  wrapInGroup,
  type CanvasBlock,
} from './tree';

export function EditorShell({
  initialBlocks,
  onChange,
  title,
  onTitleChange,
  backHref,
  backLabel,
  statusLabel,
  viewHref,
  saving,
  onSaveDraft,
  onReview,
  onPublish,
  publishLabel,
  notices,
  documentPanel,
}: {
  initialBlocks: unknown[];
  onChange: (blocks: unknown[]) => void;
  title: string;
  onTitleChange: (title: string) => void;
  backHref: string;
  backLabel: string;
  statusLabel: string;
  viewHref?: string;
  saving: boolean;
  onSaveDraft: () => void;
  onReview: () => void;
  onPublish: () => void;
  publishLabel: string;
  notices?: ReactNode;
  documentPanel: ReactNode;
}) {
  const [blocks, setBlocks] = useState<CanvasBlock[]>(() => asBlocks(initialBlocks));
  const [selected, setSelected] = useState<string | null>(blocks[0]?.id ?? null);
  const [inserter, setInserter] = useState(false);
  const [listView, setListView] = useState(false);
  const [sidebar, setSidebar] = useState(true);
  const [tab, setTab] = useState<'block' | 'document'>('document');
  const [focus, setFocus] = useState(false);
  const [styles, setStyles] = useState<{ block: string; name: string; label: string }[]>([]);
  const [pluginBlocks, setPluginBlocks] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [codeMode, setCodeMode] = useState(false);
  const [codeText, setCodeText] = useState('');
  const [codeError, setCodeError] = useState('');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    api<{ blocks?: { pluginId: string; name: string; title: string; description?: string; editor?: boolean; attributes?: { key: string; type?: 'string' | 'number' | 'boolean'; label?: string }[]; variations?: BlockVariation[] }[] }>(
      '/plugins/chrome',
    )
      .then((chrome) => {
        for (const block of chrome.blocks ?? []) {
          if (!block.name.includes('/')) continue;
          const attributes: Record<string, { type: 'string' | 'number' | 'boolean'; default?: string }> = {};
          for (const attribute of block.attributes ?? []) {
            attributes[attribute.key] = { type: attribute.type === 'number' || attribute.type === 'boolean' ? attribute.type : 'string', default: '' };
          }
          rememberBlockOwner(block.name, block.pluginId);
          registerDynamicBlock({
            name: block.name,
            title: block.title,
            category: 'widgets',
            icon: 'plugins',
            description: block.description || block.title,
            keywords: [block.name],
            attributes,
            supports: {},
            edit: block.editor ? 'app' : 'fields',
            inserter: true,
            transforms: [],
          });
          for (const variation of block.variations ?? []) {
            if (variation && typeof variation.name === 'string' && typeof variation.title === 'string') {
              registerBlockVariation(block.name, variation);
            }
          }
        }
        setPluginBlocks((count) => count + 1);
      })
      .catch((err) => {
        console.error('Could not load plugin blocks', err);
        setLoadError(err instanceof Error ? err.message : 'Could not load plugin blocks');
      });
    api<{ activeTheme?: string }>('/settings')
      .then(async (settings) => {
        if (!settings.activeTheme || settings.activeTheme === 'default') return;
        const theme = await api<{ styles?: { block: string; name: string; label: string }[] }>(`/themes/installed/${encodeURIComponent(settings.activeTheme)}`);
        setStyles(theme.styles ?? []);
      })
      .catch((err) => {
        console.error('Could not load theme block styles', err);
        setLoadError(err instanceof Error ? err.message : 'Could not load theme block styles');
      });
  }, []);
  const [more, setMore] = useState(false);
  const history = useRef<CanvasBlock[][]>([]);
  const future = useRef<CanvasBlock[][]>([]);
  const blocksRef = useRef(blocks);
  const selectedRef = useRef(selected);
  const actionsRef = useRef({ onSaveDraft, onPublish });
  useEffect(() => {
    selectedRef.current = selected;
    actionsRef.current = { onSaveDraft, onPublish };
  });
  const focusCanvas = useRef(false);
  useEffect(() => {
    blocksRef.current = blocks;
  }, [blocks]);
  useEffect(() => {
    if (!focusCanvas.current) return;
    const node = document.querySelector<HTMLTextAreaElement>('.op-gb-write');
    if (!node) return;
    node.focus();
    focusCanvas.current = false;
  }, [blocks, selected]);

  function commit(recipe: (current: CanvasBlock[]) => CanvasBlock[]) {
    setBlocks((current) => {
      const next = recipe(current);
      if (next === current) return current;
      history.current = [...history.current, current].slice(-40);
      future.current = [];
      return next;
    });
  }

  function undo() {
    const previous = history.current.pop();
    if (!previous) return;
    setBlocks((current) => {
      future.current.push(current);
      return previous;
    });
  }

  function redo() {
    const next = future.current.pop();
    if (!next) return;
    setBlocks((current) => {
      history.current.push(current);
      return next;
    });
  }

  useEffect(() => {
    onChange(blocks);
  }, [blocks, onChange]);

  function applyCode(): boolean {
    const parsed = parseBlocksJson(codeTextRef.current);
    if (!parsed.ok) {
      setCodeError(parsed.error);
      return false;
    }
    const next = asBlocks(parsed.blocks);
    commit(() => next);
    setSelected(next[0]?.id ?? null);
    setCodeError('');
    return true;
  }

  function toggleCodeMode() {
    if (codeModeRef.current) {
      if (applyCode()) setCodeMode(false);
    } else {
      setCodeText(JSON.stringify(blocksRef.current, null, 2));
      setCodeError('');
      setCodeMode(true);
      setInserter(false);
      setListView(false);
    }
  }

  const codeModeRef = useRef(false);
  const codeTextRef = useRef('');
  const toggleCodeRef = useRef(toggleCodeMode);
  useEffect(() => {
    codeModeRef.current = codeMode;
    codeTextRef.current = codeText;
    toggleCodeRef.current = toggleCodeMode;
  });

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (event.key === 'Escape') {
        setInserter(false);
        setMore(false);
        setShortcutsOpen(false);
      }
      if (mod && !event.shiftKey && !event.altKey && key === 's') {
        event.preventDefault();
        actionsRef.current.onSaveDraft();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && key === 'p') {
        event.preventDefault();
        actionsRef.current.onPublish();
        return;
      }
      if (mod && event.shiftKey && event.altKey && (key === 'm' || event.code === 'KeyM')) {
        event.preventDefault();
        toggleCodeRef.current();
        return;
      }
      if (event.altKey && event.shiftKey && (key === 'o' || event.code === 'KeyO')) {
        event.preventDefault();
        setListView((value) => !value);
        setInserter(false);
        return;
      }
      if (event.altKey && event.shiftKey && (key === 'i' || event.code === 'KeyI')) {
        event.preventDefault();
        setInserter((value) => !value);
        setListView(false);
        return;
      }
      if (mod && event.shiftKey && !event.altKey && key === 'd') {
        event.preventDefault();
        const id = selectedRef.current;
        if (id) commit((current) => duplicateBlock(current, id));
        return;
      }
      if (event.altKey && event.shiftKey && (key === 'z' || event.code === 'KeyZ') && !typing) {
        event.preventDefault();
        const id = selectedRef.current;
        if (id) {
          commit((current) => removeBlock(current, id));
          setSelected(null);
        }
        return;
      }
      if (event.altKey && event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const id = selectedRef.current;
        if (id) commit((current) => moveSibling(current, id, event.key === 'ArrowUp' ? -1 : 1));
        return;
      }
      if (mod && key === 'z' && !typing) {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      }
      if (mod && event.shiftKey && key === 'z' && typing) {
        event.preventDefault();
        redo();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // commit/undo/redo only touch refs + setState; register once.
  }, []);

  function insert(type: string, after: string | null = selected) {
    if (type.startsWith('pattern:')) {
      const id = type.slice('pattern:'.length);
      api<{ id: string; content: unknown[] }[]>('/modeling/patterns')
        .then((patterns) => {
          const pattern = patterns.find((item) => item.id === id);
          if (!pattern) return;
          const created = asBlocks(pattern.content);
          commit((current) => created.reduce((list, block) => insertAfter(list, after, block), current));
        })
        .catch((err) => {
          console.error('Could not insert the pattern', err);
          setLoadError(err instanceof Error ? err.message : 'Could not insert the pattern');
        });
      return;
    }
    const block = createBlock(type);
    rememberBlock(type);
    commit((current) => insertAfter(current, after, block));
    setSelected(block.id);
    setTab('block');
  }

  function insertBlock(block: CanvasBlock) {
    rememberBlock(block.type);
    commit((current) => insertAfter(current, selected, block));
    setSelected(block.id);
    setTab('block');
  }

  const active = selected ? findBlock(blocks, selected) : null;

  return (
    <div className={`op-gb ${focus ? 'is-focus' : ''}`}>
      <header className="op-gb-header">
        <div className="op-gb-tools" role="toolbar" aria-label="Document tools">
          <Link className="op-gb-back" href={backHref} aria-label={backLabel}>
            <OpenPressMark size={24} />
          </Link>
          {!focus ? (
            <button
              type="button"
              className={`op-gb-plus ${inserter ? 'is-on' : ''}`}
              aria-label={inserter ? 'Close block inserter' : 'Block Inserter'}
              aria-expanded={inserter}
              onClick={() => { setInserter((value) => !value); setListView(false); }}
            >
              <WpIcon name="plus" />
            </button>
          ) : null}
          <button type="button" className="op-gb-icon" aria-label="Undo" onClick={undo}><WpIcon name="undo" /></button>
          <button type="button" className="op-gb-icon" aria-label="Redo" onClick={redo}><WpIcon name="redo" /></button>
          {!focus ? (
            <button type="button" className={`op-gb-icon ${listView ? 'is-on' : ''}`} aria-label="Document Overview" aria-pressed={listView} onClick={() => { setListView((value) => !value); setInserter(false); }}>
              <WpIcon name="list-view" />
            </button>
          ) : null}
        </div>
        <div className="op-gb-docbar" title={title || 'Untitled'}>{title || 'Untitled'}</div>
        <div className="op-gb-header-end">
          <span className="op-gb-saved">{saving ? 'Saving…' : statusLabel}</span>
          {viewHref ? (
            <a className="op-gb-icon" href={viewHref} target="_blank" rel="noreferrer" aria-label="View">
              <WpIcon name="external" />
            </a>
          ) : null}
          <button type="button" className="op-gb-publish" disabled={saving} onClick={onPublish}>{publishLabel}</button>
          <button type="button" className={`op-gb-icon ${sidebar ? 'is-on' : ''}`} aria-label="Settings" aria-pressed={sidebar} onClick={() => setSidebar((value) => !value)}>
            <WpIcon name="drawer-right" />
          </button>
          <span className="op-gb-more">
            <button type="button" className="op-gb-icon" aria-label="Options" aria-expanded={more} onClick={() => setMore((value) => !value)}>
              <WpIcon name="more-vertical" />
            </button>
            {more ? (
              <div className="op-gb-menu" role="menu">
                <button type="button" disabled={saving} onClick={() => { onSaveDraft(); setMore(false); }}>Save draft</button>
                <button type="button" disabled={saving} onClick={() => { onReview(); setMore(false); }}>Submit for review</button>
                <button type="button" onClick={() => { setFocus((value) => !value); setMore(false); }}>Distraction free</button>
                <button type="button" onClick={() => { toggleCodeMode(); setMore(false); }}>
                  {codeMode ? 'Visual editor' : 'Code editor (JSON)'}
                </button>
                <button type="button" onClick={() => { setShortcutsOpen(true); setMore(false); }}>Keyboard shortcuts</button>
              </div>
            ) : null}
          </span>
        </div>
      </header>
      {notices || loadError ? (
        <div className="op-gb-notices">
          {loadError ? (
            <p className="op-notice is-error" role="alert">
              {loadError}
            </p>
          ) : null}
          {notices}
        </div>
      ) : null}
      <div className="op-gb-body">
        {inserter && !focus && !codeMode ? (
          <Inserter onInsert={(type) => insert(type)} onInsertBlock={insertBlock} />
        ) : null}
        {listView && !focus && !codeMode ? (
          <ListView
            blocks={blocks}
            selected={selected}
            onSelect={(id) => { setSelected(id); setTab('block'); }}
            onMove={(id, direction) => commit((current) => moveSibling(current, id, direction))}
          />
        ) : null}
        <main className="op-gb-canvas" onClick={() => setSelected(null)}>
          {codeMode ? (
            <div className="op-gb-code" onClick={(event) => event.stopPropagation()}>
              <p className="op-gb-label">Code editor — blocks as JSON</p>
              <textarea
                className="op-gb-code-text"
                aria-label="Blocks JSON"
                spellCheck={false}
                value={codeText}
                onChange={(event) => setCodeText(event.target.value)}
              />
              {codeError ? (
                <p className="op-notice is-error" role="alert">{codeError}</p>
              ) : null}
              <div className="op-gb-code-actions">
                <button type="button" className="op-gb-publish" onClick={() => { if (applyCode()) setCodeMode(false); }}>
                  Apply &amp; return to visual editor
                </button>
                <button type="button" className="op-gb-textbtn" onClick={() => setCodeMode(false)}>
                  Discard changes
                </button>
              </div>
            </div>
          ) : (
          <div className="op-gb-flow">
            <input
              className="op-gb-title"
              aria-label="Add title"
              placeholder="Add title"
              value={title}
              onChange={(event) => onTitleChange(event.target.value)}
              onClick={(event) => event.stopPropagation()}
            />
            <BlockCanvas key={pluginBlocks}
              blocks={blocks}
              selected={selected}
              onSelect={(id) => { setSelected(id); setTab('block'); }}
              onText={(id, text) => commit((current) => updateBlock(current, id, (block) => ({ ...block, content: [{ type: 'text', text, styles: block.content[0]?.styles ?? {} }] })))}
              onProps={(id, props) => commit((current) => updateBlock(current, id, (block) => ({ ...block, props })))}
              onMove={(id, direction) => commit((current) => moveSibling(current, id, direction))}
              onTransform={(id, type) => { rememberBlock(type); commit((current) => transformBlock(current, id, type)); }}
              onAlign={(id, align) => commit((current) => updateBlock(current, id, (block) => ({ ...block, props: { ...block.props, align } })))}
              onDuplicate={(id) => commit((current) => duplicateBlock(current, id))}
              onRemove={(id) => { commit((current) => removeBlock(current, id)); setSelected(null); }}
              onCopy={(id) => {
                const block = findBlock(blocksRef.current, id);
                if (block) void navigator.clipboard?.writeText(JSON.stringify(block));
              }}
              onGroup={(id) => commit((current) => wrapInGroup(current, id))}
              onLevel={(id, level) => commit((current) => updateBlock(current, id, (block) => ({ ...block, props: { ...block.props, level } })))}
              onInsert={(type) => insert(type)}
              onAddChild={(parentId, type) => {
                const child = createBlock(type);
                commit((current) => insertChild(current, parentId, child));
                setSelected(child.id);
              }}
              onReorder={(fromId, toId) => commit((current) => reorder(current, fromId, toId))}
            />
            {blocks.length === 0 ? (
              <button
                type="button"
                className="op-gb-placeholder"
                onClick={(event) => {
                  event.stopPropagation();
                  focusCanvas.current = true;
                  insert('paragraph', null);
                }}
              >
                Type / to choose a block
              </button>
            ) : (
              <div className="op-gb-appender">
                <button type="button" className="op-gb-icon" aria-label="Add block" onClick={(event) => { event.stopPropagation(); setInserter(true); setListView(false); }}>
                  <WpIcon name="plus" />
                </button>
              </div>
            )}
          </div>
          )}
        </main>
        {sidebar && !focus ? (
          <aside className="op-gb-sidebar" aria-label="Editor settings">
            <div className="op-gb-tabs">
              <button type="button" className={tab === 'block' ? 'is-on' : ''} onClick={() => setTab('block')}>Block</button>
              <button type="button" className={tab === 'document' ? 'is-on' : ''} onClick={() => setTab('document')}>Document</button>
            </div>
            {tab === 'block' ? (
              <BlockInspector
                block={active}
                styles={styles}
                onChange={(patch) => {
                  if (!active) return;
                  commit((current) => updateBlock(current, active.id, (block) => ({ ...block, ...patch, props: patch.props ?? block.props })));
                }}
              />
            ) : (
              <div className="op-gb-doc op-gb-panel">{documentPanel}</div>
            )}
          </aside>
        ) : null}
      </div>
      {shortcutsOpen ? (
        <div className="op-gb-modal-backdrop" onClick={() => setShortcutsOpen(false)}>
          <div
            className="op-gb-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
            onClick={(event) => event.stopPropagation()}
          >
            <p className="op-gb-label">Keyboard shortcuts</p>
            <table className="op-gb-shortcuts">
              <tbody>
                {EDITOR_SHORTCUTS.map((shortcut) => (
                  <tr key={shortcut.keys}>
                    <td><kbd>{shortcut.keys}</kbd></td>
                    <td>{shortcut.action}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button type="button" className="op-gb-textbtn" onClick={() => setShortcutsOpen(false)}>
              Close
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
