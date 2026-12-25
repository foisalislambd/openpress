import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  avatarAllowed,
  avatarInitials,
  commentMaxDepth,
  initialCommentStatus,
  matchesWordList,
  parseWordList,
  spamVerdict,
} from '../src/comments/comment-policy';
import { CommentsService } from '../src/comments/comments.service';
import {
  authorSlugBase,
  normalizeWebsite,
  publicDisplayName,
  uniqueAuthorSlug,
} from '../src/users/profile-policy';
import { UsersService } from '../src/users/users.service';

describe('comment word lists', () => {
  it('parses lines and commas, caps and lowercases', () => {
    assert.deepEqual(parseWordList('Casino\nfree money, x\n\nSPAM.example'), [
      'casino',
      'free money',
      'spam.example',
    ]);
    assert.deepEqual(parseWordList(null), []);
    assert.deepEqual(parseWordList(['One', 'two']), ['one', 'two']);
  });

  it('matches across body, name, email, url, and ip', () => {
    const words = parseWordList('casino\nbad.example\n203.0.113.9');
    assert.equal(matchesWordList({ body: 'visit my CASINO' }, words), true);
    assert.equal(matchesWordList({ email: 'a@bad.example' }, words), true);
    assert.equal(matchesWordList({ ip: '203.0.113.9' }, words), true);
    assert.equal(matchesWordList({ body: 'hello there' }, words), false);
    assert.equal(matchesWordList({ body: 'casino' }, []), false);
  });
});

describe('spam verdict + initial status precedence', () => {
  it('normalizes plugin verdicts', () => {
    assert.equal(spamVerdict('spam'), 'SPAM');
    assert.equal(spamVerdict(true), 'SPAM');
    assert.equal(spamVerdict('hold'), 'PENDING');
    assert.equal(spamVerdict({ verdict: 'ham' }), 'APPROVED');
    assert.equal(spamVerdict(null), null);
    assert.equal(spamVerdict('banana'), null);
  });

  const base = { body: 'hello', authenticated: false, moderation: true };
  it('disallowed beats plugin approve, trusted beats disallowed', () => {
    assert.equal(
      initialCommentStatus({ ...base, disallowed: true, pluginVerdict: 'APPROVED' }),
      'SPAM',
    );
    assert.equal(
      initialCommentStatus({ ...base, disallowed: true, trusted: true }),
      'APPROVED',
    );
  });
  it('plugin spam/hold beat history, plugin approve beats word list', () => {
    assert.equal(
      initialCommentStatus({ ...base, previouslyApproved: true, pluginVerdict: 'SPAM' }),
      'SPAM',
    );
    assert.equal(
      initialCommentStatus({ ...base, previouslyApproved: true, pluginVerdict: 'PENDING' }),
      'PENDING',
    );
    assert.equal(
      initialCommentStatus({ ...base, moderationWord: true, pluginVerdict: 'APPROVED' }),
      'APPROVED',
    );
    assert.equal(initialCommentStatus({ ...base, moderationWord: true }), 'PENDING');
  });
});

describe('avatar helpers', () => {
  it('initials and rating gate', () => {
    assert.equal(avatarInitials('Foisal Islam'), 'FI');
    assert.equal(avatarInitials('madonna'), 'M');
    assert.equal(avatarInitials(''), '?');
    assert.equal(avatarAllowed('g', 'g'), true);
    assert.equal(avatarAllowed('r', 'pg'), false);
    assert.equal(avatarAllowed('pg', 'x'), true);
    assert.equal(avatarAllowed('nonsense', 'g'), true);
  });
  it('depth clamp', () => {
    assert.equal(commentMaxDepth(3), 3);
    assert.equal(commentMaxDepth(99), 10);
    assert.equal(commentMaxDepth(0), 5);
    assert.equal(commentMaxDepth('x'), 5);
  });
});

