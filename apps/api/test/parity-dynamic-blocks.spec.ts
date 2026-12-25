import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateBlocks } from '../src/blocks/block-document';
import { DYNAMIC_BLOCK_NAMES } from '../src/dynamic-blocks/dynamic-names';
import { calendarHtml, parseSocialLinks } from '../src/dynamic-blocks/dynamic-render';
import { DynamicBlocksService } from '../src/dynamic-blocks/dynamic-blocks.service';
import { ModelingService } from '../src/modeling/modeling.service';
import { runWithSite } from '../src/sites/site-context';

/** Scripted fake Db: handlers matched by SQL substring, in order. */
function fakeDb(handlers: [string, (sql: string, params: unknown[]) => unknown][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const run = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    for (const [needle, handler] of handlers) {
      if (sql.includes(needle)) return handler(sql, params);
    }
    return null;
  };
  return {
    calls,
    db: {
      query: async (sql: string, params?: unknown[]) => (await run(sql, params)) ?? [],
      one: async (sql: string, params?: unknown[]) => (await run(sql, params)) ?? null,
      tx: async (fn: (sql: unknown) => Promise<unknown>) => fn({ query: run, one: run }),
    },
  };
}

type Expanded = { type: string; props?: Record<string, unknown>; children?: Expanded[] }[];

const htmlOf = (blocks: unknown[], index = 0) =>
  String((blocks as Expanded)[index]?.props?.html ?? '');

describe('dynamic block registration', () => {
  it('validateBlocks accepts every dynamic name on save', () => {
    const validated = validateBlocks(
      DYNAMIC_BLOCK_NAMES.map((type) => ({ type, props: {}, content: [], children: [] })),
    );
    assert.equal(validated.ok, true);
    assert.equal(DYNAMIC_BLOCK_NAMES.length, 21);
  });
});

describe('DynamicBlocksService queryLoop', () => {
  it('escapes titles/excerpts, caps count at 50, scopes to site + published/public', async () => {
    const { db, calls } = fakeDb([
      ['FROM contents c', () => [
        {
          id: 'p1',
          title: '<script>alert(1)</script>',
          slug: 'hello',
          excerpt: 'A & B <b>bold</b>',
          coverImage: null,
          publishedAt: new Date('2026-01-02T00:00:00Z'),
          authorName: 'Ada',
        },
      ]],
    ]);
    const service = new DynamicBlocksService(db as never);
    const blocks = await runWithSite('site_two', () =>
      service.expand([
        { type: 'queryLoop', props: { count: 999, postType: 'post', category: 'news', showDate: true }, content: [], children: [] },
      ]),
    );
    const html = htmlOf(blocks);
    assert.equal((blocks as Expanded)[0].type, 'html');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('A &amp; B &lt;b&gt;bold&lt;/b&gt;'));
    assert.ok(html.includes('href="/hello"'));
    const call = calls.find((entry) => entry.sql.includes('FROM contents c'));
    assert.ok(call);
    assert.ok(call.sql.includes(`c."siteId" = $1`));
    assert.ok(call.sql.includes(`c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'`));
    assert.ok(call.sql.includes('pt.public = true'));
    assert.ok(call.sql.includes('"_ContentCategories"'));
    assert.deepEqual(call.params, ['site_two', 'post', 'news', 50]);
  });

  it('rejects a bogus postType and order, falling back to post/date desc', async () => {
    const { db, calls } = fakeDb([['FROM contents c', () => []]]);
    const service = new DynamicBlocksService(db as never);
    await service.expand([
      { type: 'latestPosts', props: { postType: 'post; DROP TABLE contents', order: 'desc; --' }, content: [], children: [] },
    ]);
    const call = calls[0];
    assert.equal(call.params[1], 'post');
    assert.ok(call.sql.includes('ORDER BY c."publishedAt" DESC'));
    assert.ok(!call.sql.includes('DROP'));
  });

  it('expands dynamic blocks nested in groups and caps the total at 100', async () => {
    const { db } = fakeDb([]);
    const service = new DynamicBlocksService(db as never);
    const many = Array.from({ length: 105 }, () => ({
      type: 'search', props: {}, content: [], children: [],
    }));
    const blocks = await service.expand([
      { type: 'group', props: {}, content: [], children: [many[0]] },
      ...many.slice(1),
    ]);
    const group = (blocks as Expanded)[0];
    assert.ok(String(group.children?.[0]?.props?.html).includes('action="/search"'));
    const rendered = (blocks as Expanded).slice(1).filter((block) => block.props?.html);
    assert.equal(rendered.length, 99);
    assert.equal(htmlOf(blocks, 104), '');
  });
});

