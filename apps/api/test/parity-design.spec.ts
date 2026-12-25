import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  designCss,
  designFromTokens,
  mergeThemeDesign,
  resolveDesign,
  sanitizeFontStack,
  sanitizeGlobalStyles,
  sanitizeThemeDesign,
} from '../src/themes/design';
import { detectFont, fontFaceCss, fontSlug } from '../src/themes/fonts.service';
import { mergeThemeManifest } from '../src/extensions/theme-merge';
import { validateThemeManifest } from '../src/extensions/themes.service';

const themeDesign = {
  palette: [
    { slug: 'accent', name: 'Accent', value: '#0f6e8c' },
    { slug: 'ink', name: 'Ink', value: '#102033' },
  ],
  typography: {
    fontFamilies: [{ slug: 'serif', name: 'Serif', stack: 'Georgia, serif' }],
    fontSizes: [{ slug: 'large', name: 'Large', value: '1.5rem' }],
    bodyFont: 'serif',
  },
  spacing: [{ slug: 'medium', name: 'Medium', value: '1rem' }],
  layout: { contentWidth: '46rem', wideWidth: '72rem' },
  elements: { link: { textColor: '#0f6e8c' }, h1: { fontSize: '2.25rem' } },
  blocks: { paragraph: { lineHeight: '1.7' }, 'seo/note': { padding: '1rem' } },
};

describe('design sanitize (parity P7)', () => {
  it('keeps valid presets and drops injection attempts', () => {
    const clean = sanitizeThemeDesign({
      palette: [
        { slug: 'accent', name: 'Accent', value: '#fff' },
        { slug: 'evil', name: 'Evil', value: 'red; } body { display:none' },
        { slug: 'Bad Slug', name: 'Bad', value: '#000' },
        { slug: 'accent', name: 'Dupe', value: '#000' },
      ],
      typography: {
        fontFamilies: [
          { slug: 'x', name: 'X', stack: 'url(https://evil.example/x.css)' },
          { slug: 'y', name: 'Y', stack: '"My Font", sans-serif' },
        ],
        bodyFont: 'y',
      },
      elements: {
        h1: { textColor: '#111', fontSize: '2rem', backgroundColor: 'expression(alert(1))' },
        script: { textColor: '#000' },
      },
      blocks: { '../etc': { padding: '1rem' }, paragraph: { margin: '0 0 1rem' } },
      layout: { contentWidth: '46rem; color:red', wideWidth: '72rem' },
    });
    assert.deepEqual(clean.palette, [{ slug: 'accent', name: 'Accent', value: '#fff' }]);
    assert.deepEqual(clean.typography?.fontFamilies, [
      { slug: 'y', name: 'Y', stack: '"My Font", sans-serif' },
    ]);
    assert.equal(clean.elements?.h1?.textColor, '#111');
    assert.equal(clean.elements?.h1?.backgroundColor, undefined);
    assert.equal((clean.elements as Record<string, unknown>)?.script, undefined);
    assert.deepEqual(Object.keys(clean.blocks ?? {}), ['paragraph']);
    assert.equal(clean.layout?.contentWidth, undefined);
    assert.equal(clean.layout?.wideWidth, '72rem');
  });

  it('font stacks cannot load anything', () => {
    assert.equal(sanitizeFontStack('Georgia, serif'), '"Georgia", serif');
    assert.equal(sanitizeFontStack('@import "x"'), '');
    assert.equal(sanitizeFontStack('a\\62 c'), '');
    assert.equal(sanitizeFontStack('Inter'), '"Inter"');
  });

  it('global styles sanitize variation + overrides', () => {
    assert.deepEqual(sanitizeGlobalStyles({ variation: 'Midnight', design: themeDesign }).variation, 'midnight');
    assert.deepEqual(sanitizeGlobalStyles('nope'), {});
    assert.deepEqual(sanitizeGlobalStyles({ variation: '../x' }), {});
  });
});

