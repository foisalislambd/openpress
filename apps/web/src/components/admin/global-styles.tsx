'use client';

import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveDesign,
  type GlobalStyles,
  type StyleVariation,
  type ThemeDesign,
} from '@openpress/shared';
import { CUSTOMIZER_PREVIEW } from '@/components/customizer-preview';
import { api, apiFetch } from '@/lib/client-api';
import { Button, Input, Label, Select } from '@/components/ui';
import { Notice, Screen } from '@/components/admin/screen';

interface FontRow {
  id: string;
  family: string;
  slug: string;
  format: string;
  weight: number;
  style: string;
  size: number;
  url: string;
}

interface DesignPayload {
  themeId: string;
  design: ThemeDesign;
  themeDesign: ThemeDesign;
  variations: StyleVariation[];
  globalStyles: GlobalStyles;
  fonts: FontRow[];
  css: string;
}

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

function fontFaceCss(fonts: FontRow[]): string {
  return fonts
    .map((font) => {
      const format = font.format === 'ttf' ? 'truetype' : font.format === 'otf' ? 'opentype' : font.format;
      return `@font-face { font-family: "${font.family.replace(/["\\]/g, '')}"; src: url("${API_URL}/api/fonts/${font.id}/file") format("${format}"); font-weight: ${font.weight}; font-style: ${font.style}; font-display: swap; }`;
    })
    .join('\n');
}

/**
 * Appearance → Global styles: pick a style variation, override palette /
 * typography / spacing / layout / element styles, and manage the font
 * library. Overrides are stored as partial design in settings
 * (globalStyles) and layered over the theme design on every page.
 */