describe('profile policy', () => {
  it('author slugs', () => {
    assert.equal(authorSlugBase('Foisal Islam!'), 'foisal-islam');
    assert.equal(authorSlugBase('!!!'), 'author');
    assert.equal(uniqueAuthorSlug('foisal', new Set(['foisal', 'foisal-2'])), 'foisal-3');
    assert.equal(uniqueAuthorSlug('new', new Set()), 'new');
  });
  it('website validation rejects script schemes', () => {
    assert.equal(normalizeWebsite('https://example.com/about'), 'https://example.com/about');
    assert.equal(normalizeWebsite('javascript:alert(1)'), null);
    assert.equal(normalizeWebsite('//example.com'), null);
    assert.equal(normalizeWebsite(''), null);
    assert.equal(normalizeWebsite('not a url'), null);
  });
  it('display name precedence', () => {
    assert.equal(publicDisplayName({ displayName: 'Foisal', nickname: 'f', name: 'F I' }), 'Foisal');
    assert.equal(publicDisplayName({ nickname: 'f', name: 'F I' }), 'f');
    assert.equal(publicDisplayName({ name: 'F I' }), 'F I');
  });
});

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

function fakeHooks(verdict: unknown = null) {
  const actions: { name: string; payload: unknown }[] = [];
  return {
    actions,
    hooks: {
      applyFilters: async (name: string, value: unknown) =>
        name === 'comment.spam_check' ? verdict : value,
      doAction: async (name: string, payload: unknown) => {
        actions.push({ name, payload });
      },
    },
  };
}

function commentService(options: {
  settings?: Record<string, unknown>;
  verdict?: unknown;
  publishedAt?: Date;
  mail?: { send: (...args: unknown[]) => Promise<unknown> };
  extraHandlers?: [string, (sql: string, params: unknown[]) => unknown][];
}) {
  const settings = options.settings ?? {};
  const { db, calls } = fakeDb([
    ['FROM contents WHERE id = $1', () => ({
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      commentStatus: 'open',
      publishedAt: options.publishedAt ?? new Date(),
      createdAt: new Date(),
    })],
    ['site_options', () =>
      Object.entries(settings).map(([key, value]) => ({ key, value }))],
    ['status = \'APPROVED\' AND content."siteId"', () => null],
    ['count(*) FILTER', () => ({ count: 0, duplicates: 0 })],
    ['INSERT INTO comments', (_sql, params) => ({
      id: 'c1',
      contentId: params[1],
      body: params[5],
      status: params[6],
      parentId: params[7],
    })],
    ...(options.extraHandlers ?? []),
  ]);
  const { hooks, actions } = fakeHooks(options.verdict ?? null);
  const service = new CommentsService(
    db as never,
    hooks as never,
    options.mail as never,
  );
  return { service, calls, actions };
}

describe('CommentsService.create discussion depth', () => {
  const guest = { contentId: 'p1', body: 'nice post', guestName: 'Ada', guestEmail: 'ada@example.com' };

  it('disallowed word stores as SPAM, moderation word as PENDING', async () => {
    const spam = commentService({ settings: { commentDisallowedWords: 'casino' } });
    const held = await spam.service.create({ ...guest, body: 'my casino' });
    assert.equal((held as { status: string }).status, 'SPAM');

    const mod = commentService({ settings: { commentModerationWords: 'casino', commentModeration: false } });
    const pending = await mod.service.create({ ...guest, body: 'my casino' });
    assert.equal((pending as { status: string }).status, 'PENDING');
  });

  it('plugin spam verdict is honoured and payload carries no guest email', async () => {
    let seen: Record<string, unknown> | null = null;
    const { db } = fakeDb([
      ['FROM contents WHERE id = $1', () => ({
        status: 'PUBLISHED', visibility: 'PUBLIC', commentStatus: 'open',
        publishedAt: new Date(), createdAt: new Date(),
      })],
      ['site_options', () => []],
      ['APPROVED', () => null],
      ['count(*) FILTER', () => ({ count: 0, duplicates: 0 })],
      ['INSERT INTO comments', (_s, params) => ({ id: 'c1', status: params[6] })],
    ]);
    const hooks = {
      applyFilters: async (name: string, value: unknown, ctx?: unknown) => {
        if (name === 'comment.spam_check') {
          seen = ctx as Record<string, unknown>;
          return 'spam';
        }
        return value;
      },
      doAction: async () => undefined,
    };
    const service = new CommentsService(db as never, hooks as never);
    const created = await service.create(guest);
    assert.equal((created as { status: string }).status, 'SPAM');
    assert.equal(seen && 'guestEmail' in seen, false);
    assert.equal(seen && 'authorIp' in seen, false);
  });

  it('closes comments on old posts and can require guest email', async () => {
    const old = commentService({
      settings: { commentCloseAfterDays: 14 },
      publishedAt: new Date(Date.now() - 30 * 86_400_000),
    });
    await assert.rejects(() => old.service.create(guest), /closed on older posts/);

    const strict = commentService({ settings: { commentRequireNameEmail: true } });
    await assert.rejects(
      () => strict.service.create({ contentId: 'p1', body: 'hi', guestName: 'Ada' }),
      /Email is required/,
    );
  });
});

