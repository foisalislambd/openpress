import { BadRequestException, Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { GettextEntry, translate } from './gettext';
import { compileJsonCatalog, compileMo, parsePo } from './po';

@Injectable()
export class I18nService {
  constructor(private db: DbService) {}

  async catalog(locale?: string) {
    return this.db.query(
      `SELECT locale, "stringKey" AS key, value
       FROM i18n_strings
       WHERE ($1::text IS NULL OR locale = $1)
       ORDER BY locale, "stringKey"
       LIMIT 5000`,
      [locale ?? null],
    );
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
    return this.db.query<GettextEntry>(
      `SELECT locale, domain, context, msgid, "msgidPlural" AS "msgidPlural", msgstr, "msgstrPlural" AS "msgstrPlural"
       FROM gettext_entries
       WHERE ($1::text IS NULL OR locale = $1)
       ORDER BY locale, domain, msgid
       LIMIT 5000`,
      [locale ?? null],
    );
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
    const json = compileJsonCatalog(locale, domain, messages);
    return {
      imported: messages.filter((message) => message.msgid).length,
      json,
      moBase64: compileMo(messages).toString('base64'),
    };
  }

  async translate(query: { locale: string; msgid: string; domain?: string; context?: string; count?: number }) {
    const locale = query.locale.trim().toLowerCase().slice(0, 16);
    const rows = await this.db.query<GettextEntry>(
      `SELECT locale, domain, context, msgid, "msgidPlural", msgstr, "msgstrPlural"
       FROM gettext_entries
       WHERE locale = ANY($1::text[]) AND domain = $2 AND context = $3 AND msgid = $4
       LIMIT 2`,
      [[locale, locale.split('-')[0]], query.domain || 'openpress', query.context || '', query.msgid.slice(0, 500)],
    );
    return { text: translate(rows, query) };
  }

  async remove(locale: string, key: string) {
    await this.db.query('DELETE FROM i18n_strings WHERE locale = $1 AND "stringKey" = $2', [
      locale,
      key,
    ]);
    return { locale, key };
  }
}
