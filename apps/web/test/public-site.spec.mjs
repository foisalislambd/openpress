// Pure-helper tests for the P6-C public site work (author/date archives,
// comment pagination, speculation rules, responsive images, byline links).
// Run: node --test apps/web/test/public-site.spec.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  commentPageSize,
  dateArchiveParent,
  dateArchiveTitle,
  parseDateArchive,
  parsePageParam,
  speculationRules,
} from '../src/app/(site)/archive-helpers.ts';
import {
  authorHref,
  dateArchiveHref,
  pageWindow,
} from '../../../packages/themes/default/src/archive-links.ts';
import {
  cleanSrcSet,
  deriveVariantSrcSets,
  imageSizes,
  imageSources,
} from '../../../packages/themes/default/src/image.ts';

describe('parseDateArchive', () => {
  it('accepts year, year/month and year/month/day', () => {
    assert.deepEqual(parseDateArchive(['2020']), {
      year: 2020,
      month: undefined,
      day: undefined,
      path: '/date/2020',
      params: { year: '2020' },
    });
    assert.equal(parseDateArchive(['2020', '05'])?.path, '/date/2020/05');
    assert.deepEqual(parseDateArchive(['2020', '5', '4'])?.params, {
      year: '2020',
      month: '05',
      day: '04',
    });
    assert.equal(parseDateArchive(['2020', '5', '4'])?.path, '/date/2020/05/04');
  });

  it('rejects invalid periods', () => {
    for (const parts of [
      undefined,
      [],
      ['20'],
      ['abcd'],
      ['1899'],
      ['2101'],
      ['2020', '00'],
      ['2020', '13'],
      ['2020', '02', '30'],
      ['2021', '02', '29'],
      ['2020', '05', '00'],
      ['2020', '05', '14', 'extra'],
      ['2020', 'may'],
    ]) {
      assert.equal(parseDateArchive(parts), null, JSON.stringify(parts));
    }
    assert.ok(parseDateArchive(['2020', '02', '29']), 'leap day');
  });

  it('titles and parents', () => {
    assert.equal(dateArchiveTitle(parseDateArchive(['2020'])), '2020');
    assert.equal(dateArchiveTitle(parseDateArchive(['2020', '05'])), 'May 2020');
    assert.equal(dateArchiveTitle(parseDateArchive(['2020', '05', '14'])), 'May 14, 2020');
    assert.equal(dateArchiveParent(parseDateArchive(['2020'])), null);
    assert.equal(dateArchiveParent(parseDateArchive(['2020', '05'])), '/date/2020');
    assert.equal(dateArchiveParent(parseDateArchive(['2020', '05', '14'])), '/date/2020/05');
  });
});

describe('comment pagination helpers', () => {
  it('page size from discussion setting, else 20', () => {
    assert.equal(commentPageSize({}), 20);
    assert.equal(commentPageSize({ commentPageSize: 0 }), 20);
    assert.equal(commentPageSize({ commentPageSize: 50 }), 50);
    assert.equal(commentPageSize({ commentPageSize: 9999 }), 200);
    assert.equal(commentPageSize({ commentPageSize: 'x' }), 20);
  });

  it('page param parsing', () => {
    assert.equal(parsePageParam(undefined), 1);
    assert.equal(parsePageParam('3'), 3);
    assert.equal(parsePageParam('0'), 1);
    assert.equal(parsePageParam('-2'), 1);
    assert.equal(parsePageParam('abc'), 1);
  });

  it('page window', () => {
    assert.deepEqual(pageWindow(1, 1), [1]);
    assert.deepEqual(pageWindow(3, 5), [1, 2, 3, 4, 5]);
    assert.deepEqual(pageWindow(1, 9), [1, 2, '…', 9]);
    assert.deepEqual(pageWindow(5, 9), [1, '…', 4, 5, 6, '…', 9]);
    assert.deepEqual(pageWindow(9, 9), [1, '…', 8, 9]);
  });
});

describe('speculation rules', () => {
  it('prefetches same-origin, excludes admin/api/logout', () => {
    const rules = speculationRules();
    const [prefetch] = rules.prefetch;
    assert.equal(prefetch.eagerness, 'moderate');
    const excluded = prefetch.where.and[1].not.href_matches;
    for (const pattern of ['/admin/*', '/api/*', '/logout', '/*logout*']) {
      assert.ok(excluded.includes(pattern), pattern);
    }
  });
});