describe('CommentsService.findForContent avatars + pagination', () => {
  function listService(settings: Record<string, unknown>) {
    const rows = [1, 2, 3].map((n) => ({
      id: `c${n}`,
      contentId: 'p1',
      authorId: `u${n}`,
      guestName: null,
      body: `body ${n}`,
      status: 'APPROVED',
      parentId: null,
      createdAt: new Date(2026, 0, n),
      author: {
        id: `u${n}`,
        name: `User ${n}`,
        slug: `user-${n}`,
        avatarUrl: `/uploads/a${n}.png`,
        avatarRating: n === 2 ? 'r' : 'g',
      },
    }));
    const { db } = fakeDb([
      ['site_options', () => Object.entries(settings).map(([key, value]) => ({ key, value }))],
      ['FROM comments c', () => rows],
    ]);
    const { hooks } = fakeHooks();
    return new CommentsService(db as never, hooks as never);
  }

  it('hides over-rating avatars and adds initials', async () => {
    const service = listService({ commentAvatarMaxRating: 'g' });
    const result = (await service.findForContent('p1')) as {
      avatar: { url: string | null; initials: string } | null;
    }[];
    assert.equal(result[0].avatar?.url, '/uploads/a1.png');
    assert.equal(result[1].avatar?.url, null);
    assert.equal(result[1].avatar?.initials, 'U2');
  });

  it('paginates roots and honours desc order', async () => {
    const service = listService({ commentPageSize: 2, commentOrder: 'desc' });
    const page = (await service.findForContent('p1')) as {
      items: { id: string }[];
      total: number;
      totalPages: number;
    };
    assert.deepEqual(page.items.map((row) => row.id), ['c3', 'c2']);
    assert.equal(page.total, 3);
    assert.equal(page.totalPages, 2);
  });
});

describe('reply notification', () => {
  it('emails the opted-in parent once', async () => {
    const sent: unknown[][] = [];
    const mail = {
      send: async (...args: unknown[]) => {
        sent.push(args);
        return { id: 'm1', status: 'SENT' };
      },
    };
    const { db } = fakeDb([
      ['parent."notifyReply"', () => ({
        parentEmail: 'ada@example.com',
        parentAuthorId: null,
        replyAuthorId: 'u2',
        replyGuestEmail: null,
        title: 'Hello',
        slug: 'hello',
        body: 'thanks!',
      })],
      ['UPDATE comments SET "replyNotifiedAt"', () => ({ id: 'c2' })],
    ]);
    const { hooks } = fakeHooks();
    const service = new CommentsService(db as never, hooks as never, mail as never);
    assert.deepEqual(await service.notifyParentOfReply('c2'), { sent: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], 'ada@example.com');
  });
});

describe('UsersService bulk + author archive guards', () => {
  it('bulk collects per-user failures instead of aborting', async () => {
    const { db } = fakeDb([]);
    const caps = { allows: async () => true };
    const audit = { record: async () => undefined };
    const service = new UsersService(db as never, caps as never, audit as never, {} as never);
    const result = await service.bulk('admin-1', {
      ids: ['admin-1'],
      action: 'delete',
    });
    assert.equal(result.succeeded, 0);
    assert.match(result.results[0].error ?? '', /your own account/);
  });

  it('author archive hides authors without published posts', async () => {
    const { db } = fakeDb([['FROM users u', () => null]]);
    const service = new UsersService(
      db as never,
      { allows: async () => false } as never,
      { record: async () => undefined } as never,
      {} as never,
    );
    await assert.rejects(() => service.authorArchive('nobody'), /Author not found/);
  });
});
