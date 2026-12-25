'use client';

import { useEffect, useState } from 'react';
import {
  BLOCK_STYLE_KEYS,
  getBlockType,
  sanitizeBlockStyles,
  type DesignPreset,
  type ThemeDesign,
} from '@openpress/shared';
import { api } from '@/lib/client-api';
import type { CanvasBlock } from './tree';

type StyleKey = (typeof BLOCK_STYLE_KEYS)[number];

const STYLE_FIELDS: { key: StyleKey; label: string; placeholder?: string; options?: string[] }[] = [
  { key: 'textColor', label: 'Text color', placeholder: '#1d2327' },
  { key: 'backgroundColor', label: 'Background color', placeholder: '#f0f0f0' },
  { key: 'fontSize', label: 'Font size', placeholder: '18px' },
  { key: 'lineHeight', label: 'Line height', placeholder: '1.5' },
  { key: 'letterSpacing', label: 'Letter spacing', placeholder: '0.02em' },
  { key: 'textTransform', label: 'Text transform', options: ['', 'none', 'uppercase', 'lowercase', 'capitalize'] },
  { key: 'fontWeight', label: 'Font weight', options: ['', '300', '400', '500', '600', '700', '800', 'normal', 'bold'] },
  { key: 'fontStyle', label: 'Font style', options: ['', 'normal', 'italic', 'oblique'] },
  { key: 'padding', label: 'Padding', placeholder: '12px' },
  { key: 'margin', label: 'Margin', placeholder: '8px 0' },
  { key: 'borderWidth', label: 'Border width', placeholder: '1px' },
  { key: 'borderStyle', label: 'Border style', options: ['', 'solid', 'dashed', 'dotted', 'double', 'none'] },
  { key: 'borderColor', label: 'Border color', placeholder: '#c3c4c7' },
  { key: 'borderTop', label: 'Border top', placeholder: '1px solid #c3c4c7' },
  { key: 'borderRight', label: 'Border right', placeholder: '1px solid #c3c4c7' },
  { key: 'borderBottom', label: 'Border bottom', placeholder: '1px solid #c3c4c7' },
  { key: 'borderLeft', label: 'Border left', placeholder: '1px solid #c3c4c7' },
  { key: 'borderRadius', label: 'Border radius', placeholder: '4px' },
  { key: 'shadow', label: 'Shadow', options: ['', 'none', 'sm', 'md', 'lg', 'xl'] },
  { key: 'minHeight', label: 'Min height', placeholder: '200px' },
  { key: 'aspectRatio', label: 'Aspect ratio', placeholder: '16/9' },
  { key: 'objectFit', label: 'Object fit', options: ['', 'cover', 'contain', 'fill', 'none', 'scale-down'] },
  { key: 'duotone', label: 'Duotone', placeholder: 'sepia or #111111,#f5f5f5' },
];

// Any style key shared adds later still gets a generic text field.
const EXTRA_STYLE_FIELDS = BLOCK_STYLE_KEYS.filter(
  (key) => !STYLE_FIELDS.some((field) => field.key === key),
).map((key) => ({ key, label: key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()), placeholder: '' }));

const ALL_STYLE_FIELDS = [...STYLE_FIELDS, ...EXTRA_STYLE_FIELDS];

const LOCK_FIELDS = [
  { key: 'lockMove', label: 'Lock moving' },
  { key: 'lockRemove', label: 'Lock removal' },
  { key: 'lockEdit', label: 'Lock editing' },
] as const;