describe('DynamicBlocksService navigation', () => {
  it('renders the location menu nested, dropping unsafe URLs', async () => {
    const { db, calls } = fakeDb([
      ['menu_locations', () => ({ id: 'm1' })],
      ['nav_menu_items', () => [
        { id: 'i1', parentId: null, position: 0, title: 'Home', url: '/', type: 'custom', objectId: null, target: '' },
        { id: 'i2', parentId: 'i1', position: 0, title: '<b>Kid</b>', url: 'javascript:alert(1)', type: 'custom', objectId: null, target: '' },
        { id: 'i3', parentId: null, position: 1, title: 'Ext', url: 'https://example.com', type: 'custom', objectId: null, target: '_blank' },
      ]],
    ]);
    const service = new DynamicBlocksService(db as never);
    const blocks = await service.expand([
      { type: 'navigation', props: { location: 'primary' }, content: [], children: [] },
    ]);
    const html = htmlOf(blocks);
    assert.ok(html.includes('<nav'));
    assert.ok(html.includes('href="/"'));
    assert.ok(html.includes('&lt;b&gt;Kid&lt;/b&gt;'));
    assert.ok(!html.includes('javascript:'));
    assert.ok(html.includes('href="https://example.com/" target="_blank" rel="noopener noreferrer"'));
    assert.ok(calls[0].sql.includes('ml."siteId" = $1'));
    assert.deepEqual(calls[0].params, ['site_main', 'primary']);
    assert.ok(calls[1].sql.includes('m."siteId" = $2'));
  });
});

describe('DynamicBlocksService latestComments + calendar', () => {
  it('only approved comments on published/public contents of the site', async () => {
    const { db, calls } = fakeDb([
      ['FROM comments cm', () => [
        {
          id: 'c1', body: 'Nice <i>post</i>', guestName: 'Guest', authorName: null,
          createdAt: new Date(), contentTitle: 'Hello', contentSlug: 'hello',
        },
      ]],
    ]);
    const service = new DynamicBlocksService(db as never);
    const blocks = await service.expand([
      { type: 'latestComments', props: { count: 3 }, content: [], children: [] },
    ]);
    const html = htmlOf(blocks);
    assert.ok(html.includes('Guest'));
    assert.ok(html.includes('Nice &lt;i&gt;post&lt;/i&gt;'));
    assert.ok(calls[0].sql.includes(`cm.status = 'APPROVED'`));
    assert.ok(calls[0].sql.includes(`c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'`));
    assert.ok(calls[0].sql.includes('c."siteId" = $1'));
    assert.deepEqual(calls[0].params, ['site_main', 3]);
  });

  it('calendar grid emphasises post days and links the month archive', async () => {
    const html = calendarHtml(2026, 2, new Set([3, 14]), undefined, new Date('2026-02-14T00:00:00Z'));
    assert.ok(html.includes('<caption><a href="/date/2026/02">February 2026</a></caption>'));
    assert.ok(html.includes('<strong>3</strong>'));
    assert.ok(html.includes('aria-current="date"'));
    assert.ok(!html.includes('href="/2026/02"')); // archive lives under /date/
    assert.ok(!html.includes('>29<'));

    const { db, calls } = fakeDb([['extract(day', () => [{ day: 5 }]]]);
    const service = new DynamicBlocksService(db as never);
    const blocks = await service.expand([
      { type: 'calendar', props: { year: 2026, month: 2 }, content: [], children: [] },
    ]);
    assert.ok(htmlOf(blocks).includes('<strong>5</strong>'));
    assert.deepEqual(calls[0].params, ['site_main', 2026, 2]);
    assert.ok(calls[0].sql.includes(`c.visibility = 'PUBLIC'`));
  });
});

