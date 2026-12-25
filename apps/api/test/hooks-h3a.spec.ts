import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  serializeBlocksWithHooks,
  validateBlocks,
  type BlockNode,
} from '../src/blocks/block-document';
import {
  intersectAllowedBlockTypes,
  sanitizeFilteredHtml,
  validateBlockCategories,
  validateBlockTypeArgs,
  validateClassList,
  validateLanguageAttributes,
  validatePlainLines,
} from '../src/blocks/render-hooks';
import { ExtensionRegistry } from '../src/extensions/extension-registry';
import { embedHtmlForDescriptor } from '../src/feeds/oembed';
import type { HooksService } from '../src/hooks/hooks.service';

const H3A_HOOKS = [
  'render_block',
  'render_block_data',
  'pre_render_block',
  'allowed_block_types',
  'block_type.args',
  'block_categories',
  'body_class',
  'post_class',
  'language_attributes',
  'wp_body_open',
  'assets.enqueue',
  'assets.enqueue_admin',
  'assets.enqueue_editor',
  'shortcode.render',
  'embed.html',
  'oembed.data',
  'oembed.providers',
  'block.binding_value',
];

function sourceTree(dir: string): string {
  let out = '';
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out += sourceTree(path);
    else if (entry.endsWith('.ts') && entry !== 'hook-catalog.ts') {
      out += readFileSync(path, 'utf8');
    }
  }
  return out;
}

/** Minimal HooksService stand-in: named filter handlers only. */
function fakeHooks(handlers: Record<string, (value: never, ...args: unknown[]) => unknown>) {
  return {
    async applyFilters(hook: string, value: unknown, ...args: unknown[]) {
      const handler = handlers[hook];
      return handler ? handler(value as never, ...args) : value;
    },
    async doAction() {},
  } as unknown as HooksService;
}

function blocks(input: unknown): BlockNode[] {
  const validated = validateBlocks(input);
  assert.equal(validated.ok, true);
  return validated.ok ? validated.blocks : [];
}

describe('hooks H3-A emit sites', () => {
  it('every H3-A hook has a real emit site', () => {
    const src = sourceTree(join(__dirname, '..', 'src'));
    for (const name of H3A_HOOKS) {
      assert.ok(
        src.includes(`doAction('${name}'`) || src.includes(`applyFilters('${name}'`),
        `${name} has no emit site`,
      );
    }
  });
});

