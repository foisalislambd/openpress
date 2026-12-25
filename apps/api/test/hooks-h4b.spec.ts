import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  canonicalRedirect,
  clampResponseStatus,
  coreRobotsTxt,
  hardAllowedRedirectHosts,
  intersectAllowedHosts,
  intersectOembedProviders,
  narrowSitemapQuery,
  repickPrepared,
  restAuthErrors,
  restBeforeDispatch,
  safeRedirectUrl,
  sanitizeEmbedHtml,
  sanitizeFeedHeadLines,
  sanitizeOembedData,
  subsetRulesById,
  validateDateLink,
  validateFeedContentType,
  validateQueryVarNames,
  validateRequestParse,
  validateRequestQueryVars,
  validateResponseHeaders,
  validateRobotsTxt,
} from '../src/hooks/http-hooks';
import { buildAtomFeed, buildRssFeed } from '../src/feeds/feed-xml';
import { feedKindForPath } from '../src/feeds/feeds.controller';
import { OEMBED_PROVIDERS } from '../src/feeds/oembed';

const H4B_HOOKS = [
  'rest.routes_register',
  'rest.before_dispatch',
  'rest.auth_errors',
  'rest.prepare_comment',
  'rest.prepare_user',
  'rest.prepare_media',
  'rest.prepare_taxonomy',
  'rest.comment_inserted',
  'request.query_vars',
  'query_vars',
  'rewrite_rules',
  'redirect.canonical',
  'redirect.allowed_hosts',
  'redirect',
  'rewrite.rules_generated',
  'request.not_found',
  'request.resolved',
  'request.parse',
  'response.headers',
  'response.status',
  'feed.rendered',
  'feed.head',
  'feed.content_type',
  'sitemap.init',
  'sitemap.query',
  'robots_txt',
  'oembed.data',
  'oembed.providers',
  'embed.html',
  'date_link',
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

describe('hooks H4B emit sites', () => {
  it('every H4B hook has a real emit site', () => {
    const src = sourceTree(join(__dirname, '..', 'src'));
    for (const name of H4B_HOOKS) {
      assert.ok(
        new RegExp(`(doAction|applyFilters)\\(\\s*'${name.replace(/\./g, '\\.')}'`).test(src),
        `${name} has no emit site`,
      );
    }
  });
});

describe('rest.auth_errors deny-only', () => {
  it('plugin cannot clear a core error', () => {
    const core = { code: 'rest_not_logged_in', message: 'Invalid credentials.' };
    assert.deepEqual(restAuthErrors(core, { error: null, userId: 'u1' }), {
      error: core,
      pluginAdded: false,
    });
    assert.deepEqual(restAuthErrors(core, null), { error: core, pluginAdded: false });
    assert.deepEqual(
      restAuthErrors(core, { error: { code: 'x', message: 'other' } }),
      { error: core, pluginAdded: false },
    );
  });

  it('plugin may add an error when core has none', () => {
    const added = restAuthErrors(null, { error: { code: 'blocked', message: 'No.' } });
    assert.equal(added.pluginAdded, true);
    assert.equal(added.error?.code, 'blocked');
    assert.deepEqual(restAuthErrors(null, { error: null, userId: 'u1' }), {
      error: null,
      pluginAdded: false,
    });
  });
});

describe('rest.before_dispatch', () => {
  it('false and error objects block; payload/true pass', () => {
    assert.equal(restBeforeDispatch({ route: 'posts', method: 'GET', params: {} }).ok, true);
    assert.equal(restBeforeDispatch(true).ok, true);
    assert.equal(restBeforeDispatch(undefined).ok, true);
    const veto = restBeforeDispatch(false);
    assert.equal(veto.ok, false);
    if (!veto.ok) assert.equal(veto.status, 403);
    const error = restBeforeDispatch({ error: { code: 'nope', message: 'Blocked', status: 429 } });
    assert.equal(error.ok, false);
    if (!error.ok) {
      assert.equal(error.code, 'nope');
      assert.equal(error.status, 429);
    }
    // A plugin cannot turn a block into a 2xx/5xx.
    const clamped = restBeforeDispatch({ error: { code: 'x', message: 'y', status: 200 } });
    if (!clamped.ok) assert.equal(clamped.status, 403);
  });
});

describe('rest.prepare_* allowlist re-pick', () => {
  it('strips added sensitive keys and pins id', () => {
    const user = { id: 'u1', name: 'Ada', slug: 'ada', avatar_urls: null as string | null };
    const out = repickPrepared(
      user,
      {
        id: 'admin',
        name: '<b>Ada</b>',
        slug: 'ada',
        avatar_urls: 'javascript:alert(1)',
        email: 'ada@example.com',
        passwordHash: 'secret',
        role: 'ADMIN',
      },
      { name: 'text', avatar_urls: 'url' },
    );
    assert.deepEqual(out, {
      id: 'u1',
      name: '&lt;b&gt;Ada&lt;/b&gt;',
      slug: 'ada',
      avatar_urls: null,
    });
    assert.ok(!('email' in out) && !('passwordHash' in out) && !('role' in out));
  });

  it('re-sanitizes nested rendered html', () => {
    const comment = {
      id: 'c1',
      post: 'p1',
      content: { rendered: '<p>hi</p>' },
      author_name: 'Bob',
    };
    const out = repickPrepared(
      comment,
      {
        ...comment,
        content: { rendered: '<p>hi</p><script>alert(1)</script>' },
        author_name: '<img src=x onerror=alert(1)>',
        guestEmail: 'bob@example.com',
      },
      { rendered: 'html', author_name: 'text' },
    );
    assert.ok(!out.content.rendered.includes('script'));
    assert.ok(!out.author_name.includes('<img'));
    assert.ok(!('guestEmail' in out));
  });
});

describe('redirect allowed hosts intersect', () => {
  it('plugin can only narrow the hard allowlist', () => {
    const hard = hardAllowedRedirectHosts('https://example.com, https://www.example.com', [
      'https://blog.example.com/path',
      'not a url',
    ]);
    assert.deepEqual(hard, ['example.com', 'www.example.com', 'blog.example.com']);
    assert.deepEqual(
      intersectAllowedHosts(hard, { hosts: ['example.com', 'evil.com'] }),
      ['example.com'],
    );
    assert.deepEqual(intersectAllowedHosts(hard, { hosts: [] }), []);
    assert.deepEqual(intersectAllowedHosts(hard, 'garbage'), hard);
  });

  it('redirect targets stay relative or on an allowed host', () => {
    assert.equal(safeRedirectUrl('/new', '/old', []), '/new');
    assert.equal(safeRedirectUrl('//evil.com/x', '/old', []), '/old');
    assert.equal(safeRedirectUrl('https://evil.com/x', '/old', ['example.com']), '/old');
    assert.equal(
      safeRedirectUrl('https://example.com/x', '/old', ['example.com']),
      'https://example.com/x',
    );
    assert.equal(safeRedirectUrl('javascript:alert(1)', '/old', []), '/old');
  });

  it('canonical redirect: false cancels, same-origin only', () => {
    assert.equal(canonicalRedirect(false, '/canonical', ['example.com']), null);
    assert.equal(canonicalRedirect({ url: false }, '/canonical', []), null);
    assert.equal(canonicalRedirect('/other', '/canonical', []), '/other');
    assert.equal(
      canonicalRedirect('https://example.com/other', '/canonical', ['example.com']),
      '/other',
    );
    assert.equal(
      canonicalRedirect('https://evil.com/other', '/canonical', ['example.com']),
      '/canonical',
    );
  });
});

describe('rewrite/query vars', () => {
  it('rewrite_rules subset/reorder by id only, cannot invent', () => {
    const core = [
      { id: 'a', pattern: '^/a$', query: { rewriteTo: '/a' } },
      { id: 'b', pattern: '^/b$', query: { rewriteTo: '/b' } },
    ];
    const out = subsetRulesById(core, {
      rules: [
        { id: 'b', pattern: '^/evil$', query: { rewriteTo: '/admin' } },
        { id: 'invented', pattern: '^/x$', query: {} },
        { id: 'a' },
        { id: 'a' },
      ],
    });
    assert.deepEqual(out.map((rule) => rule.id), ['b', 'a']);
    assert.equal(out[0].pattern, '^/b$');
    assert.deepEqual(subsetRulesById(core, 'garbage'), core);
    assert.deepEqual(subsetRulesById(core, { rules: [] }), []);
  });

  it('query_vars add-only, reserved names rejected', () => {
    assert.deepEqual(
      validateQueryVarNames(['rewriteTo'], { vars: ['utm', 'siteId', 'bad name', 'utm'] }),
      ['rewriteTo', 'utm'],
    );
    assert.deepEqual(validateQueryVarNames(['rewriteTo'], { vars: [] }), ['rewriteTo']);
  });

  it('request.query_vars only declared keys, core restored', () => {
    const out = validateRequestQueryVars(
      { rewriteTo: '/post', kind: 'permalink' },
      { vars: { utm: 'x', siteId: 'other', status: 'DRAFT', rewriteTo: '//evil.com' } },
      ['rewriteTo', 'kind', 'utm'],
    );
    assert.deepEqual(out, { rewriteTo: '/post', kind: 'permalink', utm: 'x' });
  });

  it('request.parse keeps same-origin non-reserved path', () => {
    assert.deepEqual(
      validateRequestParse(
        { path: '/hello', query: {} },
        { path: '/admin/users', query: { utm: 'x', siteId: 'y' } },
      ),
      { path: '/hello', query: { utm: 'x' } },
    );
    assert.equal(
      validateRequestParse({ path: '/hello', query: {} }, { path: '/world' }).path,
      '/world',
    );
  });
});

describe('response.headers / response.status', () => {
  it('header allowlist drops set-cookie/authorization/location/cache-control', () => {
    const out = validateResponseHeaders(
      {},
      {
        headers: {
          'x-robots-tag': 'noindex',
          'set-cookie': 'session=evil',
          authorization: 'Bearer x',
          location: 'https://evil.com',
          'cache-control': 'public',
          'x-frame-options': 'ALLOWALL',
          'referrer-policy': 'same-origin',
          'x-content-type-options': 'nosniff',
          link: '</feed>; rel="alternate"\r\nSet-Cookie: evil',
        },
      },
    );
    assert.deepEqual(out, {
      'x-robots-tag': 'noindex',
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    });
  });

  it('status transitions clamp: 404 never becomes 200', () => {
    assert.equal(clampResponseStatus(404, { status: 200 }), 404);
    assert.equal(clampResponseStatus(404, { status: 410 }), 410);
    assert.equal(clampResponseStatus(404, 301), 404);
    assert.equal(clampResponseStatus(301, { status: 302 }), 302);
    assert.equal(clampResponseStatus(200, { status: 404 }), 200);
    assert.equal(clampResponseStatus(200, { status: 200 }), 200);
  });
});

describe('feeds', () => {
  it('feed.head lines are allowlisted and rebuilt, no script', () => {
    const lines = sanitizeFeedHeadLines({
      lines: [
        '<ttl>60</ttl>',
        '<script>alert(1)</script>',
        '<atom:link href="https://example.com/feed" rel="self" />',
        '<link href="javascript:alert(1)" />',
        '<copyright onload="alert(1)">me</copyright>',
        'not xml',
      ],
      kind: 'site',
    });
    assert.deepEqual(lines, [
      '<ttl>60</ttl>',
      '<atom:link href="https://example.com/feed" rel="self" />',
    ]);
  });

  it('feed.content_type XML allowlist only', () => {
    assert.equal(
      validateFeedContentType({ type: 'text/html' }, 'application/rss+xml; charset=utf-8'),
      'application/rss+xml; charset=utf-8',
    );
    assert.equal(
      validateFeedContentType({ type: 'application/atom+xml; charset=latin1' }, 'x'),
      'application/atom+xml; charset=utf-8',
    );
  });

  it('head lines render into RSS and Atom; kind from path', () => {
    const channel = {
      title: 'Site',
      siteUrl: 'https://example.com',
      description: '',
      selfUrl: 'https://example.com/feed',
      fullText: false,
    };
    assert.ok(buildRssFeed(channel, [], ['<ttl>60</ttl>']).includes('<ttl>60</ttl>'));
    assert.ok(buildAtomFeed(channel, [], ['<ttl>60</ttl>']).includes('<ttl>60</ttl>'));
    assert.equal(feedKindForPath('/feed'), 'site');
    assert.equal(feedKindForPath('/feed/category/news'), 'category');
    assert.equal(feedKindForPath('/feed/post/hello/comments'), 'post-comments');
  });
});

describe('sitemap + robots', () => {
  it('sitemap.query can only narrow limit and pick allowlisted order', () => {
    const core = { limit: 5000, order: 'updatedAt:desc' };
    assert.deepEqual(
      narrowSitemapQuery(core, { query: { limit: 99999, order: 'slug:asc' } }, [
        'updatedAt:desc',
        'slug:asc',
      ]),
      { limit: 5000, order: 'slug:asc' },
    );
    assert.deepEqual(
      narrowSitemapQuery(core, { query: { limit: 10, order: 'RANDOM()' } }, ['updatedAt:desc']),
      { limit: 10, order: 'updatedAt:desc' },
    );
  });

  it('robots_txt cannot remove the private disallow', () => {
    const core = coreRobotsTxt(false, 'https://example.com');
    const out = validateRobotsTxt(
      core,
      { text: 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n', public: false },
      false,
    );
    assert.ok(/^disallow:\s*\/\s*$/im.test(out));
    assert.ok(!/^allow:\s*\/\s*$/im.test(out));
    const publicOut = validateRobotsTxt(
      coreRobotsTxt(true, 'https://example.com'),
      { text: 'User-agent: *\nDisallow: /private/\nEvil-Directive: x\n', public: true },
      true,
    );
    assert.ok(publicOut.includes('Disallow: /private/'));
    assert.ok(!publicOut.includes('Evil-Directive'));
  });
});

describe('oembed', () => {
  it('oembed.providers intersect hard allowlist, narrow only', () => {
    const kept = intersectOembedProviders(OEMBED_PROVIDERS, {
      providers: [
        { name: 'YouTube', endpoint: 'https://www.youtube.com/oembed', hosts: ['evil.com'] },
        { name: 'Evil', endpoint: 'https://evil.com/oembed' },
        { name: 'Vimeo', endpoint: 'https://evil.com/oembed' },
      ],
    });
    assert.deepEqual(kept.map((provider) => provider.name), ['YouTube']);
    assert.deepEqual(kept[0].hosts, OEMBED_PROVIDERS[0].hosts);
    assert.deepEqual(intersectOembedProviders(OEMBED_PROVIDERS, { providers: [] }), []);
    assert.equal(intersectOembedProviders(OEMBED_PROVIDERS, 'garbage').length, OEMBED_PROVIDERS.length);
  });

  it('oembed.data strips plugin html/script and pins type/version', () => {
    const core = {
      version: '1.0',
      type: 'rich',
      provider_name: 'OpenPress',
      provider_url: 'https://example.com',
      title: 'Hello',
      author_name: 'Ada',
      html: '<blockquote>core</blockquote>',
      width: 600,
      height: 240,
      cache_age: 3600,
    };
    const out = sanitizeOembedData(core, {
      data: {
        ...core,
        type: 'photo',
        version: '9.9',
        title: 'Changed',
        html: '<script>alert(1)</script>',
        script: 'alert(1)',
        email: 'ada@example.com',
        width: 99999,
      },
    });
    assert.equal(out.type, 'rich');
    assert.equal(out.version, '1.0');
    assert.equal(out.title, 'Changed');
    assert.equal(out.html, '<blockquote>core</blockquote>');
    assert.equal(out.width, 2000);
    assert.ok(!('script' in out) && !('email' in out));
  });

  it('embed.html sanitized after filter with kses', () => {
    const out = sanitizeEmbedHtml(
      { html: '<p><a href="https://example.com">x</a></p><script>alert(1)</script><iframe src="https://evil.com"></iframe>' },
      '<p>core</p>',
    );
    assert.ok(!out.includes('script'));
    assert.ok(!out.includes('iframe'));
    assert.ok(out.includes('https://example.com'));
    assert.equal(sanitizeEmbedHtml({ html: '<script>x</script>' }, '<p>core</p>'), '<p>core</p>');
  });
});

describe('date_link', () => {
  it('relative only', () => {
    assert.equal(validateDateLink({ url: '/archive/2026/01' }, '/date/2026/01'), '/archive/2026/01');
    assert.equal(validateDateLink({ url: 'https://evil.com/x' }, '/date/2026/01'), '/date/2026/01');
    assert.equal(validateDateLink('//evil.com/x', '/date/2026/01'), '/date/2026/01');
  });
});