describe('DynamicBlocksService context + settings blocks', () => {
  it('post* blocks read the context, escaped', async () => {
    const { db } = fakeDb([
      ['site_options', () => [
        { key: 'siteTitle', value: 'My <Site>' },
        { key: 'siteDescription', value: 'Tag & line' },
        { key: 'siteLogo', value: 'https://example.com/logo.png' },
      ]],
    ]);
    const service = new DynamicBlocksService(db as never);
    const context = {
      id: 'p1', title: 'Hello <World>', slug: 'hello', excerpt: 'Ex & cerpt',
      coverImage: 'javascript:alert(1)', publishedAt: '2026-03-04T00:00:00Z',
      author: { name: 'Ada <L>' },
    };
    const blocks = await service.expand(
      ['siteTitle', 'siteTagline', 'siteLogo', 'postTitle', 'postDate', 'postAuthor', 'postFeaturedImage', 'postExcerpt', 'loginOut']
        .map((type) => ({ type, props: {}, content: [], children: [] })),
      context,
    );
    const html = (blocks as Expanded).map((block) => String(block.props?.html ?? '')).join('\n');
    assert.ok(html.includes('My &lt;Site&gt;'));
    assert.ok(html.includes('Tag &amp; line'));
    assert.ok(html.includes('src="https://example.com/logo.png"'));
    assert.ok(html.includes('Hello &lt;World&gt;'));
    assert.ok(html.includes('March 4, 2026'));
    assert.ok(html.includes('Ada &lt;L&gt;'));
    assert.ok(!html.includes('javascript:'));
    assert.ok(html.includes('Ex &amp; cerpt'));
    assert.ok(html.includes('href="/admin/login"'));
    assert.ok(html.includes('href="/admin"'));
  });

  it('socialLinks keeps allowlisted services over https only', () => {
    const links = parseSocialLinks({
      links: 'github=https://github.com/x\ntwitter=http://twitter.com/x\nevil=https://example.com\nfacebook=javascript:alert(1)',
    });
    assert.deepEqual(links, [{ service: 'github', url: 'https://github.com/x' }]);
  });

  it('search form posts q to /search', async () => {
    const { db } = fakeDb([]);
    const service = new DynamicBlocksService(db as never);
    const blocks = await service.expand([
      { type: 'search', props: { label: 'Find' }, content: [], children: [] },
    ]);
    assert.ok(htmlOf(blocks).includes('method="get" action="/search"'));
    assert.ok(htmlOf(blocks).includes('name="q"'));
  });
});

describe('pattern overrides + categories', () => {
  const patternContent = [
    { id: 'h1', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Old title', styles: {} }], children: [] },
    { id: 'p1', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Body', styles: {} }], children: [] },
  ];

  it('applies text/allowlisted-prop overrides to the clone only', async () => {
    const { db } = fakeDb([
      ['FROM patterns WHERE id = ANY', () => [{ id: 'pat1', content: patternContent, synced: true }]],
    ]);
    const modeling = new ModelingService(db as never);
    const overrides = JSON.stringify({
      h1: { text: 'New <title>' },
      p1: { props: { align: 'center', html: '<script>x</script>', patternId: 'other' } },
    });
    const expanded = (await modeling.expandSyncedPatterns([
      { type: 'pattern', props: { patternId: 'pat1', overrides }, content: [], children: [] },
    ])) as Expanded & { content?: { text?: string }[] }[];
    assert.equal(expanded[0].content?.[0]?.text, 'New <title>');
    assert.equal(expanded[1].props?.align, 'center');
    assert.equal(expanded[1].props?.html, undefined);
    assert.equal(expanded[1].props?.patternId, undefined);

    // The stored pattern is untouched: a plain reference still shows the original.
    const plain = (await modeling.expandSyncedPatterns([
      { type: 'pattern', props: { patternId: 'pat1' }, content: [], children: [] },
    ])) as { content?: { text?: string }[] }[];
    assert.equal(plain[0].content?.[0]?.text, 'Old title');
  });

  it('createPattern stores normalized category/keywords; list returns them', async () => {
    const { db, calls } = fakeDb([
      ['INSERT INTO patterns', (_sql, params) => ({ id: params[0], category: params[4], keywords: params[5] })],
      ['FROM patterns WHERE "siteId"', () => [{ id: 'pat1', category: 'Hero', keywords: ['cta'] }]],
    ]);
    const modeling = new ModelingService(db as never);
    const created = (await modeling.createPattern({
      title: 'Hero',
      content: [],
      category: '  Hero  ',
      keywords: 'cta, banner, CTA, ',
    })) as { category: string; keywords: string };
    assert.equal(created.category, 'Hero');
    assert.deepEqual(JSON.parse(created.keywords), ['cta', 'banner']);
    assert.ok(calls[0].sql.includes('category, keywords'));
    const listed = (await modeling.listPatterns()) as { category: string }[];
    assert.equal(listed[0].category, 'Hero');
    assert.ok(calls[1].sql.includes('category, keywords'));
  });
});
