import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SiteEditorService,
  isTemplateName,
  starterTemplateBlocks,
  starterTemplateHtml,
} from '../src/extensions/site-editor.service';
import { buildContentQuery } from '../src/content/content-query';
import { pageListHtml } from '../src/dynamic-blocks/dynamic-render';
import {
  normalizeCapabilityMap,
  normalizeRewriteBase,
} from '../src/modeling/modeling.service';

/** In-memory fake covering the SQL shapes SiteEditorService issues. */
function fakeDb() {
  const overrides = new Map<string, Record<string, unknown>>();
  const revisions: Record<string, unknown>[] = [];
  const key = (siteId: unknown, themeId: unknown, kind: unknown, name: unknown) =>
    [siteId, themeId, kind, name].join('|');
  const db = {
    overrides,
    revisions,
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM template_overrides') && sql.includes('kind, name, format')) {
        return [...overrides.values()].filter(
          (row) => row.siteId === params[0] && row.themeId === params[1],
        );
      }
      if (sql.includes('FROM template_override_revisions')) {
        return revisions
          .filter((row) => row.overrideId === params[0])
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .slice(0, 20);
      }
      if (sql.includes('DELETE FROM template_override_revisions')) {
        const keep = revisions
          .filter((row) => row.overrideId === params[0])
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .slice(0, 20);
        for (let i = revisions.length - 1; i >= 0; i -= 1) {
          if (revisions[i].overrideId === params[0] && !keep.includes(revisions[i])) {
            revisions.splice(i, 1);
          }
        }
        return [];
      }
      if (sql.includes('INSERT INTO template_override_revisions')) {
        revisions.push({
          id: params[0],
          overrideId: params[1],
          format: params[2],
          html: params[3],
          blocks: params[4] ? JSON.parse(String(params[4])) : null,
          authorId: params[5],
          createdAt: new Date(Date.now() + revisions.length).toISOString(),
        });
        return [];
      }
      if (sql.includes('INSERT INTO template_overrides')) {
        const row = {
          id: params[0],
          siteId: params[1],
          themeId: params[2],
          kind: params[3],
          name: params[4],
          format: params[5],
          html: params[6],
          blocks: params[7] ? JSON.parse(String(params[7])) : null,
          updatedBy: params[8],
          updatedAt: new Date().toISOString(),
        };
        overrides.set(key(row.siteId, row.themeId, row.kind, row.name), row);
        return [];
      }
      if (sql.includes('DELETE FROM template_overrides')) {
        overrides.delete(key(params[0], params[1], params[2], params[3]));
        return [];
      }
      if (sql.includes('FROM template_overrides')) {
        return [...overrides.values()].filter(
          (row) => row.siteId === params[0] && row.themeId === params[1],
        );
      }
      return [];
    },
    async one(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM settings')) return { value: 'harbor' };
      if (sql.includes('FROM site_options')) return null;
      if (sql.includes('FROM template_overrides')) {
        return (
          [...overrides.values()].find(
            (row) =>
              row.siteId === params[0] &&
              row.themeId === params[1] &&
              row.kind === params[2] &&
              row.name === params[3],
          ) ?? null
        );
      }
      if (sql.includes('FROM template_override_revisions')) {
        return revisions.find((row) => row.id === params[0]) ?? null;
      }
      return null;
    },
    async tx<T>(fn: (client: unknown) => Promise<T>): Promise<T> {
      return fn({
        query: (sql: string, params?: unknown[]) => db.query(sql, params),
      });
    },
  };
  return db;
}

function fakeThemes(engine = 'template-v1') {
  return {
    resolved(id: string) {
      if (id !== 'harbor') throw new Error('not installed');
      return {
        id: 'harbor',
        name: 'Harbor',
        engine,
        templates: ['layout', 'index', 'single', 'page', 'archive'],
      };
    },
    list() {
      return [{ id: 'harbor', name: 'Harbor', engine }];
    },
    readThemeTemplateFile(_id: string, name: string) {
      if (name === 'index') return '<h1>Theme home</h1>';
      if (name === 'header') return '<header>Theme header</header>';
      throw new Error('Template not found');
    },
  };
}

function service(engine = 'template-v1') {
  const db = fakeDb();
  const svc = new SiteEditorService(
    db as never,
    fakeThemes(engine) as never,
    {
      async expand(blocks: unknown[]) {
        return blocks.map((block) => ({
          id: 'expanded',
          type: 'html',
          props: { html: '<p>expanded</p>' },
          content: [],
          children: [],
          source: block,
        }));
      },
    } as never,
  );
  return { db, svc };
}

