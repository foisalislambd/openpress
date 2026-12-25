import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DbService } from '../db/db.service';
import { isUniqueViolation } from '../db/errors';
import { newId } from '../db/ids';
import { currentSiteId } from '../sites/site-context';
import { findUniqueSlug } from '../db/slug';
import { metaValueTooLarge } from '../content/meta-policy';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';

type TermRow = {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  parentId?: string | null;
  createdAt: Date;
  contentCount: number;
};

function presentTerm(row: TermRow) {
  const { contentCount, ...term } = row;
  return { ...term, _count: { contents: contentCount } };
}

@Injectable()
export class TaxonomyService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  async categories() {
    const rows = await this.db.query<TermRow>(
      `SELECT c.id, c.name, c.slug, c.description, c."parentId", c."createdAt",
              (SELECT count(*)::int FROM "_ContentCategories" cc
                 JOIN contents post ON post.id = cc."B"
                WHERE cc."A" = c.id AND post."siteId" = c."siteId"
                  AND post.status = 'PUBLISHED' AND post.visibility = 'PUBLIC') AS "contentCount"
       FROM categories c
       WHERE c."siteId" = $1
       ORDER BY c.name ASC
       LIMIT 1000`,
      [currentSiteId()],
    );
    return rows.map(presentTerm);
  }

  async createCategory(name: string, description?: string, parentId?: string) {
    name = String(await this.hooks.applyFilters('term.name', name, { taxonomy: 'category' }) ?? name).trim().slice(0, 120);
    if (!name) throw new BadRequestException('Name is required');
    description = description?.slice(0, 1000);
    if (parentId) {
      const parent = await this.db.one<{ id: string }>(
        'SELECT id FROM categories WHERE id = $1 AND "siteId" = $2',
        [parentId, currentSiteId()],
      );
      if (!parent) throw new BadRequestException('Parent category was not found');
    }
    try {
      const created = await this.db.one(
        `INSERT INTO categories (id, name, slug, description, "parentId", "siteId")
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, slug, description, "parentId", "createdAt"`,
        [
          newId(),
          name,
          await this.uniqueSlug('category', name),
          description ?? null,
          parentId || null,
          currentSiteId(),
        ],
      );
      await this.hooks.doAction('term.created', { taxonomy: 'category', term: created });
      return created;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A category with this slug already exists');
      }
      throw error;
    }
  }

  async updateCategory(
    id: string,
    input: { name?: string; slug?: string; description?: string; parentId?: string | null },
  ) {
    if (input.parentId && input.parentId === id) {
      throw new BadRequestException('A category cannot be its own parent');
    }
    if (input.parentId) await this.assertNoCategoryCycle(id, input.parentId);
    if (input.name !== undefined) input.name = input.name.trim().slice(0, 120);
    if (input.description !== undefined) input.description = input.description?.slice(0, 1000);
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.name !== undefined) add('name', input.name);
    // Renaming must not silently change the slug (breaks links); only an
    // explicit slug change does.
    if (input.slug !== undefined) {
      add('slug', await this.uniqueSlug('category', input.slug || 'term', id));
    }
    if (input.description !== undefined) add('description', input.description);
    if (input.parentId !== undefined) add('"parentId"', input.parentId || null);
    if (sets.length === 0) {
      const current = await this.db.one(
        `SELECT id, name, slug, description, "parentId", "createdAt"
         FROM categories WHERE id = $1 AND "siteId" = $2`,
        [id, currentSiteId()],
      );
      if (!current) throw new NotFoundException('Category not found');
      return current;
    }
    params.push(id, currentSiteId());
    try {
      const row = await this.db.one(
        `UPDATE categories SET ${sets.join(', ')}
         WHERE id = $${params.length - 1} AND "siteId" = $${params.length}
         RETURNING id, name, slug, description, "parentId", "createdAt"`,
        params,
      );
      if (!row) throw new NotFoundException('Category not found');
      await this.hooks.doAction('term.updated', { taxonomy: 'category', term: row });
      return row;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A category with this slug already exists');
      }
      throw error;
    }
  }

  async removeCategory(id: string) {
    const row = await this.db.one<{ id: string }>(
      'DELETE FROM categories WHERE id = $1 AND "siteId" = $2 RETURNING id',
      [id, currentSiteId()],
    );
    if (!row) throw new NotFoundException('Category not found');
    await this.hooks.doAction('term.deleted', { taxonomy: 'category', id });
    return row;
  }

  async tags() {
    const rows = await this.db.query<TermRow>(
      `SELECT t.id, t.name, t.slug, t."createdAt",
              (SELECT count(*)::int FROM "_ContentTags" ct
                 JOIN contents post ON post.id = ct."A"
                WHERE ct."B" = t.id AND post."siteId" = t."siteId"
                  AND post.status = 'PUBLISHED' AND post.visibility = 'PUBLIC') AS "contentCount"
       FROM tags t
       WHERE t."siteId" = $1
       ORDER BY t.name ASC
       LIMIT 1000`,
      [currentSiteId()],
    );
    return rows.map(presentTerm);
  }

  async createTag(name: string) {
    name = String(await this.hooks.applyFilters('term.name', name, { taxonomy: 'tag' }) ?? name).trim().slice(0, 120);
    if (!name) throw new BadRequestException('Name is required');
    try {
      const created = await this.db.one(
        `INSERT INTO tags (id, name, slug, "siteId")
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, slug, "createdAt"`,
        [newId(), name, await this.uniqueSlug('tag', name), currentSiteId()],
      );
      await this.hooks.doAction('term.created', { taxonomy: 'tag', term: created });
      return created;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A tag with this slug already exists');
      }
      throw error;
    }
  }

  async updateTag(id: string, name?: string, slug?: string) {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (name !== undefined) add('name', name.trim().slice(0, 120));
    if (slug !== undefined) {
      add('slug', await this.uniqueSlug('tag', slug || 'term', id));
    }
    if (sets.length === 0) throw new BadRequestException('Nothing to update');
    params.push(id, currentSiteId());
    try {
      const row = await this.db.one(
        `UPDATE tags SET ${sets.join(', ')}
         WHERE id = $${params.length - 1} AND "siteId" = $${params.length}
         RETURNING id, name, slug, "createdAt"`,
        params,
      );
      if (!row) throw new NotFoundException('Tag not found');
      await this.hooks.doAction('term.updated', { taxonomy: 'tag', term: row });
      return row;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('A tag with this slug already exists');
      throw error;
    }
  }

  async removeTag(id: string) {
    const row = await this.db.one<{ id: string }>(
      'DELETE FROM tags WHERE id = $1 AND "siteId" = $2 RETURNING id',
      [id, currentSiteId()],
    );
    if (!row) throw new NotFoundException('Tag not found');
    await this.hooks.doAction('term.deleted', { taxonomy: 'tag', id });
    return row;
  }

  async listTermMeta(kind: 'category' | 'tag' | 'term', termId: string) {
    await this.assertTermOnSite(kind, termId);
    return this.db.query(
      `SELECT "metaKey", "metaValue" FROM term_meta WHERE "termKind" = $1 AND "termId" = $2 ORDER BY "metaKey" LIMIT 200`,
      [kind, termId],
    );
  }

  private async assertTermOnSite(kind: 'category' | 'tag' | 'term', termId: string) {
    const table = kind === 'category' ? 'categories' : kind === 'tag' ? 'tags' : 'terms';
    const row = await this.db.one(`SELECT id FROM ${table} WHERE id = $1 AND "siteId" = $2`, [
      termId,
      currentSiteId(),
    ]);
    if (!row) throw new NotFoundException('Term not found');
  }

  private async assertNoCategoryCycle(id: string, parentId: string) {
    let cursor: string | null = parentId;
    const seen = new Set<string>([id]);
    for (let depth = 0; cursor && depth < 100; depth += 1) {
      if (seen.has(cursor)) throw new BadRequestException('Categories cannot contain a cycle');
      seen.add(cursor);
      const row: { parentId: string | null } | null = await this.db.one(
        'SELECT "parentId" FROM categories WHERE id = $1 AND "siteId" = $2',
        [cursor, currentSiteId()],
      );
      if (!row) throw new BadRequestException('Parent category was not found');
      cursor = row.parentId;
    }
    if (cursor) throw new BadRequestException('Categories cannot contain a cycle');
  }

  async upsertTermMeta(kind: 'category' | 'tag' | 'term', termId: string, key: string, value: unknown) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) throw new BadRequestException('Invalid meta key');
    if (metaValueTooLarge(value)) throw new BadRequestException('Meta value is too large');
    await this.assertTermOnSite(kind, termId);
    await this.db.query(
      `INSERT INTO term_meta (id, "termKind", "termId", "metaKey", "metaValue")
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT ("termKind", "termId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
      [newId(), kind, termId, key, JSON.stringify(value ?? null)],
    );
    return { key, value };
  }

  async deleteTermMeta(kind: 'category' | 'tag' | 'term', termId: string, key: string) {
    await this.assertTermOnSite(kind, termId);
    const row = await this.db.one(
      `DELETE FROM term_meta WHERE "termKind" = $1 AND "termId" = $2 AND "metaKey" = $3 RETURNING id`,
      [kind, termId, key],
    );
    if (!row) throw new NotFoundException('Meta not found');
    return { deleted: true };
  }

  private async uniqueSlug(kind: 'category' | 'tag', name: string, exceptId?: string) {
    const table = kind === 'category' ? 'categories' : 'tags';
    return findUniqueSlug(name, 'term', async (slug) => {
      const clash = await this.db.one<{ id: string }>(
        `SELECT id FROM ${table} WHERE slug = $1 AND "siteId" = $2 AND ($3::text IS NULL OR id <> $3)`,
        [slug, currentSiteId(), exceptId ?? null],
      );
      return Boolean(clash);
    });
  }
}
