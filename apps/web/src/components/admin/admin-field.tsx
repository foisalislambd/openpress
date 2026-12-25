'use client';

import { useState } from 'react';
import { Input, Select, Textarea } from '@/components/ui';
import { MediaModal } from '@/components/editor-tools';
import {
  coerceFieldValue,
  fieldOptions,
  type AdminField,
} from './admin-field-value';

export type { AdminField, AdminFieldOption, AdminFieldType } from './admin-field-value';
export { coerceFieldValue, initialFieldValue } from './admin-field-value';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/**
 * Shared renderer for AdminField definitions (plugin settings forms, meta
 * boxes, theme customizer settings). Emits coerced values: checkbox ->
 * boolean, number -> number|null, everything else -> string.
 */
export function AdminFieldControl({
  field,
  value,
  onChange,
}: {
  field: AdminField;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const [mediaOpen, setMediaOpen] = useState(false);
  const emit = (raw: unknown) => onChange(coerceFieldValue(field, raw));
  const text = value === null || value === undefined ? '' : String(value);
  const describedBy = field.help ? `${field.key}-help` : undefined;

  let control: React.ReactNode;
  switch (field.type) {
    case 'textarea':
      control = (
        <Textarea
          aria-label={field.label}
          aria-describedby={describedBy}
          rows={4}
          placeholder={field.placeholder}
          value={text}
          onChange={(e) => emit(e.target.value)}
        />
      );
      break;
    case 'code':
      control = (
        <Textarea
          aria-label={field.label}
          aria-describedby={describedBy}
          className="font-mono text-[13px]"
          rows={8}
          spellCheck={false}
          placeholder={field.placeholder}
          value={text}
          onChange={(e) => emit(e.target.value)}
        />
      );
      break;
    case 'select': {
      const options = fieldOptions(field);
      const known = options.some((option) => option.value === text);
      control = (
        <Select
          aria-label={field.label}
          aria-describedby={describedBy}
          value={text}
          onChange={(e) => emit(e.target.value)}
        >
          {!known ? <option value={text}>{text || '— Select —'}</option> : null}
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      );
      break;
    }
    case 'checkbox':
    case 'boolean':
      control = (
        <label className="flex items-center gap-2 text-[13px]">
          <input
            type="checkbox"
            aria-label={field.label}
            aria-describedby={describedBy}
            checked={coerceFieldValue(field, value) === true}
            onChange={(e) => emit(e.target.checked)}
          />
          {field.label}
        </label>
      );
      break;
    case 'number':
      control = (
        <Input
          aria-label={field.label}
          aria-describedby={describedBy}
          type="number"
          min={field.min}
          max={field.max}
          step={field.step}
          placeholder={field.placeholder}
          value={text}
          onChange={(e) => emit(e.target.value)}
        />
      );
      break;
    case 'color':
      control = (
        <span className="flex items-center gap-2">
          <input
            type="color"
            aria-label={`${field.label} picker`}
            className="h-8 w-10 shrink-0 cursor-pointer border border-[#8c8f94] bg-white p-0.5"
            value={HEX_COLOR.test(text) ? text : '#000000'}
            onChange={(e) => emit(e.target.value)}
          />
          <Input
            aria-label={field.label}
            aria-describedby={describedBy}
            placeholder={field.placeholder ?? '#000000'}
            value={text}
            onChange={(e) => emit(e.target.value)}
          />
        </span>
      );
      break;
    case 'media':
      control = (
        <span className="block">
          <span className="flex items-center gap-2">
            <Input
              aria-label={field.label}
              aria-describedby={describedBy}
              type="url"
              placeholder={field.placeholder ?? '/uploads/… or https://…'}
              value={text}
              onChange={(e) => emit(e.target.value)}
            />
            <button
              type="button"
              className="shrink-0 border border-[#3858e9] bg-[#f6f7f7] px-3 py-1 text-[13px] text-[#3858e9]"
              onClick={() => setMediaOpen(true)}
            >
              Choose from library
            </button>
            {text ? (
              <button type="button" className="shrink-0 text-[13px]" onClick={() => emit('')}>
                Clear
              </button>
            ) : null}
          </span>
          {text ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={text} alt="" className="mt-2 max-h-24 max-w-full object-contain" />
          ) : null}
          <MediaModal
            open={mediaOpen}
            onClose={() => setMediaOpen(false)}
            onPick={(media) => {
              emit(media.url);
              setMediaOpen(false);
            }}
          />
        </span>
      );
      break;
    case 'url':
    case 'email':
      control = (
        <Input
          aria-label={field.label}
          aria-describedby={describedBy}
          type={field.type}
          placeholder={field.placeholder}
          value={text}
          onChange={(e) => emit(e.target.value)}
        />
      );
      break;
    default:
      control = (
        <Input
          aria-label={field.label}
          aria-describedby={describedBy}
          placeholder={field.placeholder}
          value={text}
          onChange={(e) => emit(e.target.value)}
        />
      );
  }

  return (
    <>
      {control}
      {field.help ? (
        <p id={describedBy} className="op-description mt-1">
          {field.help}
        </p>
      ) : null}
    </>
  );
}
