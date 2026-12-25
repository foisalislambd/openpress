'use client';

import { useEffect, useMemo, useState } from 'react';
import * as shared from '@openpress/shared';
import { BLOCK_CATEGORIES, getBlockTypes, type BlockDefinition } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { filterPatterns, patternCategories } from './editor-helpers';
import { blockFromVariation, type BlockVariationLike, type CanvasBlock } from './tree';
import { WpIcon } from './wp-icons';

export interface InserterPattern {
  id: string;
  title: string;
  content: unknown[];
  category?: string;
  categories?: string[];
  keywords?: string[];
  description?: string;
}

type Variation = BlockVariationLike & { title?: string; description?: string; icon?: string; keywords?: string[] };

/**
 * Registered block variations from shared (getBlockVariations). The export
 * may take a block name (WordPress style) or none; support both and stay
 * empty until the registry provides it.
 */
function loadVariations(blocks: BlockDefinition[]): Variation[] {
  const getAll = (shared as { getAllBlockVariations?: () => Record<string, Variation[]> }).getAllBlockVariations;
  if (typeof getAll === 'function') {
    try {
      return Object.entries(getAll()).flatMap(([blockName, items]) =>
        items.map((item) => ({ blockName, ...item })),
      );
    } catch (err) {
      console.error('getAllBlockVariations() failed, trying per-block', err);
    }
  }
  const get = (shared as { getBlockVariations?: (name: string) => unknown }).getBlockVariations;
  if (typeof get !== 'function') return [];
  const collected: Variation[] = [];
  for (const block of blocks) {
    try {
      const items = get(block.name);
      if (Array.isArray(items)) {
        for (const item of items as Variation[]) {
          collected.push({ blockName: block.name, ...item });
        }
      }
    } catch (err) {
      console.error(`getBlockVariations(${block.name}) failed`, err);
    }
  }
  return collected;
}

const RECENT = 'op_recent_blocks';

export function rememberBlock(name: string) {
  const current = recentNames().filter((item) => item !== name);
  localStorage.setItem(RECENT, JSON.stringify([name, ...current].slice(0, 6)));
}

function recentNames() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch (err) {
    console.error('Failed to read recent blocks', err);
    return [];
  }
}

