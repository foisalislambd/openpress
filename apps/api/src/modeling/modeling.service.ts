import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { newId } from '../db/ids';
import { isFieldType, isMachineSlug } from '../cms/publishing';
import { validateBlocks } from '../blocks/block-document';
import { BLOCK_STYLE_KEYS } from '../blocks/block-styles';
import { currentSiteId } from '../sites/site-context';
import { findUniqueSlug } from '../db/slug';
import { isUniqueViolation } from '../db/errors';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';

/**
 * List filters (terms.list, content.terms) may only reorder/subset the
 * original terms: returned entries are intersected by id against the
 * originals (which are what gets returned), so a plugin cannot inject
 * terms from another site or mutate fields through the list. The result
 * is capped at the original length; non-array results are ignored.
 */
function subsetTermsById<T extends { id: string }>(filtered: unknown, original: T[]): T[] {
  if (!Array.isArray(filtered)) return original;
  const byId = new Map(original.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of filtered.slice(0, original.length)) {
    const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
    if (typeof id !== 'string' || seen.has(id)) continue;
    const match = byId.get(id);
    if (!match) continue;
    seen.add(id);
    out.push(match);
  }
  return out;
}

/** Filtered term links must stay a site path or an http(s) URL. */
function safeTermUrl(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000 || trimmed.includes('\\')) return fallback;
  if (/[\u0000-\u0020\u007f]/.test(trimmed)) return fallback;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('..')) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString();
  } catch {
    return fallback;
  }
  return fallback;
}

function filteredText(value: unknown, fallback: string, cap: number): string {
  return typeof value === 'string' ? value.slice(0, cap) : fallback;
}

const RESERVED_TYPES = ['post', 'page', 'attachment', 'revision', 'nav_menu_item'];
const RESERVED_TAXONOMIES = ['category', 'post_tag'];

export function normalizePatternCategory(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 80) : '';
}

/** Keywords arrive as a string array or a comma-separated string. */
export function normalizePatternKeywords(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const keyword = item.trim().slice(0, 60);
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    keywords.push(keyword);
    if (keywords.length >= 20) break;
  }
  return keywords;
}

/**
 * Per-instance overrides for a synced pattern reference, stored as a
 * JSON string in props.overrides: { [blockId]: { text?, props? } }.
 * Only the text and an allowlist of props may be overridden — never
 * html, patternId, or plugin block names — and the cloned pattern
 * blocks are copied before anything is applied, so the stored
 * pattern is never mutated.
 */
const OVERRIDABLE_PROPS = new Set<string>([
  'align', 'anchor', 'className', 'level', 'url', 'href', 'src', 'alt',
  'caption', 'label', 'text', 'title', 'buttonText', 'placeholder',
  ...BLOCK_STYLE_KEYS,
]);

type PatternOverride = { text?: string; props?: Record<string, string | number | boolean> };

export function parsePatternOverrides(raw: unknown): Map<string, PatternOverride> {
  const overrides = new Map<string, PatternOverride>();
  if (typeof raw !== 'string' || !raw || raw.length > 20_000) return overrides;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return overrides;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return overrides;
  for (const [blockId, value] of Object.entries(parsed as Record<string, unknown>).slice(0, 100)) {
    if (!blockId || blockId.length > 80 || !value || typeof value !== 'object') continue;
    const record = value as { text?: unknown; props?: unknown };
    const override: PatternOverride = {};
    if (typeof record.text === 'string') override.text = record.text.slice(0, 5000);
    if (record.props && typeof record.props === 'object' && !Array.isArray(record.props)) {
      const props: Record<string, string | number | boolean> = {};
      for (const [key, propValue] of Object.entries(record.props as Record<string, unknown>)) {
        if (!OVERRIDABLE_PROPS.has(key)) continue;
        if (typeof propValue === 'string') props[key] = propValue.slice(0, 2000);
        else if (typeof propValue === 'boolean') props[key] = propValue;
        else if (typeof propValue === 'number' && Number.isFinite(propValue)) props[key] = propValue;
      }
      if (Object.keys(props).length) override.props = props;
    }
    if (override.text !== undefined || override.props) overrides.set(blockId, override);
  }
  return overrides;
}

