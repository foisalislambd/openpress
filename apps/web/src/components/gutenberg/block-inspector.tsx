'use client';

import { BLOCK_STYLE_KEYS, getBlockType, sanitizeBlockStyles } from '@openpress/shared';
import type { CanvasBlock } from './tree';

const STYLE_FIELDS: { key: (typeof BLOCK_STYLE_KEYS)[number]; label: string; placeholder: string }[] = [
  { key: 'textColor', label: 'Text color', placeholder: '#1d2327' },
  { key: 'backgroundColor', label: 'Background color', placeholder: '#f0f0f0' },
  { key: 'fontSize', label: 'Font size', placeholder: '18px' },
  { key: 'padding', label: 'Padding', placeholder: '12px' },
  { key: 'margin', label: 'Margin', placeholder: '8px 0' },
  { key: 'borderRadius', label: 'Border radius', placeholder: '4px' },
];

export function BlockInspector({
  block,
  onChange,
  styles = [],
}: {
  block: CanvasBlock | null;
  styles?: { block: string; name: string; label: string }[];
  onChange: (patch: Partial<CanvasBlock>) => void;
}) {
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
          {STYLE_FIELDS.map((field) => (
            <label key={field.key} className="op-gb-field">
              {field.label}
              <input
                type="text"
                aria-label={field.label}
                placeholder={field.placeholder}
                value={String(block.props[field.key] ?? '')}
                onChange={(event) => {
                  const next = { ...block.props, [field.key]: event.target.value };
                  const clean = sanitizeBlockStyles(next);
                  if (!event.target.value.trim()) delete next[field.key];
                  else if (!clean[field.key]) {
                    onChange({ props: next });
                    return;
                  }
                  onChange({ props: next });
                }}
              />
            </label>
          ))}
          <p className="op-description">Colors accept hex, rgb, hsl, or a basic name. Spacing uses px, em, rem, or %.</p>
        </>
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
