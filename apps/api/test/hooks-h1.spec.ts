import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { HooksService } from '../src/hooks/hooks.service';
import { CORE_HOOKS, SENSITIVE_HOOK_PERMISSIONS } from '../src/hooks/hook-catalog';
import { CommentsService } from '../src/comments/comments.service';
import { ContentService } from '../src/content/content.service';

const H1_HOOKS = [
  'transition_post_status', 'content.status_transition', 'content.untrashed',
  'content.autosave_created', 'content.revision_restored', 'content.revision_deleted',
  'content.meta_added', 'content.meta_updated', 'content.meta_deleted',
  'content.stuck', 'content.unstuck', 'content.loop_start', 'content.loop_end',
  'comment.duplicate_blocked', 'comment.flood_blocked',
  'comment.meta_added', 'comment.meta_updated', 'comment.meta_deleted',
  'content.before_create', 'content.before_update', 'content.empty_check',
  'post_type_link', 'post_link', 'page_link',
  'default_content', 'default_title', 'default_excerpt', 'excerpt.generated',
  'protected_title_format', 'private_title_format', 'is_sticky', 'the_author',
  'search.query', 'content.found_count', 'content.results',
  'comment.before_create', 'comment.redirect', 'comments_open', 'comments_count',
  'comment.notification_recipients', 'comment.notification_text',
  'comment.moderation_recipients', 'comment.moderation_text',
  'comment_author', 'comment_author_url', 'comment.allow_empty', 'comments.query',
];

function sourceTree(dir: string): string {
  let out = '';
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out += sourceTree(path);
    else if (entry.endsWith('.ts')) out += readFileSync(path, 'utf8');
  }
  return out;
}

describe('hooks H1 catalog', () => {
  it('every H1 hook is catalogued, permission-gated, documented, in the SDK, and emitted', () => {
    const catalog = new Map(CORE_HOOKS.map((hook) => [hook.name, hook]));
    const src = sourceTree(join(__dirname, '..', 'src'));
    const docs = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'hooks.md'), 'utf8');
    const sdk = readFileSync(
      join(__dirname, '..', '..', '..', 'packages', 'plugin-sdk', 'src', 'index.ts'),
      'utf8',
    );
    for (const name of H1_HOOKS) {
      assert.ok(catalog.has(name), `${name} missing from catalog`);
      assert.ok(SENSITIVE_HOOK_PERMISSIONS[name], `${name} missing permission`);
      assert.ok(docs.includes(`\`${name}\``), `${name} missing from docs/hooks.md`);
      assert.ok(sdk.includes(`'${name}'`), `${name} missing from plugin-sdk`);
      const emitted =
        src.includes(`doAction('${name}'`) ||
        src.includes(`applyFilters('${name}'`) ||
        src.includes(`applyFilters<unknown>('${name}'`) ||
        src.includes(`filterPermalink('${name}'`) ||
        src.includes(`'${name}' ?`) ||
        src.includes(`hook = visibility === 'PASSWORD' ? '${name}'`) ||
        src.includes(`: '${name}'`) ||
        src.includes(`'${name}' :`);
      assert.ok(emitted, `${name} has no emit site`);
    }
  });
});

function fakeDb(handlers: {
  one?: (sql: string, params: unknown[]) => unknown;
  query?: (sql: string, params: unknown[]) => unknown[];
}) {
  return {
    one: async (sql: string, params: unknown[] = []) => handlers.one?.(sql, params) ?? null,
    query: async (sql: string, params: unknown[] = []) => handlers.query?.(sql, params) ?? [],
    tx: async (fn: (sql: unknown) => Promise<unknown>) => fn({ query: async () => [] }),
  };
}