describe('design resolution + CSS (parity P7)', () => {
  it('layers theme -> variation -> owner overrides', () => {
    const { design, variation } = resolveDesign(
      themeDesign,
      [
        {
          id: 'midnight',
          name: 'Midnight',
          design: { palette: [{ slug: 'accent', name: 'Accent', value: '#7dd3fc' }] },
        },
      ],
      {
        variation: 'midnight',
        design: { palette: [{ slug: 'ink', name: 'Ink', value: '#eeeeee' }] },
      },
    );
    assert.equal(variation?.id, 'midnight');
    assert.equal(design.palette?.find((p) => p.slug === 'accent')?.value, '#7dd3fc');
    assert.equal(design.palette?.find((p) => p.slug === 'ink')?.value, '#eeeeee');
    assert.equal(design.typography?.bodyFont, 'serif');
  });

  it('unknown variation is ignored', () => {
    const { variation, design } = resolveDesign(themeDesign, [], { variation: 'nope' });
    assert.equal(variation, null);
    assert.equal(design.palette?.[0].value, '#0f6e8c');
  });

  it('generates variables, element and block rules', () => {
    const css = designCss(themeDesign);
    assert.match(css, /--op-color-accent: #0f6e8c/);
    assert.match(css, /--op-font-family-serif: "Georgia", serif/);
    assert.match(css, /--op-font-size-large: 1\.5rem/);
    assert.match(css, /--op-spacing-medium: 1rem/);
    assert.match(css, /--op-layout-content: 46rem/);
    assert.match(css, /--op-font: "Georgia", serif/);
    assert.match(css, /\.op-site a \{ color: #0f6e8c; \}/);
    assert.match(css, /\.op-site h1 \{ font-size: 2\.25rem; \}/);
    assert.match(css, /\.op-site \.op-block-paragraph \{ line-height: 1\.7; \}/);
    assert.match(css, /\.op-site \.op-block-seo-note \{ padding: 1rem; \}/);
    assert.doesNotMatch(css, /<|javascript:|url\(/);
  });

  it('legacy tokens derive palette/font/layout presets', () => {
    const design = designFromTokens({
      accent: '#ea580c',
      background: '#fff7ed',
      font: 'sans',
      maxWidth: '60rem',
    });
    assert.equal(design.palette?.find((p) => p.slug === 'accent')?.value, '#ea580c');
    assert.equal(design.typography?.bodyFont, 'sans');
    assert.equal(design.layout?.contentWidth, '60rem');
    const merged = mergeThemeDesign(design, sanitizeThemeDesign(themeDesign));
    assert.equal(merged.palette?.find((p) => p.slug === 'accent')?.value, '#0f6e8c');
  });
});

describe('theme manifest design (parity P7)', () => {
  it('manifest validation accepts design/variations, rejects bad shapes', () => {
    const base = { id: 'harbor', name: 'Harbor', version: '1.0.0', engine: 'template-v1' };
    assert.equal(validateThemeManifest({ ...base, design: themeDesign, variations: [] }), null);
    assert.match(validateThemeManifest({ ...base, design: 'x' }) ?? '', /design/);
    assert.match(
      validateThemeManifest({ ...base, variations: Array.from({ length: 13 }, () => ({})) }) ?? '',
      /variations/,
    );
  });

  it('child theme design layers over parent, variations merge by id', () => {
    const merged = mergeThemeManifest(
      {
        id: 'child',
        parent: 'harbor',
        design: { palette: [{ slug: 'accent', name: 'Accent', value: '#ff0000' }] },
        variations: [{ id: 'midnight', name: 'Child midnight' }],
      },
      {
        id: 'harbor',
        design: themeDesign,
        variations: [
          { id: 'midnight', name: 'Midnight' },
          { id: 'sand', name: 'Sand' },
        ],
      },
    );
    assert.equal(merged.design?.palette?.find((p) => p.slug === 'accent')?.value, '#ff0000');
    assert.equal(merged.design?.palette?.find((p) => p.slug === 'ink')?.value, '#102033');
    assert.deepEqual(
      merged.variations?.map((v) => `${v.id}:${v.name}`),
      ['midnight:Child midnight', 'sand:Sand'],
    );
  });
});

describe('font library (parity P7)', () => {
  it('detects font formats by magic bytes only', () => {
    assert.equal(detectFont(Buffer.from('wOF2xxxx')), 'woff2');
    assert.equal(detectFont(Buffer.from('wOFFxxxx')), 'woff');
    assert.equal(detectFont(Buffer.from('OTTOxxxx')), 'otf');
    assert.equal(detectFont(Buffer.from([0x00, 0x01, 0x00, 0x00, 1, 2])), 'ttf');
    assert.equal(detectFont(Buffer.from('truexxxx')), 'ttf');
    assert.equal(detectFont(Buffer.from('<html>xx')), null);
    assert.equal(detectFont(Buffer.from('wOF')), null);
  });

  it('slug + @font-face generation', () => {
    assert.equal(fontSlug('My Font Pro'), 'my-font-pro');
    const css = fontFaceCss(
      [{ id: 'f1', family: 'My "Font', format: 'woff2', weight: 700, style: 'italic' }],
      (font) => `/api/fonts/${font.id}/file`,
    );
    assert.match(css, /@font-face \{ font-family: "My Font"; src: url\("\/api\/fonts\/f1\/file"\) format\("woff2"\); font-weight: 700; font-style: italic; font-display: swap; \}/);
  });
});
