import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serializeBlocks, validateBlocks } from '../src/blocks/block-document';
import { blockStyleCss, sanitizeBlockStyles, sanitizeColor, sanitizeFontSize, sanitizeSpacing } from '../src/blocks/block-styles';
import { CORE_HOOKS } from '../src/hooks/hook-catalog';
import { serverBlockNames } from '../src/blocks/render-types';
import { getBlockTypes } from '../../../packages/shared/src/block-registry';
import { sanitizeCss } from '../src/cms/publishing';

describe('block styles', () => {
  it('keeps allowlisted colors and spacing and drops unsafe css', () => {
    assert.equal(sanitizeColor('#112233'), '#112233');
    assert.equal(sanitizeColor('rgb(1, 2, 3)'), 'rgb(1, 2, 3)');
    assert.equal(sanitizeColor('red'), 'red');
    assert.equal(sanitizeColor('url(javascript:alert(1))'), '');
    assert.equal(sanitizeColor('#fff;background:url(x)'), '');
    assert.equal(sanitizeFontSize('18px'), '18px');
    assert.equal(sanitizeFontSize('large'), 'large');
    assert.equal(sanitizeFontSize('18px;position:fixed'), '');
    assert.equal(sanitizeSpacing('8px 12px'), '8px 12px');
    assert.equal(sanitizeSpacing('8px;expression(1)'), '');
    const clean = sanitizeBlockStyles({
      textColor: '#111111',
      backgroundColor: 'expression(alert(1))',
      padding: '10px',
      onclick: 'alert(1)',
    });
    assert.deepEqual(clean, { textColor: '#111111', padding: '10px' });
    assert.equal(blockStyleCss({ textColor: '#111111', padding: '10px' }), 'color:#111111;padding:10px');
  });

  it('stores only sanitized style props and renders them on the wrapper', () => {
    const validated = validateBlocks([
      {
        type: 'paragraph',
        props: {
          textColor: '#112233',
          backgroundColor: 'javascript:alert(1)',
          fontSize: '20px',
          padding: '8px',
          margin: '4px 0',
          borderRadius: '6px',
        },
        content: [{ type: 'text', text: 'Styled' }],
      },
    ]);
    assert.equal(validated.ok, true);
    if (!validated.ok) return;
    assert.equal(validated.blocks[0].props?.textColor, '#112233');
    assert.equal(validated.blocks[0].props?.backgroundColor, undefined);
    const html = serializeBlocks(validated.blocks);
    assert.match(html, /op-block-style/);
    assert.match(html, /color:#112233/);
    assert.match(html, /font-size:20px/);
    assert.match(html, /padding:8px/);
    assert.match(html, /border-radius:6px/);
    assert.doesNotMatch(html, /javascript/);
    assert.match(html, /Styled/);
  });
});

describe('details and layout blocks', () => {
  it('registers details and serializes columns, table, cover, and details', () => {
    const names = getBlockTypes().map((block) => block.name);
    assert.equal(names.includes('details'), true);
    assert.equal(names.includes('columns'), true);
    assert.equal(names.includes('table'), true);
    assert.equal(names.includes('cover'), true);
    const allowed = serverBlockNames();
    for (const name of names) assert.equal(allowed.has(name), true, name);
    const validated = validateBlocks([
      {
        type: 'details',
        props: { summary: 'More about tides' },
        children: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hidden copy' }] }],
      },
      {
        type: 'columns',
        children: [
          { type: 'column', children: [{ type: 'paragraph', content: [{ type: 'text', text: 'Left' }] }] },
          { type: 'column', children: [{ type: 'paragraph', content: [{ type: 'text', text: 'Right' }] }] },
        ],
      },
      { type: 'table', props: { rows: '[["A","B"],["C","D"]]' } },
      { type: 'cover', props: { url: 'https://cdn.example/cover.png', dim: 30 }, content: [{ type: 'text', text: 'Banner' }] },
    ]);
    assert.equal(validated.ok, true);
    if (!validated.ok) return;
    const html = serializeBlocks(validated.blocks);
    assert.match(html, /<details class="op-details"><summary>More about tides<\/summary>/);
    assert.match(html, /Hidden copy/);
    assert.match(html, /op-columns/);
    assert.match(html, /Left/);
    assert.match(html, /<td>A<\/td>/);
    assert.match(html, /Banner/);
  });
});

describe('hook catalog', () => {
  it('lists the documented core actions and filters', () => {
    assert.equal(CORE_HOOKS.some((hook) => hook.name === 'the_content' && hook.kind === 'filter'), true);
    assert.equal(CORE_HOOKS.some((hook) => hook.name === 'save_post' && hook.kind === 'action'), true);
    assert.equal(CORE_HOOKS.some((hook) => hook.name === 'user_has_cap'), true);
  });
});

describe('additional css sanitizer', () => {
  it('strips imports and tags before customizer css is stored', () => {
    assert.equal(sanitizeCss('body{color:red}@import "x";</style><script>'), 'body{color:red}');
  });
});
