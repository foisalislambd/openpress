import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAtomFeed,
  buildRssFeed,
  buildSitemap,
  buildSitemapIndex,
  feedItemLimit,
  resolveSiteOrigin,
} from '../src/feeds/feed-xml';
import {
  buildOwnOembed,
  discoverOembedEndpoint,
  knownEmbedIframeSrc,
  ownPostSlug,
  providerEndpoint,
  validateOembedResponse,
} from '../src/feeds/oembed';
import { buildContentQuery } from '../src/content/content-query';
import { validateOptionValue } from '../src/settings/option-defs';

const channel = {
  title: 'My <Site>',
  siteUrl: 'https://example.com',
  description: 'Notes & more',
  selfUrl: 'https://example.com/feed',
  language: 'en',
  fullText: false,
};
const items = [
  {
    title: 'Hello <world>',
    link: 'https://example.com/hello/',
    publishedAt: new Date('2026-12-01T10:00:00Z'),
    updatedAt: new Date('2026-12-02T10:00:00Z'),
    excerpt: 'Short & sweet',
    html: '<p>Full body ]]></p>',
    authorName: 'Ada',
    categories: ['News'],
  },
];

describe('RSS feed builder', () => {
  it('escapes values and omits full text in excerpt mode', () => {
    const xml = buildRssFeed(channel, items);
    assert.match(xml, /<title>My &lt;Site&gt;<\/title>/);
    assert.match(xml, /<dc:creator>Ada<\/dc:creator>/);
    assert.match(xml, /<category>News<\/category>/);
    assert.match(xml, /rel="self"/);
    assert.doesNotMatch(xml, /content:encoded/);
  });

  it('includes CDATA full text safely in full-text mode', () => {
    const xml = buildRssFeed({ ...channel, fullText: true }, items);
    assert.match(xml, /<content:encoded><!\[CDATA\[<p>Full body \]\]\]\]><!\[CDATA\[><\/p>\]\]><\/content:encoded>/);
  });
});