export function GlobalStylesScreen() {
  const [payload, setPayload] = useState<DesignPayload | null>(null);
  const [global, setGlobal] = useState<GlobalStyles>({});
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [fontFamily, setFontFamily] = useState('');
  const [fontWeight, setFontWeight] = useState('400');
  const [fontStyle, setFontStyle] = useState('normal');
  const preview = useRef<HTMLIFrameElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function load() {
    const loaded = await api<DesignPayload>('/design');
    setPayload(loaded);
    setGlobal(loaded.globalStyles ?? {});
  }

  useEffect(() => {
    api<DesignPayload>('/design')
      .then((loaded) => {
        setPayload(loaded);
        setGlobal(loaded.globalStyles ?? {});
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load global styles'));
  }, []);

  const resolved = useMemo(() => {
    if (!payload) return null;
    return resolveDesign(payload.themeDesign, payload.variations, global).design;
  }, [payload, global]);

  useEffect(() => {
    if (!payload || !resolved) return;
    const message = {
      type: CUSTOMIZER_PREVIEW,
      design: resolved,
      fontFaceCss: fontFaceCss(payload.fonts),
    };
    const send = () => preview.current?.contentWindow?.postMessage(message, window.location.origin);
    send();
    function onReady(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'openpress-customizer-ready') send();
    }
    window.addEventListener('message', onReady);
    return () => window.removeEventListener('message', onReady);
  }, [payload, resolved]);

  function patchDesign(patch: ThemeDesign) {
    setSaved(false);
    setGlobal((current) => ({
      ...current,
      design: { ...(current.design ?? {}), ...patch },
    }));
  }

  function overridePreset(
    section: 'palette' | 'spacing',
    slug: string,
    name: string,
    value: string,
  ) {
    const existing = (global.design?.[section] ?? []).filter((item) => item.slug !== slug);
    patchDesign({ [section]: [...existing, { slug, name, value }] } as ThemeDesign);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      await api('/settings', { method: 'PUT', body: JSON.stringify({ globalStyles: global }) });
      setSaved(true);
      await load();
      if (preview.current) preview.current.src = '/';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save global styles');
    }
  }

  async function uploadFont() {
    const file = fileInput.current?.files?.[0];
    if (!file || !fontFamily.trim()) {
      setError('Choose a font file and enter its family name.');
      return;
    }
    const form = new FormData();
    form.set('file', file);
    form.set('family', fontFamily.trim());
    form.set('weight', fontWeight);
    form.set('style', fontStyle);
    setError('');
    try {
      const res = await apiFetch('/fonts', { method: 'POST', body: form });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || 'Font upload failed');
      }
      setFontFamily('');
      if (fileInput.current) fileInput.current.value = '';
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Font upload failed');
    }
  }

  async function deleteFont(id: string) {
    if (!confirm('Delete this font file? Pages using it fall back to the next family.')) return;
    try {
      await api(`/fonts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete font');
    }
  }

  const families = resolved?.typography?.fontFamilies ?? [];
  const bodyFont = global.design?.typography?.bodyFont ?? resolved?.typography?.bodyFont ?? '';
  const headingFont = global.design?.typography?.headingFont ?? resolved?.typography?.headingFont ?? '';

  return (
    <Screen title="Global styles">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">Global styles saved.</Notice> : null}
      <div className="grid min-h-[70vh] gap-0 border border-[#c3c4c7] lg:grid-cols-[340px_minmax(0,1fr)]">
        <form onSubmit={save} className="border-b border-[#c3c4c7] bg-[#f0f0f0] p-3 lg:border-b-0 lg:border-r">
          <h2 className="mb-3">Style variation</h2>
          <Label>Variation</Label>
          <Select
            aria-label="Style variation"
            className="mb-3"
            value={global.variation ?? ''}
            onChange={(e) => {
              setSaved(false);
              setGlobal((current) => ({ ...current, variation: e.target.value || undefined }));
            }}
          >
            <option value="">Theme default</option>
            {(payload?.variations ?? []).map((variation) => (
              <option key={variation.id} value={variation.id}>
                {variation.name}
              </option>
            ))}
          </Select>
          {(payload?.variations ?? []).length === 0 ? (
            <p className="op-description mb-3">The active theme declares no style variations.</p>
          ) : null}

          <h2 className="mb-3 mt-5">Palette</h2>
          {(resolved?.palette ?? []).map((preset) => (
            <div key={preset.slug} className="mb-2 flex items-center gap-2">
              <span
                aria-hidden
                className="inline-block h-6 w-6 border border-[#c3c4c7]"
                style={{ background: preset.value }}
              />
              <div className="flex-1">
                <Label>{preset.name}</Label>
                <Input
                  aria-label={`${preset.name} color`}
                  value={preset.value}
                  onChange={(e) => overridePreset('palette', preset.slug, preset.name, e.target.value)}
                />
              </div>
            </div>
          ))}
          {(resolved?.palette ?? []).length === 0 ? (
            <p className="op-description">No palette presets from the active theme.</p>
          ) : null}

          <h2 className="mb-3 mt-5">Typography</h2>
          <Label>Body font</Label>
          <Select
            aria-label="Body font"
            className="mb-3"
            value={bodyFont}
            onChange={(e) =>
              patchDesign({
                typography: { ...(global.design?.typography ?? {}), bodyFont: e.target.value || undefined },
              })
            }
          >
            <option value="">Theme default</option>
            {families.map((family) => (
              <option key={family.slug} value={family.slug}>
                {family.name}
              </option>
            ))}
          </Select>
          <Label>Heading font</Label>
          <Select
            aria-label="Heading font"
            className="mb-3"
            value={headingFont}
            onChange={(e) =>
              patchDesign({
                typography: { ...(global.design?.typography ?? {}), headingFont: e.target.value || undefined },
              })
            }
          >
            <option value="">Theme default</option>
            {families.map((family) => (
              <option key={family.slug} value={family.slug}>
                {family.name}
              </option>
            ))}
          </Select>
          {(resolved?.typography?.fontSizes ?? []).map((preset) => (
            <div key={preset.slug} className="mb-2">
              <Label>Font size: {preset.name}</Label>
              <Input
                aria-label={`Font size ${preset.name}`}
                value={preset.value}
                onChange={(e) => {
                  const existing = (global.design?.typography?.fontSizes ?? []).filter(
                    (item) => item.slug !== preset.slug,
                  );
                  patchDesign({
                    typography: {
                      ...(global.design?.typography ?? {}),
                      fontSizes: [...existing, { slug: preset.slug, name: preset.name, value: e.target.value }],
                    },
                  });
                }}
              />
            </div>
          ))}

          <h2 className="mb-3 mt-5">Spacing &amp; layout</h2>
          {(resolved?.spacing ?? []).map((preset) => (
            <div key={preset.slug} className="mb-2">
              <Label>Spacing: {preset.name}</Label>
              <Input
                aria-label={`Spacing ${preset.name}`}
                value={preset.value}
                onChange={(e) => overridePreset('spacing', preset.slug, preset.name, e.target.value)}
              />
            </div>
          ))}
          <Label>Content width</Label>
          <Input
            aria-label="Content width"
            className="mb-3"
            placeholder="46rem"
            value={global.design?.layout?.contentWidth ?? resolved?.layout?.contentWidth ?? ''}
            onChange={(e) =>
              patchDesign({ layout: { ...(global.design?.layout ?? {}), contentWidth: e.target.value } })
            }
          />
          <Label>Wide width</Label>
          <Input
            aria-label="Wide width"
            className="mb-3"
            placeholder="72rem"
            value={global.design?.layout?.wideWidth ?? resolved?.layout?.wideWidth ?? ''}
            onChange={(e) =>
              patchDesign({ layout: { ...(global.design?.layout ?? {}), wideWidth: e.target.value } })
            }
          />

          <h2 className="mb-3 mt-5">Elements</h2>
          {(
            [
              ['h1', 'Heading 1'],
              ['link', 'Link'],
              ['button', 'Button'],
            ] as const
          ).map(([element, label]) => (
            <div key={element} className="mb-2">
              <Label>{label} color</Label>
              <Input
                aria-label={`${label} color`}
                placeholder="#1d2327"
                value={resolved?.elements?.[element]?.textColor ?? ''}
                onChange={(e) =>
                  patchDesign({
                    elements: {
                      ...(global.design?.elements ?? {}),
                      [element]: {
                        ...(global.design?.elements?.[element] ?? {}),
                        textColor: e.target.value,
                      },
                    },
                  })
                }
              />
            </div>
          ))}

          <div className="mt-5 flex gap-2">
            <Button type="submit">Publish</Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setGlobal({});
                setSaved(false);
              }}
            >
              Reset overrides
            </Button>
          </div>
          <p className="op-description mt-2">
            Changes preview on the right. Reset clears your overrides and variation choice;
            publish to apply.
          </p>

          <h2 className="mb-3 mt-6">Font library</h2>
          {(payload?.fonts ?? []).map((font) => (
            <div key={font.id} className="mb-2 flex items-center justify-between gap-2">
              <span>
                {font.family} · {font.weight} {font.style} · {font.format}
              </span>
              <Button type="button" variant="secondary" onClick={() => void deleteFont(font.id)}>
                Delete
              </Button>
            </div>
          ))}
          {(payload?.fonts ?? []).length === 0 ? (
            <p className="op-description mb-3">No uploaded fonts yet.</p>
          ) : null}
          <Label>Family name</Label>
          <Input
            aria-label="Font family name"
            className="mb-2"
            placeholder="Inter"
            value={fontFamily}
            onChange={(e) => setFontFamily(e.target.value)}
          />
          <div className="mb-2 flex gap-2">
            <Select aria-label="Font weight" value={fontWeight} onChange={(e) => setFontWeight(e.target.value)}>
              {['100', '200', '300', '400', '500', '600', '700', '800', '900'].map((weight) => (
                <option key={weight} value={weight}>
                  {weight}
                </option>
              ))}
            </Select>
            <Select aria-label="Font style" value={fontStyle} onChange={(e) => setFontStyle(e.target.value)}>
              <option value="normal">Normal</option>
              <option value="italic">Italic</option>
              <option value="oblique">Oblique</option>
            </Select>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept=".woff2,.woff,.ttf,.otf"
            aria-label="Font file"
            className="mb-2 block"
          />
          <Button type="button" variant="secondary" onClick={() => void uploadFont()}>
            Upload font
          </Button>
          <p className="op-description mt-2">
            woff2/woff/ttf/otf up to 5 MB. Uploaded families appear in the body/heading
            font lists above.
          </p>
        </form>
        <iframe ref={preview} title="Site preview" src="/" className="h-[70vh] w-full bg-white" />
      </div>
    </Screen>
  );
}