export function applyPatternOverrides(blocks: unknown[], overrides: Map<string, PatternOverride>): unknown[] {
  if (overrides.size === 0) return blocks;
  const walk = (list: unknown[], depth: number): unknown[] => {
    if (depth > 12) return [];
    return list.map((block) => {
      if (!block || typeof block !== 'object') return block;
      const record = block as {
        id?: string;
        props?: Record<string, unknown>;
        content?: unknown;
        children?: unknown[];
      };
      const override = record.id ? overrides.get(record.id) : undefined;
      const children = Array.isArray(record.children) ? walk(record.children, depth + 1) : record.children;
      if (!override) return children === record.children ? block : { ...record, children };
      return {
        ...record,
        ...(override.props ? { props: { ...(record.props ?? {}), ...override.props } } : {}),
        ...(override.text !== undefined
          ? { content: [{ type: 'text', text: override.text, styles: {} }] }
          : {}),
        ...(children !== undefined ? { children } : {}),
      };
    });
  };
  return walk(blocks, 0);
}


const CAPABILITY_KEYS = ['edit', 'editOthers', 'publish', 'delete', 'deleteOthers', 'manageTerms'] as const;

/** Validate a per-type capability map; unknown keys/values are dropped. */
export function normalizeCapabilityMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const key of CAPABILITY_KEYS) {
    const cap = (value as Record<string, unknown>)[key];
    if (typeof cap === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(cap)) out[key] = cap;
  }
  return out;
}

/** Rewrite base slug (WP rewrite slug), or null for the default route. */
export function normalizeRewriteBase(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const base = value.trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  if (!base) return null;
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(base)) {
    throw new BadRequestException('Rewrite base must be a lowercase slug');
  }
  const reserved = new Set([
    'admin', 'api', 'author', 'category', 'date', 'search', 'tag',
    'taxonomy', 'archive', 'feed', 'wp-json', 'uploads',
  ]);
  if (reserved.has(base)) throw new BadRequestException('That rewrite base is reserved');
  return base;
}