describe('comment hooks', () => {
  const contentRow = {
    status: 'PUBLISHED', visibility: 'PUBLIC', commentStatus: 'open', slug: 'hello',
    publishedAt: new Date(), createdAt: new Date(),
  };

  it('comment.before_create veto and comments_open deny-only', async () => {
    const hooks = new HooksService(new EventEmitter2());
    hooks.addFilter('comment.before_create', () => false);
    const service = new CommentsService(
      fakeDb({ one: () => contentRow }) as never,
      hooks,
    );
    await assert.rejects(
      service.create({ contentId: 'c1', body: 'hi', guestName: 'A', guestEmail: 'a@b.c' }),
      /blocked by a plugin/,
    );

    const hooks2 = new HooksService(new EventEmitter2());
    hooks2.addFilter('comments_open', () => true);
    const closed = new CommentsService(
      fakeDb({ one: () => ({ ...contentRow, commentStatus: 'closed' }) }) as never,
      hooks2,
    );
    await assert.rejects(
      closed.create({ contentId: 'c1', body: 'hi', guestName: 'A' }),
      /Comments are closed/,
    );
  });

  it('duplicate/flood actions fire, redirect filter is relative-only, payload has no guest email', async () => {
    const hooks = new HooksService(new EventEmitter2());
    const seen: string[] = [];
    let beforePayload: unknown;
    hooks.addAction('comment.duplicate_blocked', () => seen.push('dup'));
    hooks.addFilter('comment.before_create', (value: unknown, ctx: unknown) => {
      beforePayload = ctx;
      return value;
    });
    const dup = new CommentsService(
      fakeDb({
        one: (sql) => {
          if (sql.includes('FROM contents')) return contentRow;
          if (sql.includes('duplicates')) return { count: 1, duplicates: 1 };
          return null;
        },
      }) as never,
      hooks,
    );
    await assert.rejects(
      dup.create({ contentId: 'c1', body: 'hi', guestName: 'A', guestEmail: 'secret@b.c', authorIp: '1.2.3.4' }),
      /Duplicate/,
    );
    assert.deepEqual(seen, ['dup']);
    assert.ok(!JSON.stringify(beforePayload).includes('secret@b.c'));
    assert.ok(!JSON.stringify(beforePayload).includes('1.2.3.4'));

    const hooks2 = new HooksService(new EventEmitter2());
    hooks2.addFilter('comment.redirect', () => 'https://evil.example/phish');
    const ok = new CommentsService(
      fakeDb({
        one: (sql) => {
          if (sql.includes('FROM contents')) return contentRow;
          if (sql.includes('INSERT INTO comments')) {
            return { id: 'cm1', contentId: 'c1', body: 'hi', status: 'PENDING' };
          }
          return null;
        },
      }) as never,
      hooks2,
    );
    const created = (await ok.create({ contentId: 'c1', body: 'hi', guestName: 'A' })) as {
      redirectUrl: string;
    };
    assert.equal(created.redirectUrl, '/hello#comment-cm1');
  });

  it('comment meta hooks carry key only', async () => {
    const hooks = new HooksService(new EventEmitter2());
    const payloads: unknown[] = [];
    hooks.addAction('comment.meta_added', (payload: unknown) => payloads.push(payload));
    hooks.addAction('comment.meta_deleted', (payload: unknown) => payloads.push(payload));
    let metaExists = false;
    const service = new CommentsService(
      fakeDb({
        one: (sql) => {
          if (sql.includes('DELETE FROM comment_meta')) return { id: 'm1' };
          if (sql.includes('FROM comment_meta')) return metaExists ? { id: 'm1' } : null;
          return { id: 'cm1' };
        },
        query: () => {
          metaExists = true;
          return [];
        },
      }) as never,
      hooks,
    );
    await service.upsertMeta('cm1', 'rating', 'sensitive-value');
    await service.deleteMeta('cm1', 'rating');
    assert.deepEqual(payloads, [
      { commentId: 'cm1', key: 'rating' },
      { commentId: 'cm1', key: 'rating' },
    ]);
    assert.ok(!JSON.stringify(payloads).includes('sensitive-value'));
  });
});

describe('content hooks', () => {
  function contentService(hooks: HooksService) {
    return new ContentService(
      fakeDb({}) as never,
      hooks,
      { expandBlocks: async (blocks: unknown[]) => blocks, blocksForEditor: () => [] } as never,
      { getAll: async () => ({}) } as never,
      { expandSyncedPatterns: async (blocks: unknown[]) => blocks } as never,
      { allows: async () => true, allowsAny: async () => true } as never,
      { get: () => undefined } as never,
    );
  }

  it('content.before_create veto, password never in payload, allowlist merge', async () => {
    const hooks = new HooksService(new EventEmitter2());
    let payload: unknown;
    hooks.addFilter('content.before_create', (value: unknown) => {
      payload = value;
      return { ...(value as object), title: 'Changed', status: 'PUBLISHED', authorId: 'evil' };
    });
    const service = contentService(hooks) as unknown as {
      beforeWrite: (hook: string, dto: unknown, user: unknown) => Promise<Record<string, unknown>>;
    };
    const next = await service.beforeWrite(
      'content.before_create',
      { title: 'Orig', password: 'hunter2', status: 'DRAFT' },
      { sub: 'u1' },
    );
    assert.ok(!JSON.stringify(payload).includes('hunter2'));
    assert.equal(next.title, 'Changed');
    assert.equal(next.status, 'DRAFT');
    assert.equal(next.authorId, undefined);

    const hooks2 = new HooksService(new EventEmitter2());
    hooks2.addFilter('content.before_create', () => false);
    const veto = contentService(hooks2) as unknown as typeof service;
    await assert.rejects(veto.beforeWrite('content.before_create', { title: 'x' }, { sub: 'u1' }), /Blocked/);
  });

  it('decoratePublic: generated excerpt, protected title, sticky and author filters', async () => {
    const hooks = new HooksService(new EventEmitter2());
    hooks.addFilter('is_sticky', () => true);
    hooks.addFilter('the_author', () => 'Filtered Name');
    const service = contentService(hooks) as unknown as {
      decoratePublic: (view: unknown) => Promise<Record<string, unknown>>;
    };
    const out = await service.decoratePublic({
      id: 'c1',
      title: 'Secret post',
      slug: 'secret',
      excerpt: null,
      visibility: 'PASSWORD',
      sticky: false,
      author: { id: 'u1', name: 'Real', avatarUrl: null },
      blocks: [{ type: 'paragraph', content: [{ text: 'hello generated world' }] }],
      seo: {},
    });
    assert.equal(out.title, 'Protected: Secret post');
    assert.equal(out.excerpt, 'hello generated world');
    assert.equal(out.sticky, true);
    assert.equal((out.author as { name: string }).name, 'Filtered Name');
  });
});
