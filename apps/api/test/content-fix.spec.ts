import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canReadFull, canReadInLibrary, libraryScopeSql, needsBodyRedaction } from '../src/content/content-access';
import { buildContentQuery } from '../src/content/content-query';
import { canWriteMetaKey, isReservedMetaKey } from '../src/content/meta-policy';
import { assertFieldValue } from '../src/content/meta-policy';
import { normalizeSchedule } from '../src/content/visibility';
import { initialCommentStatus } from '../src/comments/comment-policy';
import { threadComments } from '../src/comments/comment-thread';
import { compileMetaQuery, compileTaxQuery } from '../src/query/meta-tax-query';
import { ContentQueryError } from '../src/query/query-error';
import { slugBase, slugCandidate, isReservedSlug } from '../src/db/slug';
import { safeHref, kses } from '../src/html/kses';
import { safeUrl, serializeBlocks, validateBlocks } from '../src/blocks/block-document';
import { cssUrl } from '../src/blocks/render-media';
import { safeMenuUrl } from '../src/menus/menu-tree';
import { compileRewrite, hasNestedQuantifier, matchRewrite } from '../src/rewrite/rewrite-rules';
import { mapWxrStatus } from '../src/feeds/wxr';
import { graphqlCost } from '../src/graphql/graphql-cost';
import { isAccessTokenPayload } from '../src/auth/session-token';
import { parsePo } from '../src/i18n/po';

const contributor = { userId: 'u1', editOthers: false, editPages: false };
const editor = { userId: 'u2', editOthers: true, editPages: true };
const adminDraft = { type: 'POST', status: 'DRAFT', visibility: 'PUBLIC', authorId: 'admin' };
const ownDraft = { ...adminDraft, authorId: 'u1' };
const publishedPublic = { type: 'POST', status: 'PUBLISHED', visibility: 'PUBLIC', authorId: 'admin' };
const publishedPassword = { ...publishedPublic, visibility: 'PASSWORD' };
const publishedPrivate = { ...publishedPublic, visibility: 'PRIVATE' };

describe('H1 content read scoping', () => {
  it('contributor cannot read other people\'s drafts/private/password bodies', () => {
    assert.equal(canReadInLibrary(contributor, adminDraft), false);
    assert.equal(canReadFull(contributor, adminDraft), false);
    assert.equal(canReadInLibrary(contributor, publishedPrivate), false);
    assert.equal(canReadInLibrary(contributor, ownDraft), true);
    assert.equal(canReadInLibrary(contributor, publishedPublic), true);
    assert.equal(needsBodyRedaction(contributor, publishedPassword), true);
    assert.equal(canReadFull(editor, adminDraft), true);
  });

  it('library list SQL scopes to own + published public for contributors', () => {
    const params: unknown[] = [];
    const sql = libraryScopeSql(contributor, (value) => {
      params.push(value);
      return `$${params.length}`;
    });
    assert.match(sql, /authorId/);
    assert.match(sql, /PUBLISHED/);
    assert.deepEqual(params, ['u1']);
    assert.equal(libraryScopeSql(editor, () => '$1'), 'TRUE');
  });

  it('buildContentQuery applies viewer scope and public CPT guard', () => {
    const library = buildContentQuery({ status: 'DRAFT', viewer: contributor, siteId: 'site_main' });
    assert.match(library.where, /authorId/);
    const pub = buildContentQuery({ publicOnly: true, postType: 'secret_type', siteId: 'site_main' });
    assert.match(pub.where, /post_types/);
    assert.match(pub.where, /pt\.public = true/);
  });
});