export function BlockInspector({
  block,
  onChange,
  styles = [],
}: {
  block: CanvasBlock | null;
  styles?: { block: string; name: string; label: string }[];
  onChange: (patch: Partial<CanvasBlock>) => void;
}) {
  const [design, setDesign] = useState<ThemeDesign | null>(null);
  useEffect(() => {
    let cancelled = false;
    api<{ design: ThemeDesign }>('/design')
      .then((loaded) => {
        if (!cancelled) setDesign(loaded.design);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  if (!block) {
    return <p className="op-gb-panel" style={{ color: '#757575' }}>Select a block to see its settings.</p>;
  }
  const definition = getBlockType(block.type);
  const attributes = Object.entries(definition?.attributes ?? {});
  const showStyles = definition?.supports.styles !== false;
  return (
    <div className="op-gb-panel">
      <p className="op-gb-label">{definition?.title ?? block.type}</p>
      <p style={{ marginTop: 0, color: '#757575' }}>{definition?.description}</p>
      {attributes.map(([key, attribute]) => (
        <label key={key} className="op-gb-field">
          {key.charAt(0).toUpperCase() + key.slice(1)}
          {attribute.type === 'boolean' ? (
            <input
              type="checkbox"
              checked={Boolean(block.props[key] ?? attribute.default)}
              onChange={(event) => onChange({ props: { ...block.props, [key]: event.target.checked } })}
            />
          ) : attribute.type === 'number' ? (
            <input
              type="number"
              value={Number(block.props[key] ?? attribute.default ?? 0)}
              onChange={(event) => onChange({ props: { ...block.props, [key]: Number(event.target.value) } })}
            />
          ) : (
            <input
              type="text"
              value={String(block.props[key] ?? attribute.default ?? '')}
              onChange={(event) => onChange({ props: { ...block.props, [key]: event.target.value } })}
            />
          )}
        </label>
      ))}
      {styles.filter((style) => style.block === block.type).length ? (
        <div className="op-gb-field">
          Style
          <div className="flex flex-wrap gap-2">
            {styles
              .filter((style) => style.block === block.type)
              .map((style) => (
                <button
                  key={style.name}
                  type="button"
                  className="border border-[#c3c4c7] px-2 py-1"
                  onClick={() => onChange({ props: { ...block.props, blockStyle: style.name } })}
                >
                  {style.label}
                </button>
              ))}
          </div>
        </div>
      ) : null}
      {showStyles ? (
        <>
          <p className="op-gb-cat">Styles</p>
          {design ? (
            <>
              {(
                [
                  ['textColor', 'Palette text color', design.palette ?? []],
                  ['backgroundColor', 'Palette background', design.palette ?? []],
                  ['fontSize', 'Font size preset', design.typography?.fontSizes ?? []],
                  ['padding', 'Spacing preset (padding)', design.spacing ?? []],
                  ['margin', 'Spacing preset (margin)', design.spacing ?? []],
                ] as [StyleKey, string, DesignPreset[]][]
              )
                .filter(([, , presets]) => presets.length > 0)
                .map(([key, label, presets]) => (
                  <label key={label} className="op-gb-field">
                    {label}
                    <select
                      aria-label={label}
                      value={presets.find((preset) => preset.value === block.props[key])?.value ?? ''}
                      onChange={(event) => {
                        const next = { ...block.props };
                        if (event.target.value) next[key] = event.target.value;
                        else delete next[key];
                        onChange({ props: next });
                      }}
                    >
                      <option value="">Custom / none</option>
                      {presets.map((preset) => (
                        <option key={preset.slug} value={preset.value}>
                          {preset.name} ({preset.value})
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
            </>
          ) : null}
          {ALL_STYLE_FIELDS.map((field) => (
            <label key={field.key} className="op-gb-field">
              {field.label}
              {'options' in field && field.options ? (
                <select
                  aria-label={field.label}
                  value={String(block.props[field.key] ?? '')}
                  onChange={(event) => {
                    const next = { ...block.props };
                    if (event.target.value) next[field.key] = event.target.value;
                    else delete next[field.key];
                    onChange({ props: next });
                  }}
                >
                  {field.options.map((option) => (
                    <option key={option || 'default'} value={option}>
                      {option || 'Default'}
                    </option>
                  ))}
                  {block.props[field.key] && !field.options.includes(String(block.props[field.key])) ? (
                    <option value={String(block.props[field.key])}>{String(block.props[field.key])}</option>
                  ) : null}
                </select>
              ) : (
                <input
                  type="text"
                  aria-label={field.label}
                  placeholder={field.placeholder}
                  value={String(block.props[field.key] ?? '')}
                  onChange={(event) => {
                    const next = { ...block.props, [field.key]: event.target.value };
                    const clean = sanitizeBlockStyles(next) as Record<string, string>;
                    if (!event.target.value.trim()) delete next[field.key];
                    else if (!clean[field.key]) {
                      onChange({ props: next });
                      return;
                    }
                    onChange({ props: next });
                  }}
                />
              )}
            </label>
          ))}
          <p className="op-description">Colors accept hex, rgb, hsl, or a basic name. Spacing uses px, em, rem, or %. Invalid values are dropped when rendered.</p>
        </>
      ) : null}
      <p className="op-gb-cat">Locking</p>
      {LOCK_FIELDS.map((field) => (
        <label key={field.key} className="op-gb-field op-gb-check">
          <input
            type="checkbox"
            checked={block.props[field.key] === true}
            onChange={(event) => {
              const next = { ...block.props };
              if (event.target.checked) next[field.key] = true;
              else delete next[field.key];
              onChange({ props: next });
            }}
          />{' '}
          {field.label}
        </label>
      ))}
      {['group', 'pattern', 'reusable', 'columns', 'cover'].includes(block.type) ? (
        <label className="op-gb-field">
          Template lock
          <select
            aria-label="Template lock"
            value={String(block.props.templateLock ?? '')}
            onChange={(event) => {
              const next = { ...block.props };
              if (event.target.value) next.templateLock = event.target.value;
              else delete next.templateLock;
              onChange({ props: next });
            }}
          >
            <option value="">None</option>
            <option value="all">Lock all (no insert, move or remove)</option>
            <option value="insert">Lock insertion and removal</option>
            <option value="contentOnly">Content only</option>
          </select>
        </label>
      ) : null}
      <p className="op-gb-cat">Advanced</p>
      <label className="op-gb-field">
        HTML anchor
        <input
          type="text"
          value={String(block.props.anchor ?? '')}
          onChange={(event) => onChange({ props: { ...block.props, anchor: event.target.value } })}
        />
      </label>
      <label className="op-gb-field">
        Additional CSS class(es)
        <input
          type="text"
          value={String(block.props.className ?? '')}
          onChange={(event) => onChange({ props: { ...block.props, className: event.target.value } })}
        />
      </label>
      {definition?.supports.align ? (
        <label className="op-gb-field">
          Alignment
          <select
            value={String(block.props.align ?? 'left')}
            onChange={(event) => onChange({ props: { ...block.props, align: event.target.value } })}
          >
            <option value="left">Left</option>
            <option value="center">Center</option>
            <option value="right">Right</option>
          </select>
        </label>
      ) : null}
    </div>
  );
}