describe('byline links', () => {
  it('author href only with a slug', () => {
    assert.equal(authorHref({ slug: 'jane-doe' }), '/author/jane-doe');
    assert.equal(authorHref({ slug: null }), undefined);
    assert.equal(authorHref(null), undefined);
    assert.equal(authorHref({}), undefined);
  });

  it('date href honours the site timezone', () => {
    assert.equal(dateArchiveHref('2020-05-14T10:00:00Z', 'UTC'), '/date/2020/05/14');
    // 20:00 UTC is already May 15 in Dhaka (UTC+6).
    assert.equal(dateArchiveHref('2020-05-14T20:00:00Z', 'Asia/Dhaka'), '/date/2020/05/15');
    assert.equal(dateArchiveHref('not-a-date'), undefined);
    assert.equal(dateArchiveHref(null), undefined);
  });
});

describe('responsive images', () => {
  const sanitize = (url) => (url.startsWith('/') || url.startsWith('https://') ? url : undefined);

  it('cleanSrcSet drops unsafe candidates and bad descriptors', () => {
    assert.equal(
      cleanSrcSet('/a-300.jpg 300w, javascript:alert(1) 600w, /a.jpg 1200w', sanitize),
      '/a-300.jpg 300w, /a.jpg 1200w',
    );
    assert.equal(cleanSrcSet('/a.jpg 2x', sanitize), '/a.jpg 2x');
    assert.equal(cleanSrcSet(undefined, sanitize), '');
  });

  it('derives variants only for known uploads with a known width', () => {
    const derived = deriveVariantSrcSets('/uploads/photo.jpg', 2000);
    assert.equal(
      derived.srcSet,
      '/uploads/photo-thumbnail.jpg 150w, /uploads/photo-medium.jpg 300w, ' +
        '/uploads/photo-large.jpg 1024w, /uploads/photo.jpg 2000w',
    );
    assert.equal(
      derived.webpSrcSet,
      '/uploads/photo-thumbnail.webp 150w, /uploads/photo-medium.webp 300w, /uploads/photo-large.webp 1024w',
    );
    assert.ok(derived.avifSrcSet.includes('/uploads/photo-large.avif 1024w'));
    // Original narrower than a size: that variant was never written.
    assert.equal(
      deriveVariantSrcSets('/uploads/photo.jpg', 400).srcSet,
      '/uploads/photo-thumbnail.jpg 150w, /uploads/photo-medium.jpg 300w, /uploads/photo.jpg 400w',
    );
    assert.deepEqual(deriveVariantSrcSets('/uploads/photo.jpg', 100), {});
    assert.deepEqual(deriveVariantSrcSets('/uploads/photo.jpg', undefined), {});
    assert.deepEqual(deriveVariantSrcSets('https://cdn.example.com/photo.jpg', 2000), {});
    assert.deepEqual(deriveVariantSrcSets('/uploads/photo-medium.jpg', 2000), {});
    assert.deepEqual(deriveVariantSrcSets('/uploads/photo.jpg?sig=1', 2000), {});
    assert.deepEqual(deriveVariantSrcSets('/uploads/photo.gif', 2000), {});
  });

  it('prefers API srcset fields over derivation', () => {
    const sources = imageSources(
      '/uploads/photo.jpg',
      { coverSrcset: '/uploads/photo-medium.jpg 300w', coverWidth: 2000, coverHeight: 1000 },
      sanitize,
    );
    assert.equal(sources.srcSet, '/uploads/photo-medium.jpg 300w');
    assert.equal(sources.webpSrcSet, undefined);
    assert.equal(sources.width, 2000);
    assert.equal(sources.height, 1000);
  });

  it('sizes attribute validation', () => {
    assert.equal(imageSizes('(min-width: 900px) 720px, 100vw', '100vw'), '(min-width: 900px) 720px, 100vw');
    assert.equal(imageSizes('url(evil)', '100vw'), '100vw');
    assert.equal(imageSizes(undefined, '100vw'), '100vw');
  });
});
