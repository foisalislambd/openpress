import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { validateLocaleTag, validateTranslated } from '../hooks/h4c-hooks';
import { currentSiteId } from '../sites/site-context';
import { GettextEntry, translate } from './gettext';
import { compileJsonCatalog, compileMo, parsePo } from './po';

/**
 * i18n hooks (H4 slice C). The gettext lookup itself (`translate` in
 * gettext.ts) stays synchronous and hook-free; the async filters are
 * applied here, at the service/endpoint level:
 * - `locale.determine` then `locale` during locale resolution
 *   (results validated as locale tags, core value on garbage),
 * - `i18n.string` / `i18n.plural` on the translated result of
 *   `translate()` (validated string, core text on garbage),
 * - `i18n.textdomain_loaded` when a catalog is compiled or served.
 */
@Injectable()
export class I18nService {
  private readonly hooks: HooksService;

  constructor(
    private db: DbService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

  /**
   * Resolve the effective locale: explicit input, else the site
   * language setting, else 'en'; then the determine_locale and locale
   * filters, each validated against the previous value.
   */
  async resolveLocale(input: {
    locale?: string;
    userId?: string;
    siteId?: string;
  } = {}): Promise<string> {
    let core = input.locale ? validateLocaleTag(input.locale, 'en') : null;
    if (!core) {
      const row = await this.db
        .one<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', ['siteLanguage'])
        .catch(() => null);
      core = validateLocaleTag(typeof row?.value === 'string' ? row.value : 'en', 'en');
    }
    const siteId = input.siteId ?? currentSiteId();
    const determined = validateLocaleTag(
      await this.hooks.applyFilters('locale.determine', core, {
        locale: core,
        ...(input.userId ? { userId: input.userId } : {}),
        siteId,
      }),
      core,
    );
    return validateLocaleTag(
      await this.hooks.applyFilters('locale', determined, {
        locale: determined,
        ...(input.userId ? { userId: input.userId } : {}),
      }),
      determined,
    );
  }

  async catalog(locale?: string) {
    const resolved = locale ? await this.resolveLocale({ locale }) : null;
    const rows = await this.db.query(
      `SELECT locale, "stringKey" AS key, value
       FROM i18n_strings
       WHERE ($1::text IS NULL OR locale = $1)
       ORDER BY locale, "stringKey"
       LIMIT 5000`,
      [resolved],
    );
    if (resolved) {
      await this.hooks.doAction('i18n.textdomain_loaded', {
        domain: 'openpress',
        locale: resolved,
      });
    }
    return rows;
  }

  async upsert(locale: string, key: string, value: string) {
    const safeLocale = locale.trim().toLowerCase();
    const safeKey = key.trim();
    if (!/^[a-z]{2}(-[a-z0-9]{2,8})?$/.test(safeLocale)) {
      throw new BadRequestException('Locale looks like en or en-gb');
    }
    if (!/^[a-zA-Z0-9_.:-]{1,80}$/.test(safeKey)) {
      throw new BadRequestException('String key uses letters, numbers, and .:_-');
    }
    if (value.length > 5000) throw new BadRequestException('String value is too long');
    await this.db.query(
      `INSERT INTO i18n_strings (locale, "stringKey", value)
       VALUES ($1, $2, $3)
       ON CONFLICT (locale, "stringKey") DO UPDATE SET value = EXCLUDED.value`,
      [safeLocale, safeKey, value],
    );
    return { locale: safeLocale, key: safeKey, value };
  }

  async messages(locale?: string) {
    const rows = await this.db.query<GettextEntry>(
      `SELECT locale, domain, context, msgid, "msgidPlural" AS "msgidPlural", msgstr, "msgstrPlural" AS "msgstrPlural"
       FROM gettext_entries
       WHERE ($1::text IS NULL OR locale = $1)
       ORDER BY locale, domain, msgid
       LIMIT 5000`,
      [locale ?? null],
    );
    const loaded = new Set<string>();
    for (const row of rows) {
      const key = `${row.domain}:${row.locale}`;
      if (loaded.has(key)) continue;
      loaded.add(key);
      await this.hooks.doAction('i18n.textdomain_loaded', {
        domain: row.domain,
        locale: row.locale,
      });
    }
    return rows;
  }

  async saveMessage(input: GettextEntry) {
    const locale = input.locale.trim().toLowerCase();
    const domain = (input.domain || 'openpress').trim();
    const context = (input.context || '').trim();
    const msgid = input.msgid.trim();
    if (!/^[a-z]{2}(-[a-z0-9]{2,8})?$/.test(locale)) throw new BadRequestException('Locale looks like en or en-gb');
    if (!/^[a-z0-9_-]{1,40}$/.test(domain)) throw new BadRequestException('Invalid text domain');
    if (!msgid || msgid.length > 500) throw new BadRequestException('msgid is required');
    if (context.length > 200) throw new BadRequestException('context is too long');
    for (const part of [input.msgidPlural, input.msgstr, input.msgstrPlural]) {
      if (part && part.length > 5000) throw new BadRequestException('Translation value is too long');
    }
    await this.db.query(
      `INSERT INTO gettext_entries (locale, domain, context, msgid, "msgidPlural", msgstr, "msgstrPlural")
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (locale, domain, context, msgid)
       DO UPDATE SET "msgidPlural" = EXCLUDED."msgidPlural", msgstr = EXCLUDED.msgstr, "msgstrPlural" = EXCLUDED."msgstrPlural"`,
      [locale, domain, context, msgid, input.msgidPlural ?? '', input.msgstr ?? '', input.msgstrPlural ?? ''],
    );
    return { locale, domain, context, msgid };
  }

  async compilePo(locale: string, domain: string, source: string) {
    if (source.length > 500_000) throw new BadRequestException('That catalog is too large');
    const messages = parsePo(source);
    if (messages.length > 5000) throw new BadRequestException('That catalog has too many messages');
    // Validate everything before writing, then import in one transaction:
    // a bad entry mid-file must not leave a partial catalog.
    const entries = messages
      .filter((message) => message.msgid)
      .map((message) => ({
        locale: locale.trim().toLowerCase(),
        domain: (domain || 'openpress').trim(),
        context: message.context.trim(),
        msgid: message.msgid.trim(),
        msgidPlural: message.msgidPlural ?? '',
        msgstr: message.msgstr[0] ?? '',
        msgstrPlural: message.msgstr[1] ?? '',
      }));
    for (const entry of entries) {
      if (!/^[a-z]{2}(-[a-z0-9]{2,8})?$/.test(entry.locale)) throw new BadRequestException('Locale looks like en or en-gb');
      if (!/^[a-z0-9_-]{1,40}$/.test(entry.domain)) throw new BadRequestException('Invalid text domain');
      if (!entry.msgid || entry.msgid.length > 500) throw new BadRequestException('msgid is required');
      if (entry.msgstr.length > 5000 || entry.msgstrPlural.length > 5000) {
        throw new BadRequestException('Translation value is too long');
      }
    }
    await this.db.tx(async (sql) => {
      for (const entry of entries) {
        await sql.query(
          `INSERT INTO gettext_entries (locale, domain, context, msgid, "msgidPlural", msgstr, "msgstrPlural")
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (locale, domain, context, msgid)
           DO UPDATE SET "msgidPlural" = EXCLUDED."msgidPlural", msgstr = EXCLUDED.msgstr, "msgstrPlural" = EXCLUDED."msgstrPlural"`,
          [entry.locale, entry.domain, entry.context, entry.msgid, entry.msgidPlural, entry.msgstr, entry.msgstrPlural],
        );
      }
    });
    await this.hooks.doAction('i18n.textdomain_loaded', {
      domain: (domain || 'openpress').trim(),
      locale: locale.trim().toLowerCase(),
    });
    const json = compileJsonCatalog(locale, domain, messages);
    return {
      imported: messages.filter((message) => message.msgid).length,
      json,
      moBase64: compileMo(messages).toString('base64'),
    };
  }

  async translate(query: { locale: string; msgid: string; domain?: string; context?: string; count?: number }) {
    const locale = await this.resolveLocale({ locale: query.locale });
    const domain = query.domain || 'openpress';
    const rows = await this.db.query<GettextEntry>(
      `SELECT locale, domain, context, msgid, "msgidPlural", msgstr, "msgstrPlural"
       FROM gettext_entries
       WHERE locale = ANY($1::text[]) AND domain = $2 AND context = $3 AND msgid = $4
       LIMIT 2`,
      [[locale, locale.split('-')[0]], domain, query.context || '', query.msgid.slice(0, 500)],
    );
    const core = translate(rows, { ...query, locale });
    const source = query.msgid.slice(0, 500);
    const filtered =
      query.count == null
        ? await this.hooks.applyFilters('i18n.string', core, {
            translated: core,
            source,
            domain,
          })
        : await this.hooks.applyFilters('i18n.plural', core, {
            translated: core,
            source,
            count: query.count,
          });
    return { text: validateTranslated(filtered, core) };
  }

  async remove(locale: string, key: string) {
    await this.db.query('DELETE FROM i18n_strings WHERE locale = $1 AND "stringKey" = $2', [
      locale,
      key,
    ]);
    return { locale, key };
  }
}