describe('Atom feed builder', () => {
  it('emits entries with author, category, summary; content only full-text', () => {
    const xml = buildAtomFeed(channel, items);
    assert.match(xml, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom" xml:lang="en">/);
    assert.match(xml, /<author><name>Ada<\/name><\/author>/);
    assert.match(xml, /<category term="News" \/>/);
    assert.match(xml, /<summary>Short &amp; sweet<\/summary>/);
    assert.doesNotMatch(xml, /<content type="html">/);
    const full = buildAtomFeed({ ...channel, fullText: true }, items);
    assert.match(full, /<content type="html">&lt;p&gt;Full body/);
  });
});

describe('sitemap builders', () => {
  it('builds urlset and index with lastmod', () => {
    const urls = buildSitemap([{ loc: 'https://example.com/a?x=1&y=2', lastmod: '2026-12-01T00:00:00Z' }]);
    assert.match(urls, /<loc>https:\/\/example\.com\/a\?x=1&amp;y=2<\/loc>/);
    assert.match(urls, /<lastmod>2026-12-01T00:00:00\.000Z<\/lastmod>/);
    const index = buildSitemapIndex([{ loc: 'https://example.com/sitemaps/posts.xml' }]);
    assert.match(index, /<sitemapindex/);
    assert.match(index, /sitemaps\/posts\.xml/);
  });
});

describe('feed settings helpers', () => {
  it('clamps feed item limit and validates the setting', () => {
    assert.equal(feedItemLimit(undefined), 20);
    assert.equal(feedItemLimit(5), 5);
    assert.equal(feedItemLimit(500), 100);
    assert.equal(feedItemLimit(0), 1);
    const def = {
      key: 'feedItems', group: 'reading', type: 'number' as const,
      autoload: true, label: 'feedItems', public: true, defaultValue: 20, source: 'core',
    };
    assert.equal(validateOptionValue(def, 20), null);
    assert.match(validateOptionValue(def, 0) ?? '', /feedItems/);
    assert.match(validateOptionValue(def, 101) ?? '', /feedItems/);
  });

  it('resolves site origin from settings before env', () => {
    assert.equal(
      resolveSiteOrigin({ siteUrl: 'https://blog.example.com/path' }, 'https://env.example.com'),
      'https://blog.example.com',
    );
    assert.equal(
      resolveSiteOrigin({ siteUrl: 'not a url', homeUrl: '' }, 'https://env.example.com,https://x.example.com'),
      'https://env.example.com',
    );
    assert.equal(resolveSiteOrigin({}, undefined), 'http://localhost:3000');
    assert.equal(
      resolveSiteOrigin({ siteUrl: 'javascript:alert(1)' }, undefined),
      'http://localhost:3000',
    );
  });
});

describe('oEmbed consumer', () => {
  it('maps known providers to privacy-enhanced iframes', () => {
    assert.equal(
      knownEmbedIframeSrc('https://www.youtube.com/watch?v=abcDEF123_-'),
      'https://www.youtube-nocookie.com/embed/abcDEF123_-',
    );
    assert.equal(
      knownEmbedIframeSrc('https://youtu.be/abcDEF123_-'),
      'https://www.youtube-nocookie.com/embed/abcDEF123_-',
    );
    assert.equal(
      knownEmbedIframeSrc('https://vimeo.com/123456789'),
      'https://player.vimeo.com/video/123456789',
    );
    assert.equal(knownEmbedIframeSrc('https://evil.example.com/watch?v=abcDEF123_-'), undefined);
  });

  it('builds allowlisted provider endpoints only', () => {
    const endpoint = providerEndpoint('https://vimeo.com/123456789', 640);
    assert.match(endpoint ?? '', /^https:\/\/vimeo\.com\/api\/oembed\.json\?/);
    assert.match(endpoint ?? '', /maxwidth=640/);
    assert.equal(providerEndpoint('https://127.0.0.1/admin'), null);
    assert.equal(providerEndpoint('https://unknown.example.com/post'), null);
  });

  it('discovers only https public oembed links', () => {
    const html = `<link rel="alternate" type="application/json+oembed" href="https://example.com/oembed?url=x&amp;format=json">`;
    assert.equal(
      discoverOembedEndpoint(html, 'https://example.com/post'),
      'https://example.com/oembed?url=x&format=json',
    );
    const internal = `<link rel="alternate" type="application/json+oembed" href="https://127.0.0.1/oembed">`;
    assert.equal(discoverOembedEndpoint(internal, 'https://example.com/post'), null);
    const plainHttp = `<link rel="alternate" type="application/json+oembed" href="http://example.com/oembed">`;
    assert.equal(discoverOembedEndpoint(plainHttp, 'https://example.com/post'), null);
  });

  it('validates provider responses and discards raw html', () => {
    const ok = validateOembedResponse(
      {
        type: 'video',
        title: 'Clip',
        author_name: 'Ada',
        provider_name: 'Vimeo',
        html: '<iframe src="https://player.vimeo.com/video/123" width="640"></iframe><script>alert(1)</script>',
        width: 640,
        height: 360,
      },
      'https://vimeo.com/123',
    );
    assert.equal(ok?.iframeSrc, 'https://player.vimeo.com/video/123');
    assert.equal(JSON.stringify(ok).includes('script'), false);
    assert.equal(
      validateOembedResponse(
        { type: 'rich', html: '<iframe src="http://169.254.169.254/latest"></iframe>' },
        'https://example.com/x',
      ),
      null,
    );
    assert.equal(validateOembedResponse({ type: 'rich', html: '<p>no iframe</p>' }, 'https://e.com'), null);
    assert.equal(validateOembedResponse({ type: 'photo', url: 'javascript:alert(1)' }, 'https://e.com'), null);
  });
});

describe('oEmbed provider', () => {
  it('only accepts own-origin post URLs', () => {
    assert.equal(ownPostSlug('https://example.com/hello-world/', 'https://example.com'), 'hello-world');
    assert.equal(ownPostSlug('https://other.example.com/hello/', 'https://example.com'), null);
    assert.equal(ownPostSlug('https://example.com/%2e%2e/', 'https://example.com'), null);
    assert.equal(ownPostSlug('https://example.com/', 'https://example.com'), null);
  });

  it('builds an escaped rich card with clamped dimensions', () => {
    const res = buildOwnOembed({
      title: 'A <b>title</b>',
      excerpt: 'Excerpt & more',
      link: 'https://example.com/a/',
      authorName: 'Ada',
      siteTitle: 'Site',
      maxWidth: 99999,
    });
    assert.equal(res.type, 'rich');
    assert.equal(res.width, 1200);
    assert.match(res.html, /A &lt;b&gt;title&lt;\/b&gt;/);
    assert.doesNotMatch(res.html, /<b>title/);
  });
});

describe('body-text search query', () => {
  it('public search matches body only on public rows (no password oracle)', () => {
    const built = buildContentQuery({ publicOnly: true, search: 'harbor lights', siteId: 'site_main' });
    assert.match(built.where, /c\.status = 'PUBLISHED'/);
    assert.match(built.where, /"searchVector"/);
    assert.match(built.where, /"searchText" ILIKE/);
    // Body match is guarded to PUBLIC visibility even though password
    // posts are listable publicly by title/excerpt.
    assert.match(built.where, /c\.visibility = 'PUBLIC' AND \(coalesce\(c\."searchVector"/);
    assert.match(built.order, /ts_rank/);
    assert.match(built.order, /CASE WHEN c\.visibility = 'PUBLIC'/);
  });

  it('library search scopes body matches to own/editable rows', () => {
    const contributor = buildContentQuery({
      search: 'secret draft words',
      siteId: 'site_main',
      viewer: { userId: 'u1', editOthers: false, editPages: false },
    });
    assert.match(contributor.where, /c\."authorId" = \$\d+/);
    assert.match(contributor.where, /"searchText" ILIKE/);
    assert.ok(contributor.params.includes('u1'));
    const editor = buildContentQuery({
      search: 'anything',
      siteId: 'site_main',
      viewer: { userId: 'u2', editOthers: true, editPages: true },
    });
    assert.match(editor.where, /\(TRUE AND \(coalesce\(c\."searchVector"/);
  });

  it('explicit date order still wins over relevance', () => {
    const built = buildContentQuery({
      publicOnly: true, search: 'harbor', orderBy: 'date', siteId: 'site_main',
    });
    assert.doesNotMatch(built.order, /ts_rank/);
  });
});