describe('H2/H5 comment + meta query safety', () => {
  it('subscriber does not auto-approve; trusted/previously approved do', () => {
    assert.equal(
      initialCommentStatus({ body: 'hi', authenticated: true, moderation: true, trusted: false }),
      'PENDING',
    );
    assert.equal(
      initialCommentStatus({ body: 'hi', authenticated: true, moderation: true, trusted: true }),
      'APPROVED',
    );
    assert.equal(
      initialCommentStatus({ body: 'hi', authenticated: false, moderation: true, previouslyApproved: true }),
      'APPROVED',
    );
    assert.equal(
      initialCommentStatus({ body: 'https://a.test https://b.test', authenticated: true, moderation: false, trusted: false }),
      'SPAM',
    );
  });

  it('deep comment replies are flattened, not dropped', () => {
    const rows = ['1', '2', '3', '4', '5', '6', '7'].map((id, index) => ({
      id,
      parentId: index === 0 ? null : String(index),
    }));
    const tree = threadComments(rows);
    const flat: string[] = [];
    const walk = (nodes: typeof tree) => {
      for (const node of nodes) {
        flat.push(node.id);
        walk(node.replies);
      }
    };
    walk(tree);
    assert.deepEqual(flat.sort(), ['1', '2', '3', '4', '5', '6', '7']);
  });

  it('meta/tax clause budget is global across nesting', () => {
    const push = () => '$1';
    const nested = {
      relation: 'AND' as const,
      clauses: Array.from({ length: 6 }, () => ({
        relation: 'AND' as const,
        clauses: Array.from({ length: 6 }, () => ({ key: 'price', value: 1 })),
      })),
    };
    assert.throws(() => compileMetaQuery(nested, push), ContentQueryError);
    const taxNested = {
      relation: 'AND' as const,
      clauses: Array.from({ length: 6 }, () => ({
        relation: 'AND' as const,
        clauses: Array.from({ length: 6 }, () => ({ taxonomy: 'category', terms: ['news'] })),
      })),
    };
    assert.throws(() => compileTaxQuery(taxNested, push, 'site_main'), ContentQueryError);
  });

  it('numeric meta compare uses a guarded cast', () => {
    const sql = compileMetaQuery([{ key: 'price', value: 5, compare: 'gt' }], () => '$1');
    assert.match(sql, /CASE WHEN/);
    assert.doesNotMatch(sql, /\)::numeric [><]/);
  });

  it('tax includeChildren CTE is cycle-safe', () => {
    const sql = compileTaxQuery(
      { clauses: [{ taxonomy: 'category', terms: ['news'], includeChildren: true }] },
      () => '$1',
      'site_main',
    );
    assert.match(sql, /UNION\n/);
    assert.match(sql, /depth < 20/);
    assert.doesNotMatch(sql, /UNION ALL/);
  });
});

describe('H3/H4/M3 url and css safety', () => {
  it('rejects backslash protocol-relative urls everywhere', () => {
    assert.equal(safeHref('/\\evil.com'), null);
    assert.equal(safeUrl('/\\evil.com'), '');
    assert.equal(safeMenuUrl('/\\evil.com'), null);
    assert.equal(kses('<a href="/\\evil.com">x</a>'), '<a>x</a>');
    assert.equal(safeHref('/about'), '/about');
  });

  it('cover css url cannot break out into declarations', () => {
    const css = cssUrl('https://e/a.png);position:fixed;inset:0;background:red;/*');
    assert.doesNotMatch(css, /\);/);
    assert.match(css, /^url\(&quot;/);
    const validated = validateBlocks([
      { type: 'cover', props: { url: 'https://e/a.png);position:fixed', dim: 'x' }, content: [] },
    ]);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      const html = serializeBlocks(validated.blocks);
      assert.doesNotMatch(html, /position:fixed;/);
      assert.doesNotMatch(html, /rgba\(0,0,0,NaN\)/);
    }
  });

  it('heading level NaN falls back to h2', () => {
    const validated = validateBlocks([{ type: 'heading', props: { level: 'x' }, content: [{ type: 'text', text: 'Hi' }] }]);
    assert.equal(validated.ok, true);
    if (validated.ok) assert.match(serializeBlocks(validated.blocks), /<h2>/);
  });
});

describe('H6 pattern validation', () => {
  it('unknown block types are rejected by validateBlocks', () => {
    assert.equal(validateBlocks([{ type: 'script', props: { html: '<script>1</script>' } }]).ok, false);
    assert.equal(validateBlocks([{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }]).ok, true);
  });
});

describe('M6 rewrite ReDoS', () => {
  it('rejects nested quantifiers and backslash redirects', () => {
    assert.equal(hasNestedQuantifier('^/(a+)+$'), true);
    assert.equal(hasNestedQuantifier('^/(.*)*$'), true);
    assert.equal(hasNestedQuantifier('^/(\\d{4})/([^/]+)/?$'), false);
    assert.equal(compileRewrite('^/(a+)+$'), null);
    const rule = { id: 'x', pattern: '^/go/([^/]+)$', query: { rewriteTo: '/$1' }, source: 'custom', priority: 10 };
    assert.equal(matchRewrite('/go/\\\\evil.com', [rule]), null);
    assert.equal(matchRewrite(`/${'a'.repeat(600)}`, [rule]), null);
  });
});