export function Inserter({
  onInsert,
  onInsertBlock,
}: {
  onInsert: (type: string) => void;
  onInsertBlock?: (block: CanvasBlock) => void;
}) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<'blocks' | 'patterns'>('blocks');
  const [category, setCategory] = useState('all');
  const [patterns, setPatterns] = useState<InserterPattern[]>([]);
  const [patternQuery, setPatternQuery] = useState('');
  const [patternCategory, setPatternCategory] = useState('all');
  const [patternsError, setPatternsError] = useState('');
  const blocks = getBlockTypes().filter((block) => block.inserter);
  const recent = recentNames()
    .map((name) => blocks.find((block) => block.name === name))
    .filter((block): block is BlockDefinition => Boolean(block));
  const needle = query.trim().toLowerCase();
  const allVariations = useMemo(() => loadVariations(getBlockTypes().filter((block) => block.inserter)), []);
  const variations = allVariations.filter((variation) => {
    if (!needle) return category === 'all';
    return [variation.title ?? '', variation.name ?? '', variation.description ?? '', ...(variation.keywords ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(needle);
  });
  const filtered = blocks.filter((block) => {
    if (!needle) return true;
    return [block.title, block.description, ...block.keywords, block.name].join(' ').toLowerCase().includes(needle);
  });

  useEffect(() => {
    if (tab !== 'patterns') return;
    api<InserterPattern[]>('/modeling/patterns')
      .then((next) => {
        setPatterns(next);
        setPatternsError('');
      })
      .catch((err: unknown) => {
        console.error('Failed to load patterns', err);
        setPatterns([]);
        setPatternsError('Could not load saved patterns.');
      });
  }, [tab]);

  return (
    <aside className="op-gb-inserter" aria-label="Block inserter">
      <div className="op-gb-tabs">
        <button type="button" className={tab === 'blocks' ? 'is-on' : ''} onClick={() => setTab('blocks')}>Blocks</button>
        <button type="button" className={tab === 'patterns' ? 'is-on' : ''} onClick={() => setTab('patterns')}>Patterns</button>
      </div>
      <div className="op-gb-panel">
        {tab === 'patterns' ? (
          <div>
            <input
              className="op-gb-search"
              placeholder="Search patterns"
              value={patternQuery}
              aria-label="Search patterns"
              onChange={(event) => setPatternQuery(event.target.value)}
            />
            {patternCategories(patterns).length ? (
              <div className="op-gb-cats" role="tablist" aria-label="Pattern categories">
                <button type="button" className={patternCategory === 'all' ? 'is-on' : ''} onClick={() => setPatternCategory('all')}>All</button>
                {patternCategories(patterns).map((item) => (
                  <button key={item} type="button" className={patternCategory === item ? 'is-on' : ''} onClick={() => setPatternCategory(item)}>{item}</button>
                ))}
              </div>
            ) : null}
            <p style={{ color: '#757575' }}>Saved patterns on this site. The block directory is not part of this editor.</p>
            {filterPatterns(patterns, patternQuery, patternCategory).map((pattern) => (
              <button key={pattern.id} type="button" className="op-gb-card" style={{ width: '100%', marginBottom: 8 }} onClick={() => onInsert(`pattern:${pattern.id}`)}>
                {pattern.title}
              </button>
            ))}
            {patternsError ? (
              <p role="alert" style={{ color: '#b32d2e' }}>
                {patternsError}
              </p>
            ) : patterns.length === 0 ? (
              <p>No saved patterns yet.</p>
            ) : filterPatterns(patterns, patternQuery, patternCategory).length === 0 ? (
              <p>No patterns match.</p>
            ) : null}
          </div>
        ) : (
          <>
            <input className="op-gb-search" placeholder="Search" value={query} aria-label="Search blocks" onChange={(event) => setQuery(event.target.value)} />
            {!needle ? (
              <div className="op-gb-cats" role="tablist" aria-label="Block categories">
                <button type="button" className={category === 'all' ? 'is-on' : ''} onClick={() => setCategory('all')}>All</button>
                {BLOCK_CATEGORIES.map((item) => (
                  <button key={item.name} type="button" className={category === item.name ? 'is-on' : ''} onClick={() => setCategory(item.name)}>{item.title}</button>
                ))}
              </div>
            ) : null}
            {!needle && recent.length ? (
              <>
                <p className="op-gb-cat">Recent</p>
                <div className="op-gb-grid">
                  {recent.map((block) => (
                    <BlockCard key={block.name} block={block} onInsert={onInsert} />
                  ))}
                </div>
              </>
            ) : null}
            {variations.length ? (
              <section>
                <p className="op-gb-cat">Variations</p>
                <div className="op-gb-grid">
                  {variations.map((variation, index) => (
                    <button
                      key={`${variation.blockName ?? variation.type ?? 'variation'}-${variation.name ?? index}`}
                      type="button"
                      className="op-gb-card"
                      title={variation.description}
                      onClick={() => {
                        const block = blockFromVariation(variation);
                        if (block && onInsertBlock) onInsertBlock(block);
                        else if (block) onInsert(block.type);
                      }}
                    >
                      <WpIcon name={variation.icon ?? 'block-default'} />
                      <span>{variation.title ?? variation.name ?? variation.blockName}</span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
            {BLOCK_CATEGORIES.map((item) => {
              if (category !== 'all' && item.name !== category) return null;
              const items = filtered.filter((block) => block.category === item.name);
              if (!items.length) return null;
              return (
                <section key={item.name}>
                  <p className="op-gb-cat">{item.title}</p>
                  <div className="op-gb-grid">
                    {items.map((block) => (
                      <BlockCard key={block.name} block={block} onInsert={onInsert} />
                    ))}
                  </div>
                </section>
              );
            })}
          </>
        )}
      </div>
    </aside>
  );
}

function BlockCard({ block, onInsert }: { block: BlockDefinition; onInsert: (type: string) => void }) {
  return (
    <button type="button" className="op-gb-card" onClick={() => onInsert(block.name)}>
      <WpIcon name={block.icon} />
      <span>{block.title}</span>
    </button>
  );
}

export function SlashMenu({ query, onPick }: { query: string; onPick: (type: string) => void }) {
  const needle = query.toLowerCase();
  const items = getBlockTypes()
    .filter((block) => block.inserter && block.title.toLowerCase().includes(needle))
    .slice(0, 8);
  if (!items.length) return null;
  return (
    <div className="op-gb-slash" role="listbox" aria-label="Slash inserter">
      {items.map((block) => (
        <button key={block.name} type="button" onClick={() => onPick(block.name)}>
          <WpIcon name={block.icon} /> {block.title}
        </button>
      ))}
    </div>
  );
}