describe('hooks H3-A render pipeline', () => {
  const doc = () =>
    blocks([
      { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Hi' }] },
      {
        type: 'image',
        props: { url: 'https://example.com/a.png', alt: 'A' },
        content: [],
      },
    ]);

  it('unchanged core HTML passes through verbatim (img/heading kept)', async () => {
    const html = await serializeBlocksWithHooks(doc(), fakeHooks({}));
    assert.match(html, /<h2>Hi<\/h2>/);
    assert.match(html, /<img src="https:\/\/example\.com\/a\.png"/);
  });

  it('render_block changes are sanitized after the filter', async () => {
    const html = await serializeBlocksWithHooks(
      doc(),
      fakeHooks({
        render_block: (value: string) =>
          value.includes('<h2>')
            ? '<h2 onclick="evil()">Hi</h2><script>alert(1)</script>'
            : value,
      }),
    );
    assert.doesNotMatch(html, /script|onclick/);
    assert.match(html, /<h2>Hi<\/h2>/);
  });

  it('pre_render_block short-circuits and is sanitized', async () => {
    const html = await serializeBlocksWithHooks(
      doc(),
      fakeHooks({
        pre_render_block: (_value: null, block: BlockNode) =>
          block.type === 'heading' ? '<p>custom</p><script>x</script>' : null,
      }),
    );
    assert.match(html, /<p>custom<\/p>/);
    assert.doesNotMatch(html, /<h2>|script/);
  });

  it('render_block_data must keep type and re-validate', async () => {
    const html = await serializeBlocksWithHooks(
      doc(),
      fakeHooks({
        render_block_data: (block: BlockNode) =>
          block.type === 'heading'
            ? { ...block, props: { level: 3 } }
            : { ...block, type: 'html', props: { html: '<script>x</script>' } },
      }),
    );
    assert.match(html, /<h3>Hi<\/h3>/);
    assert.match(html, /<img /);
    assert.doesNotMatch(html, /script/);
  });
});

describe('hooks H3-A validation helpers', () => {
  it('class lists keep validated tokens only', () => {
    assert.deepEqual(
      validateClassList(['ok also-ok', 'bad"token', '<script>', 42, 'ok'], ['fallback']),
      ['ok', 'also-ok'],
    );
    assert.deepEqual(validateClassList('nope', ['fallback']), ['fallback']);
  });

  it('language attributes keep only validated lang/dir', () => {
    assert.deepEqual(
      validateLanguageAttributes(
        { lang: 'bn-BD', dir: 'rtl', onclick: 'x' },
        { lang: 'en', dir: 'ltr' },
      ),
      { lang: 'bn-BD', dir: 'rtl' },
    );
    assert.deepEqual(
      validateLanguageAttributes({ lang: 'en" onclick="x', dir: 'sideways' }, {
        lang: 'en',
        dir: 'ltr',
      }),
      { lang: 'en', dir: 'ltr' },
    );
  });

  it('wp_body_open lines are plain text', () => {
    assert.deepEqual(validatePlainLines(['<b>hello</b>', '<script>x</script>']), [
      'hello',
      'x',
    ]);
  });

  it('allowed_block_types intersects, never widens', () => {
    assert.deepEqual(
      intersectAllowedBlockTypes(['paragraph', 'evil/block', 'paragraph'], [
        'paragraph',
        'heading',
      ]),
      ['paragraph'],
    );
    assert.deepEqual(intersectAllowedBlockTypes('nope', ['paragraph']), ['paragraph']);
  });

  it('block_categories validates slug/title and dedupes', () => {
    assert.deepEqual(
      validateBlockCategories([
        { name: 'text', title: 'Text' },
        { name: 'Bad Slug', title: 'Nope' },
        { name: 'text', title: 'Dupe' },
        { name: 'custom', title: '<b>Custom</b>' },
      ]),
      [
        { name: 'text', title: 'Text' },
        { name: 'custom', title: 'Custom' },
      ],
    );
  });

  it('block_type.args cannot smuggle pinned fields', () => {
    const args = validateBlockTypeArgs(
      {
        title: 'New title',
        name: 'core/paragraph',
        attributes: [
          { key: 'ok', type: 'number', label: 'OK' },
          { key: 'bad key!', type: 'string' },
        ],
      },
      { title: 'Old', attributes: [] },
    );
    assert.equal(args.title, 'New title');
    assert.deepEqual(args.attributes, [{ key: 'ok', type: 'number', label: 'OK' }]);
    assert.equal('name' in args, false);
  });

  it('sanitizeFilteredHtml keeps unchanged core, sanitizes changes', () => {
    const core = '<iframe src="https://www.youtube-nocookie.com/embed/abc123"></iframe>';
    assert.equal(sanitizeFilteredHtml(core, core), core);
    assert.doesNotMatch(sanitizeFilteredHtml(core, '<script>x</script><p>y</p>'), /script/);
    assert.equal(sanitizeFilteredHtml(core, 42), core);
  });
});

describe('hooks H3-A shortcode.render', () => {
  it('filter output is sanitized; form marker cannot be forged', async () => {
    const registry = new ExtensionRegistry(
      fakeHooks({
        'shortcode.render': () => '{{form:contact}}<script>alert(1)</script><p>hi</p>',
      }),
    );
    registry.addShortcode({
      pluginId: 'acme',
      tag: 'hello',
      render: () => 'Hello <b>world</b>',
    });
    const out = await registry.expandBlocks([
      { type: 'paragraph', content: [{ type: 'text', text: '[hello]' }], children: [] },
    ]);
    const text = (out[0] as { content: { text: string }[] }).content[0].text;
    assert.doesNotMatch(text, /script|<form/);
    assert.match(text, /<p>hi<\/p>/);
  });
});

describe('hooks H3-A embed html', () => {
  it('builds escaped iframe markup from a validated descriptor', () => {
    const html = embedHtmlForDescriptor({
      type: 'video',
      title: 'A "quoted" title',
      authorName: '',
      providerName: 'YouTube',
      sourceUrl: 'https://youtube.com/watch?v=abc123',
      iframeSrc: 'https://www.youtube-nocookie.com/embed/abc123',
      width: 560,
      height: 315,
    });
    assert.match(html, /<iframe src="https:\/\/www\.youtube-nocookie\.com\/embed\/abc123"/);
    assert.doesNotMatch(html, /title="A "quoted""/);
  });
});