@Injectable()
export class ModelingService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  listPostTypes() {
    return this.db.query(
      `SELECT slug, label, singular, description, public, hierarchical, "hasArchive", supports, builtin,
              capabilities, "rewriteBase", "createdAt"
       FROM post_types
       ORDER BY builtin DESC, label ASC LIMIT 200`,
    );
  }

  async createPostType(input: {
    slug: string;
    label: string;
    singular?: string;
    description?: string;
    public?: boolean;
    hierarchical?: boolean;
    hasArchive?: boolean;
    supports?: string[];
    capabilities?: Record<string, string>;
    rewriteBase?: string;
  }) {
    const slug = input.slug.trim().toLowerCase();
    if (!isMachineSlug(slug, RESERVED_TYPES)) {
      throw new BadRequestException('Post type slug must be lowercase and not a reserved name');
    }
    if (!input.label.trim()) throw new BadRequestException('Label is required');
    const row = await this.db.one(
      `INSERT INTO post_types (slug, label, singular, description, public, hierarchical, "hasArchive", supports, builtin, capabilities, "rewriteBase")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, false, $9::jsonb, $10)
       ON CONFLICT (slug) DO NOTHING
       RETURNING slug, label, singular, description, public, hierarchical, "hasArchive", supports, builtin, capabilities, "rewriteBase"`,
      [
        slug,
        input.label.trim(),
        (input.singular || input.label).trim(),
        input.description?.trim() || null,
        input.public !== false,
        Boolean(input.hierarchical),
        input.hasArchive !== false,
        JSON.stringify(input.supports ?? ['title', 'editor', 'excerpt', 'thumbnail']),
        JSON.stringify(normalizeCapabilityMap(input.capabilities)),
        normalizeRewriteBase(input.rewriteBase),
      ],
    );
    if (!row) throw new BadRequestException('That post type already exists');
    await this.hooks.doAction('post_type.registered', { slug, definition: row });
    return row;
  }

  async deletePostType(slug: string) {
    const row = await this.db.one<{ builtin: boolean }>(
      'SELECT builtin FROM post_types WHERE slug = $1',
      [slug],
    );
    if (!row) throw new NotFoundException('Post type not found');
    if (row.builtin) throw new BadRequestException('Built-in post types stay registered');
    const used = await this.db.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM contents WHERE "postType" = $1',
      [slug],
    );
    if ((used?.count ?? 0) > 0) {
      throw new BadRequestException('Move or delete content of this type first');
    }
    await this.db.query('DELETE FROM post_types WHERE slug = $1', [slug]);
    await this.hooks.doAction('post_type.deleted', { slug });
    return { slug };
  }

  listTaxonomies() {
    return this.db.query(
      `SELECT slug, label, singular, hierarchical, public, "postTypes", builtin,
              capabilities, "rewriteBase", "createdAt"
       FROM taxonomies
       ORDER BY builtin DESC, label ASC LIMIT 200`,
    );
  }

  async createTaxonomy(input: {
    slug: string;
    label: string;
    singular?: string;
    hierarchical?: boolean;
    public?: boolean;
    postTypes?: string[];
    capabilities?: Record<string, string>;
    rewriteBase?: string;
  }) {
    const slug = input.slug.trim().toLowerCase();
    if (!isMachineSlug(slug, RESERVED_TAXONOMIES)) {
      throw new BadRequestException('Taxonomy slug must be lowercase and not a reserved name');
    }
    const row = await this.db.one(
      `INSERT INTO taxonomies (slug, label, singular, hierarchical, public, "postTypes", builtin, capabilities, "rewriteBase")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, false, $7::jsonb, $8)
       ON CONFLICT (slug) DO NOTHING
       RETURNING slug, label, singular, hierarchical, public, "postTypes", builtin, capabilities, "rewriteBase"`,
      [
        slug,
        input.label.trim(),
        (input.singular || input.label).trim(),
        Boolean(input.hierarchical),
        input.public !== false,
        JSON.stringify(input.postTypes?.length ? input.postTypes : ['post']),
        JSON.stringify(normalizeCapabilityMap(input.capabilities)),
        normalizeRewriteBase(input.rewriteBase),
      ],
    );
    if (!row) throw new BadRequestException('That taxonomy already exists');
    await this.hooks.doAction('taxonomy.registered', { slug, definition: row });
    return row;
  }

  async deleteTaxonomy(slug: string) {
    const row = await this.db.one<{ builtin: boolean }>('SELECT builtin FROM taxonomies WHERE slug = $1', [slug]);
    if (!row) throw new NotFoundException('Taxonomy not found');
    if (row.builtin) throw new BadRequestException('Categories and tags stay registered');
    await this.db.query('DELETE FROM taxonomies WHERE slug = $1', [slug]);
    await this.hooks.doAction('taxonomy.deleted', { slug });
    return { slug };
  }

  async listTerms(taxonomy: string) {
    const rows = await this.db.query<{
      id: string; taxonomy: string; name: string; slug: string;
      description: string | null; parentId: string | null; createdAt: Date;
    }>(
      `SELECT id, taxonomy, name, slug, description, "parentId", "createdAt"
       FROM terms
       WHERE taxonomy = $1 AND "siteId" = $2
       ORDER BY name ASC
       LIMIT 1000`,
      [taxonomy, currentSiteId()],
    );
    const listed = subsetTermsById(
      await this.hooks.applyFilters('terms.list', structuredClone(rows), { taxonomy }),
      rows,
    );
    return Promise.all(listed.map((term) => this.presentTerm(term, taxonomy)));
  }

  /**
   * Term public data: term_link for `url`/`link`, archive_title for
   * `archiveTitle`, term_description + archive_description for
   * `archiveDescription`. Stored `description` stays unfiltered here so
   * admin editing round-trips the real value; the public archive filters
   * the description itself.
   */
  private async presentTerm<T extends { id: string; name: string; slug: string; description: string | null }>(
    term: T,
    taxonomy: string,
  ) {
    const baseUrl = `/taxonomy/${encodeURIComponent(taxonomy)}/${encodeURIComponent(term.slug)}`;
    const url = safeTermUrl(
      await this.hooks.applyFilters('term_link', baseUrl, { term, taxonomy }),
      baseUrl,
    );
    const archiveTitle =
      filteredText(
        await this.hooks.applyFilters('archive_title', term.name, { kind: taxonomy, object: term }),
        term.name,
        200,
      ).trim() || term.name;
    const description = filteredText(
      await this.hooks.applyFilters('term_description', term.description ?? '', { term, taxonomy }),
      term.description ?? '',
      5000,
    );
    const archiveDescription = filteredText(
      await this.hooks.applyFilters('archive_description', description, { kind: taxonomy, object: term }),
      description,
      5000,
    );
    return { ...term, url, link: url, archiveTitle, archiveDescription, filteredDescription: description };
  }

  async createTerm(taxonomy: string, input: { name: string; slug?: string; description?: string; parentId?: string }) {
    const tax = await this.db.one('SELECT slug, hierarchical FROM taxonomies WHERE slug = $1', [taxonomy]);
    if (!tax) throw new NotFoundException('Taxonomy not found');
    // term.name renames, then term.before_create may rename again or veto
    // creation by returning false (400).
    let name = input.name.trim().slice(0, 120);
    const named = await this.hooks.applyFilters('term.name', name, { taxonomy });
    if (typeof named === 'string') name = named;
    const verdict: unknown = await this.hooks.applyFilters('term.before_create', name, { name, taxonomy });
    if (verdict === false) throw new BadRequestException('Term creation was blocked by a plugin');
    if (typeof verdict === 'string') name = verdict;
    else if (verdict && typeof verdict === 'object' && typeof (verdict as { name?: unknown }).name === 'string') {
      name = (verdict as { name: string }).name;
    }
    name = name.trim().slice(0, 120);
    if (!name) throw new BadRequestException('Name is required');
    if (input.parentId) {
      const parent = await this.db.one(
        'SELECT id FROM terms WHERE id = $1 AND taxonomy = $2 AND "siteId" = $3',
        [input.parentId, taxonomy, currentSiteId()],
      );
      if (!parent) throw new BadRequestException('Parent term was not found');
    }
    const slug = await findUniqueSlug(input.slug || name, 'term', async (candidate) =>
      Boolean(
        await this.db.one('SELECT id FROM terms WHERE taxonomy = $1 AND slug = $2 AND "siteId" = $3', [
          taxonomy,
          candidate,
          currentSiteId(),
        ]),
      ),
    );
    try {
      const created = await this.db.one(
        `INSERT INTO terms (id, taxonomy, name, slug, description, "parentId", "siteId")
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, taxonomy, name, slug, description, "parentId"`,
        [newId(), taxonomy, name, slug, input.description?.trim().slice(0, 1000) || null, input.parentId || null, currentSiteId()],
      );
      await this.hooks.doAction('term.created', { taxonomy, term: created });
      return created;
    } catch (error) {
      if (isUniqueViolation(error)) throw new BadRequestException('A term with this slug already exists');
      throw error;
    }
  }

  async deleteTerm(id: string) {
    const row = await this.db.one('DELETE FROM terms WHERE id = $1 AND "siteId" = $2 RETURNING id', [
      id,
      currentSiteId(),
    ]);
    if (!row) throw new NotFoundException('Term not found');
    await this.hooks.doAction('term.deleted', { id });
    return row;
  }

  async termsForContent(contentId: string) {
    const rows = await this.db.query<{ id: string; taxonomy: string; name: string; slug: string }>(
      `SELECT t.id, t.taxonomy, t.name, t.slug
       FROM terms t
       JOIN content_terms ct ON ct."termId" = t.id
       WHERE ct."contentId" = $1 AND t."siteId" = $2
       ORDER BY t.taxonomy, t.name
       LIMIT 200`,
      [contentId, currentSiteId()],
    );
    return subsetTermsById(
      await this.hooks.applyFilters('content.terms', structuredClone(rows), { contentId }),
      rows,
    );
  }

  async replaceContentTerms(contentId: string, termIds: string[]) {
    await this.db.tx(async (sql) => {
      await this.replaceContentTermsInTx(sql, contentId, termIds);
    });
    return this.termsForContent(contentId);
  }

  /** Same replacement inside a caller's transaction (content create/update). */
  async replaceContentTermsInTx(
    sql: { query: DbService['query']; one: DbService['one'] },
    contentId: string,
    termIds: string[],
  ) {
    const ids = [...new Set(termIds.filter((id) => typeof id === 'string' && id))].slice(0, 100);
    if (ids.length !== new Set(termIds).size) throw new BadRequestException('Unknown term');
    await sql.query('DELETE FROM content_terms WHERE "contentId" = $1', [contentId]);
    if (ids.length === 0) {
      await this.hooks.doAction('content.terms_set', {
        contentId,
        termIds: [],
        taxonomy: null,
        taxonomies: [],
      });
      return;
    }
    const found = await sql.query<{ id: string; taxonomy: string }>(
      'SELECT id, taxonomy FROM terms WHERE id = ANY($1::text[]) AND "siteId" = $2',
      [ids, currentSiteId()],
    );
    if (found.length !== ids.length) throw new BadRequestException('Unknown term');
    await sql.query(
      `INSERT INTO content_terms ("contentId", "termId")
       SELECT $1, term_id FROM unnest($2::text[]) AS term_id`,
      [contentId, ids],
    );
    // set_object_terms equivalent. Terms may span taxonomies here (one
    // replacement call), so taxonomy is the single taxonomy or null and
    // taxonomies carries every distinct one. Fires inside the caller's
    // transaction, after the rows are written; handler failures are
    // logged by HooksService and never roll the save back.
    const taxonomies = [...new Set(found.map((term) => term.taxonomy))];
    await this.hooks.doAction('content.terms_set', {
      contentId,
      termIds: ids,
      taxonomy: taxonomies.length === 1 ? taxonomies[0] : null,
      taxonomies,
    });
  }

  listFieldGroups(postType?: string) {
    return this.db.query(
      `SELECT g.id, g.title, g."postTypes", g.position, g."createdAt",
              COALESCE(
                json_agg(
                  json_build_object(
                    'id', f.id,
                    'key', f."fieldKey",
                    'label', f.label,
                    'type', f."fieldType",
                    'settings', f.settings,
                    'sortOrder', f."sortOrder"
                  )
                  ORDER BY f."sortOrder", f.label
                ) FILTER (WHERE f.id IS NOT NULL),
                '[]'::json
              ) AS fields
       FROM field_groups g
       LEFT JOIN field_definitions f ON f."groupId" = g.id
       WHERE g."siteId" = $2 AND ($1::text IS NULL OR g."postTypes" ? $1)
       GROUP BY g.id
       ORDER BY g.title ASC LIMIT 200`,
      [postType ?? null, currentSiteId()],
    );
  }

  async createFieldGroup(input: { title: string; postTypes?: string[]; position?: string }) {
    if (!input.title.trim()) throw new BadRequestException('Title is required');
    return this.db.one(
      `INSERT INTO field_groups (id, title, "postTypes", position, "siteId")
       VALUES ($1, $2, $3::jsonb, $4, $5)
       RETURNING id, title, "postTypes", position`,
      [newId(), input.title.trim().slice(0, 120), JSON.stringify(input.postTypes ?? ['post']), input.position === 'side' ? 'side' : 'normal', currentSiteId()],
    );
  }

  async deleteFieldGroup(id: string) {
    const row = await this.db.one('DELETE FROM field_groups WHERE id = $1 AND "siteId" = $2 RETURNING id', [
      id,
      currentSiteId(),
    ]);
    if (!row) throw new NotFoundException('Field group not found');
    return row;
  }

  async addField(
    groupId: string,
    input: { key: string; label: string; type: string; settings?: Record<string, unknown> },
  ) {
    const group = await this.db.one('SELECT id FROM field_groups WHERE id = $1 AND "siteId" = $2', [groupId, currentSiteId()]);
    if (!group) throw new NotFoundException('Field group not found');
    if (!isFieldType(input.type)) throw new BadRequestException('Unsupported field type');
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(input.key)) {
      throw new BadRequestException('Field key must start with a letter');
    }
    return this.db.one(
      `INSERT INTO field_definitions (id, "groupId", "fieldKey", label, "fieldType", settings, "sortOrder")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, COALESCE((SELECT max("sortOrder") + 1 FROM field_definitions WHERE "groupId" = $2), 0))
       RETURNING id, "groupId", "fieldKey" AS key, label, "fieldType" AS type, settings`,
      [newId(), groupId, input.key, input.label.trim(), input.type, JSON.stringify(input.settings ?? {})],
    );
  }

  async deleteField(id: string) {
    const row = await this.db.one(
      `DELETE FROM field_definitions WHERE id = $1
         AND "groupId" IN (SELECT id FROM field_groups WHERE "siteId" = $2) RETURNING id`,
      [id, currentSiteId()],
    );
    if (!row) throw new NotFoundException('Field not found');
    return row;
  }

  listPatterns() {
    return this.db.query(
      `SELECT id, title, content, synced, category, keywords, "createdAt" FROM patterns WHERE "siteId" = $1 ORDER BY title ASC LIMIT 200`,
      [currentSiteId()],
    );
  }

  async getPattern(id: string) {
    return this.db.one<{
      id: string;
      title: string;
      content: unknown;
      synced: boolean;
      category: string;
      keywords: string[];
    }>(
      'SELECT id, title, content, synced, category, keywords FROM patterns WHERE id = $1 AND "siteId" = $2',
      [id, currentSiteId()],
    );
  }

  private validatedPatternContent(content: unknown[] | undefined) {
    const validated = validateBlocks(content ?? [], ['pattern']);
    if (!validated.ok) throw new BadRequestException(validated.errors[0] ?? 'Invalid pattern blocks');
    return validated.blocks;
  }

  async createPattern(input: {
    title: string;
    content?: unknown[];
    synced?: boolean;
    category?: string;
    keywords?: unknown;
  }) {
    if (!input.title.trim()) throw new BadRequestException('Title is required');
    const content = this.validatedPatternContent(input.content);
    return this.db.one(
      `INSERT INTO patterns (id, title, content, synced, category, keywords, "siteId")
       VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7)
       RETURNING id, title, content, synced, category, keywords, "createdAt"`,
      [
        newId(),
        input.title.trim().slice(0, 120),
        JSON.stringify(content),
        Boolean(input.synced),
        normalizePatternCategory(input.category),
        JSON.stringify(normalizePatternKeywords(input.keywords)),
        currentSiteId(),
      ],
    );
  }

  async updatePattern(
    id: string,
    input: { title?: string; content?: unknown[]; synced?: boolean; category?: string; keywords?: unknown },
  ) {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (input.title != null) {
      if (!input.title.trim()) throw new BadRequestException('Title is required');
      params.push(input.title.trim().slice(0, 120));
      sets.push(`title = $${params.length}`);
    }
    if (input.content != null) {
      params.push(JSON.stringify(this.validatedPatternContent(input.content)));
      sets.push(`content = $${params.length}::jsonb`);
    }
    if (input.synced != null) {
      params.push(input.synced);
      sets.push(`synced = $${params.length}`);
    }
    if (input.category != null) {
      params.push(normalizePatternCategory(input.category));
      sets.push(`category = $${params.length}`);
    }
    if (input.keywords != null) {
      params.push(JSON.stringify(normalizePatternKeywords(input.keywords)));
      sets.push(`keywords = $${params.length}::jsonb`);
    }
    if (sets.length === 0) throw new BadRequestException('Nothing to update');
    params.push(id, currentSiteId());
    const row = await this.db.one(
      `UPDATE patterns SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND "siteId" = $${params.length}
       RETURNING id, title, content, synced, category, keywords, "createdAt"`,
      params,
    );
    if (!row) throw new NotFoundException('Pattern not found');
    return row;
  }

  async deletePattern(id: string) {
    const row = await this.db.one('DELETE FROM patterns WHERE id = $1 AND "siteId" = $2 RETURNING id', [
      id,
      currentSiteId(),
    ]);
    if (!row) throw new NotFoundException('Pattern not found');
    return row;
  }

  async expandSyncedPatterns(blocks: unknown[]): Promise<unknown[]> {
    const MAX_EXPANDED_NODES = 2000;
    const MAX_PATTERN_DEPTH = 8;
    const MAX_PATTERNS = 100;
    // Collect pattern ids iteratively (nested refs included), depth-capped.
    const collect = (list: unknown[], into: Set<string>, depth: number) => {
      if (depth > 12) return;
      for (const block of list.slice(0, MAX_EXPANDED_NODES)) {
        if (!block || typeof block !== 'object') continue;
        const record = block as { type?: string; props?: { patternId?: string }; children?: unknown[] };
        if (record.type === 'pattern' && typeof record.props?.patternId === 'string') {
          into.add(record.props.patternId.slice(0, 64));
        }
        if (Array.isArray(record.children)) collect(record.children, into, depth + 1);
      }
    };
    const wanted = new Set<string>();
    collect(blocks, wanted, 0);
    if (wanted.size === 0) return blocks;
    const synced = new Map<string, unknown[]>();
    const fetched = new Set<string>();
    while (wanted.size > fetched.size && fetched.size < MAX_PATTERNS) {
      const batch = [...wanted].filter((id) => !fetched.has(id)).slice(0, MAX_PATTERNS - fetched.size);
      for (const id of batch) fetched.add(id);
      const rows = await this.db.query<{ id: string; content: unknown; synced: boolean }>(
        'SELECT id, content, synced FROM patterns WHERE id = ANY($1::text[]) AND "siteId" = $2',
        [batch, currentSiteId()],
      );
      for (const row of rows) {
        if (!row.synced || !Array.isArray(row.content)) continue;
        const validated = validateBlocks(row.content, ['pattern']);
        if (!validated.ok) continue;
        synced.set(row.id, validated.blocks);
        collect(validated.blocks, wanted, 0);
      }
    }
    let budget = MAX_EXPANDED_NODES;
    const replace = (list: unknown[], seen: Set<string>, depth: number): unknown[] => {
      const out: unknown[] = [];
      for (const block of list) {
        if (budget <= 0) break;
        if (!block || typeof block !== 'object') continue;
        const record = block as {
          type?: string;
          props?: { patternId?: string; overrides?: string };
          children?: unknown[];
        };
        const patternId = record.props?.patternId;
        if (record.type === 'pattern' && patternId && synced.has(patternId)) {
          if (seen.has(patternId) || depth >= MAX_PATTERN_DEPTH) continue;
          const next = new Set(seen);
          next.add(patternId);
          const cloned = replace(synced.get(patternId) ?? [], next, depth + 1);
          out.push(...applyPatternOverrides(cloned, parsePatternOverrides(record.props?.overrides)));
          continue;
        }
        budget -= 1;
        if (Array.isArray(record.children)) {
          out.push({ ...record, children: replace(record.children, seen, depth) });
        } else {
          out.push(block);
        }
      }
      return out;
    };
    const expanded = replace(blocks, new Set(), 0);
    const validated = validateBlocks(expanded);
    return validated.ok ? validated.blocks : [];
  }

  /**
   * Public custom-taxonomy term archive: published/public contents carrying
   * the term on the current site. Unknown/private taxonomy or term 404s.
   */
  /**
   * Public archive miss: request.not_found action, then the response
   * status passes through response.status (404, or 410 Gone only — a
   * plugin cannot turn a miss into a success or a server error).
   */
  private async notFoundArchive(taxonomy: string, termSlug: string, message: string): Promise<never> {
    const path = `/taxonomy/${taxonomy}/${termSlug}`;
    await this.hooks.doAction('request.not_found', { path, siteId: currentSiteId(), kind: 'taxonomy' });
    const filtered: unknown = await this.hooks.applyFilters('response.status', 404, {
      status: 404,
      path,
    });
    const status = filtered === 410 ? 410 : 404;
    if (status === 404) throw new NotFoundException(message);
    throw new HttpException(message, status);
  }

  async termArchive(taxonomy: string, termSlug: string, page = 1, perPage = 10) {
    const tax = await this.db.one<{
      slug: string; label: string; singular: string; public: boolean; rewriteBase: string | null;
    }>(
      'SELECT slug, label, singular, public, "rewriteBase" FROM taxonomies WHERE slug = $1',
      [taxonomy],
    );
    if (!tax || !tax.public) return this.notFoundArchive(taxonomy, termSlug, 'Taxonomy not found');
    const term = await this.db.one<{
      id: string; taxonomy: string; name: string; slug: string; description: string | null; parentId: string | null;
    }>(
      `SELECT id, taxonomy, name, slug, description, "parentId" FROM terms
       WHERE taxonomy = $1 AND slug = $2 AND "siteId" = $3`,
      [taxonomy, termSlug, currentSiteId()],
    );
    if (!term) return this.notFoundArchive(taxonomy, termSlug, 'Term not found');
    const safePage = Math.min(1000, Math.max(1, Math.trunc(page) || 1));
    const safePerPage = Math.min(100, Math.max(1, Math.trunc(perPage) || 10));
    const where = `c."siteId" = $1 AND c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC'
      AND (c."publishedAt" IS NULL OR c."publishedAt" <= now())
      AND EXISTS (SELECT 1 FROM content_terms ct WHERE ct."contentId" = c.id AND ct."termId" = $2)`;
    const [items, totalRow] = await Promise.all([
      this.db.query(
        `SELECT c.id, c.type, c.status, c.visibility, c.title, c.slug, c.excerpt, c.blocks,
                c."postType", c."coverImage", c."publishedAt", c."authorId", c."createdAt", c."updatedAt",
                json_build_object('id', u.id, 'name', u.name, 'avatarUrl', u."avatarUrl", 'slug', u.slug) AS author
         FROM contents c JOIN users u ON u.id = c."authorId"
         WHERE ${where}
         ORDER BY c."publishedAt" DESC NULLS LAST, c."createdAt" DESC
         LIMIT $3 OFFSET $4`,
        [currentSiteId(), term.id, safePerPage, (safePage - 1) * safePerPage],
      ),
      this.db.one<{ count: number }>(
        `SELECT count(*)::int AS count FROM contents c WHERE ${where}`,
        [currentSiteId(), term.id],
      ),
    ]);
    const total = totalRow?.count ?? 0;
    const presented = await this.presentTerm(term, taxonomy);
    return {
      taxonomy: tax,
      // Public archive: the description itself is term_description-filtered.
      term: { ...presented, description: presented.filteredDescription || null },
      archiveTitle: presented.archiveTitle,
      archiveDescription: presented.archiveDescription,
      posts: {
        items,
        total,
        page: safePage,
        perPage: safePerPage,
        totalPages: Math.max(1, Math.ceil(total / safePerPage)),
      },
      templates: [`taxonomy-${taxonomy}-${termSlug}`, `taxonomy-${taxonomy}`, 'archive', 'index'],
    };
  }
}