describe('site editor templates (parity P8)', () => {
  it('validates template names and builds starters', () => {
    assert.equal(isTemplateName('404'), true);
    assert.equal(isTemplateName('archive-book'), true);
    assert.equal(isTemplateName('../etc'), false);
    assert.equal(isTemplateName('Header'), false);
    assert.match(starterTemplateHtml('part', 'header'), /\{\{site\.title\}\}/);
    assert.match(starterTemplateHtml('template', 'layout'), /\{\{> header\}\}/);
    assert.match(starterTemplateHtml('template', 'archive'), /\{\{#posts\}\}/);
    const blocks = starterTemplateBlocks('template', 'single') as { type: string }[];
    assert.deepEqual(blocks.map((block) => block.type), ['postTitle', 'postContent']);
  });

  it('lists canonical templates and parts with override flags', async () => {
    const { svc } = service();
    const list = await svc.list();
    assert.equal(list.theme.id, 'harbor');
    assert.equal(list.format, 'html');
    const names = list.templates.map((entry) => entry.name);
    for (const expected of ['home', 'index', 'single', 'page', 'archive', 'category', 'tag', 'author', 'date', 'search', '404']) {
      assert.ok(names.includes(expected), expected);
    }
    assert.deepEqual(list.parts.map((entry) => entry.name), ['header', 'footer', 'sidebar']);
    assert.equal(list.templates.find((entry) => entry.name === 'index')?.declared, true);
    assert.equal(list.templates.find((entry) => entry.name === '404')?.declared, false);
  });

  it('saves, revises, restores and reverts an HTML override', async () => {
    const { svc } = service();
    const before = await svc.get(undefined, 'template', 'index');
    assert.equal(before.origin, 'theme');
    assert.match(before.html, /Theme home/);

    const saved = await svc.save(undefined, 'template', 'index', {
      html: '<h1>Custom home</h1>{{#posts}}<p>{{title}}</p>{{/posts}}',
    }, 'u1');
    assert.equal(saved.origin, 'override');
    assert.match(saved.html, /Custom home/);

    const second = await svc.save(undefined, 'template', 'index', {
      html: '<h1>Second version</h1>',
    }, 'u1');
    assert.equal(second.revisions.length, 1);

    const restored = await svc.restoreRevision(
      undefined,
      'template',
      'index',
      second.revisions[0].id,
      'u1',
    );
    assert.match(restored.html, /Custom home/);

    const reverted = await svc.revert(undefined, 'template', 'index');
    assert.equal(reverted.origin, 'theme');
    assert.match(reverted.html, /Theme home/);
  });

  it('rejects active content instead of silently stripping it', async () => {
    const { svc } = service();
    await assert.rejects(
      svc.save(undefined, 'template', 'index', { html: '<script>alert(1)</script>' }, 'u1'),
      /active content/,
    );
    await assert.rejects(
      svc.save(undefined, 'part', 'header', { html: '<a href="#" onclick="x()">x</a>' }, 'u1'),
      /active content/,
    );
    await assert.rejects(
      svc.save(undefined, 'template', '../secret', { html: '<p>x</p>' }, 'u1'),
      /Invalid template name/,
    );
  });

  it('block overrides for runtime themes expand dynamic blocks when resolved', async () => {
    const { svc } = service('runtime-v1');
    const list = await svc.list();
    assert.equal(list.format, 'blocks');
    await svc.save(undefined, 'part', 'header', {
      blocks: [{ id: 'b1', type: 'siteTitle', props: {}, content: [], children: [] }],
    }, 'u1');
    const resolved = await svc.resolved('harbor');
    assert.equal(resolved.parts.header.format, 'blocks');
    const blocks = resolved.parts.header.blocks as { type: string }[];
    assert.equal(blocks[0].type, 'html');
    const unknown = await svc.resolved('nope');
    assert.deepEqual(unknown.templates, {});
  });
});

describe('page hierarchy query + page list (parity P8)', () => {
  it('filters by parent and sorts by menu order', () => {
    const top = buildContentQuery({ type: 'PAGE', parentId: '0', orderBy: 'menu_order' });
    assert.match(top.where, /"parentId" IS NULL/);
    assert.match(top.order, /"menuOrder" ASC/);
    const child = buildContentQuery({ type: 'PAGE', parentId: 'page1' });
    assert.match(child.where, /"parentId" = \$2/);
    assert.deepEqual(child.params, ['PAGE', 'page1']);
    assert.throws(() => buildContentQuery({ parentId: '../x' }), /Invalid parent/);
  });

  it('nests page list by parent in menu order', () => {
    const html = pageListHtml(
      [
        { id: 'b', title: 'Beta', slug: 'beta', excerpt: null, coverImage: null, publishedAt: null, authorName: null, parentId: null, menuOrder: 2 },
        { id: 'a', title: 'Alpha', slug: 'alpha', excerpt: null, coverImage: null, publishedAt: null, authorName: null, parentId: null, menuOrder: 1 },
        { id: 'c', title: 'Child', slug: 'child', excerpt: null, coverImage: null, publishedAt: null, authorName: null, parentId: 'a', menuOrder: 0 },
      ],
      undefined,
    );
    assert.ok(html.indexOf('Alpha') < html.indexOf('Child'));
    assert.ok(html.indexOf('Child') < html.indexOf('Beta'));
    assert.match(html, /Alpha<\/a><ul/);
  });
});

describe('CPT capabilities + rewrite base (parity P8)', () => {
  it('normalizes capability maps, dropping junk', () => {
    assert.deepEqual(
      normalizeCapabilityMap({ edit: 'edit_books', publish: 'publish_books', bogus: 'x', delete: 'Bad Cap' }),
      { edit: 'edit_books', publish: 'publish_books' },
    );
    assert.deepEqual(normalizeCapabilityMap('nope'), {});
  });

  it('validates rewrite bases', () => {
    assert.equal(normalizeRewriteBase('/books/'), 'books');
    assert.equal(normalizeRewriteBase(''), null);
    assert.equal(normalizeRewriteBase(undefined), null);
    assert.throws(() => normalizeRewriteBase('admin'), /reserved/);
    assert.throws(() => normalizeRewriteBase('Bad Base'), /lowercase slug/);
  });
});