describe('M14 wxr status mapping', () => {
  it('trashed/pending/private password posts never publish', () => {
    assert.deepEqual(mapWxrStatus('trash', 'secret'), { status: 'TRASHED', visibility: 'PUBLIC' });
    assert.deepEqual(mapWxrStatus('pending', 'secret'), { status: 'PENDING', visibility: 'PASSWORD' });
    assert.deepEqual(mapWxrStatus('private', 'secret'), { status: 'PUBLISHED', visibility: 'PRIVATE' });
    assert.deepEqual(mapWxrStatus('publish', 'secret'), { status: 'PUBLISHED', visibility: 'PASSWORD' });
  });
});

describe('slug policy', () => {
  it('Bangla titles keep Bangla letters, reserved slugs are suffixed', () => {
    const bangla = slugBase('আমার প্রথম পোস্ট');
    assert.notEqual(bangla, 'untitled');
    assert.match(bangla, /আমার/);
    assert.equal(slugBase('Hello World!'), 'hello-world');
    assert.equal(isReservedSlug('admin'), true);
    assert.equal(slugCandidate('admin', 1), 'admin-2');
    assert.equal(slugCandidate('hello', 2), 'hello-2');
  });
});

describe('meta and field policy', () => {
  it('reserved meta keys need privilege', () => {
    assert.equal(isReservedMetaKey('featured_image'), true);
    assert.equal(isReservedMetaKey('openpress_flag'), true);
    assert.equal(canWriteMetaKey('featured_image', false), false);
    assert.equal(canWriteMetaKey('featured_image', true), true);
    assert.equal(canWriteMetaKey('my_field', false), true);
  });

  it('field values validate against definitions', () => {
    assert.throws(() => assertFieldValue('price', 'number', {}, 'abc'));
    assertFieldValue('price', 'number', {}, 12);
    assert.throws(() => assertFieldValue('link', 'url', {}, 'javascript:alert(1)'));
    assert.throws(() => assertFieldValue('color', 'select', { options: ['red'] }, 'blue'));
    assertFieldValue('color', 'select', { options: ['red'] }, 'red');
  });
});

describe('scheduling + session + graphql cost', () => {
  it('past schedule publishes, future publish schedules', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    assert.equal(normalizeSchedule('SCHEDULED', '2025-12-31T00:00:00Z', now).status, 'PUBLISHED');
    assert.equal(normalizeSchedule('PUBLISHED', '2026-01-02T00:00:00Z', now).status, 'SCHEDULED');
    assert.equal(normalizeSchedule('DRAFT', null, now).status, 'DRAFT');
  });

  it('MFA/oauth/refresh payloads are not access sessions', () => {
    assert.equal(isAccessTokenPayload({ sub: 'u', sid: 's', purpose: 'mfa' }), false);
    assert.equal(isAccessTokenPayload({ purpose: 'oauth', provider: 'google' }), false);
    assert.equal(isAccessTokenPayload({ sub: 'u', sid: 's', purpose: 'refresh' }), false);
    assert.equal(isAccessTokenPayload({ sub: 'u', purpose: 'access' }), false);
    assert.equal(isAccessTokenPayload({ sub: 'u', sid: 's', purpose: 'access' }), true);
  });

  it('graphql alias amplification is counted', () => {
    const aliases = Array.from({ length: 30 }, (_, i) => `a${i}: posts { total }`).join(' ');
    const cost = graphqlCost(`{ ${aliases} }`);
    assert.equal(cost.aliases, 30);
    assert.equal(cost.rootFields, 30);
    const normal = graphqlCost('{ posts { total items { id title } } }');
    assert.equal(normal.rootFields, 1);
  });
});

describe('i18n po parsing', () => {
  it('escaped backslash-n stays literal, msgstr index is capped', () => {
    const messages = parsePo('msgid "a\\\\nb"\nmsgstr "x\\\\ny"\n');
    assert.equal(messages[0]?.msgstr[0], 'x\\ny');
    const capped = parsePo('msgid "one"\nmsgid_plural "many"\nmsgstr[999999999] "lots"\n');
    assert.ok((capped[0]?.msgstr.length ?? 99) <= 11);
  });
});
