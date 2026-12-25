// Site operations CLI (`openpress`, also `create-openpress site ...`).
//
// Talks to a running OpenPress API over HTTP. It never touches the
// database or the filesystem of the site, and it only calls routes that
// exist in apps/api (see README.md in this package for the route map and
// the known gaps: no search-replace
// endpoint, plugin enable/disable is a toggle, backup creation needs a
// step-up confirmation).
//
// Auth (environment only, never argv, never printed):
//   OPENPRESS_URL            API base, default http://localhost:4000
//                            ("/api" is appended unless already present)
//   OPENPRESS_API_KEY        Bearer API key ("opk_..."). Admin surfaces
//                            (users, settings, plugins, cron, ops) need a
//                            key whose scopes include "*"; content-scoped
//                            keys only reach content routes.
//   OPENPRESS_USER +
//   OPENPRESS_APP_PASSWORD   HTTP Basic application password. The API
//                            ignores app passwords on /api/users,
//                            /api/settings, /api/roles, /api/network,
//                            /api/sites, /api/extensions, /api/tools and
//                            /api/platform, so user/option/theme-activate
//                            need an API key instead.
//
// Extra secrets, also environment only:
//   OPENPRESS_NEW_PASSWORD     password for `user create` /
//                              `user reset-password` (omit on create to
//                              invite the user by email instead)
//   OPENPRESS_CURRENT_PASSWORD step-up confirmation for `backup create`
//   OPENPRESS_TOTP_CODE        authenticator code alternative for step-up
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

export class SiteCliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'SiteCliError';
    this.exitCode = exitCode;
  }
}

const usageError = (message) => new SiteCliError(`${message}\nRun "openpress --help" for usage.`, 2);

export const DEFAULT_SITE_URL = 'http://localhost:4000';

const BOOLEAN_FLAGS = new Map([
  ['--json', 'json'],
  ['--help', 'help'],
  ['-h', 'help'],
  ['--yes', 'yes'],
  ['-y', 'yes'],
  ['--force', 'force'],
  ['--apply', 'apply'],
  ['--dry-run', 'dryRun'],
]);
const VALUE_FLAGS = new Map([
  ['--url', 'url'],
  ['--type', 'type'],
  ['--status', 'status'],
  ['--search', 'search'],
  ['--page', 'page'],
  ['--per-page', 'perPage'],
  ['--name', 'name'],
  ['--role', 'role'],
  ['--message', 'message'],
  ['--retry-after', 'retryAfter'],
]);

// command -> { positionals: [min, max], flags: extra allowed flag keys }
const COMMANDS = {
  'plugin list': { positionals: [0, 0], flags: [] },
  'plugin activate': { positionals: [1, 1], flags: [] },
  'plugin deactivate': { positionals: [1, 1], flags: [] },
  'plugin install-zip': { positionals: [1, 1], flags: [] },
  'plugin delete': { positionals: [1, 1], flags: ['yes'] },
  'theme list': { positionals: [0, 0], flags: [] },
  'theme activate': { positionals: [1, 1], flags: [] },
  'user list': { positionals: [0, 0], flags: ['role', 'search', 'page', 'perPage'] },
  'user create': { positionals: [1, 1], flags: ['name', 'role'] },
  'user reset-password': { positionals: [1, 1], flags: [] },
  'option get': { positionals: [1, 1], flags: [] },
  'option set': { positionals: [2, 2], flags: ['type'] },
  'cron list': { positionals: [0, 0], flags: [] },
  'cron run': { positionals: [0, 0], flags: [] },
  'content list': { positionals: [0, 0], flags: ['type', 'status', 'search', 'page', 'perPage'] },
  'content export': { positionals: [1, 1], flags: ['type', 'status', 'search', 'force'] },
  'search-replace': { positionals: [2, 2], flags: ['apply', 'dryRun', 'type', 'status'] },
  'maintenance on': { positionals: [0, 0], flags: ['message', 'retryAfter'] },
  'maintenance off': { positionals: [0, 0], flags: [] },
  'maintenance status': { positionals: [0, 0], flags: [] },
  'backup create': { positionals: [0, 0], flags: [] },
  'backup list': { positionals: [0, 0], flags: [] },
  health: { positionals: [0, 0], flags: [] },
  'cache flush': { positionals: [0, 0], flags: [] },
  'transient flush': { positionals: [0, 0], flags: [] },
};

// Commands that work without credentials (public API routes). `health`
// and `option get` use credentials when present, for the admin parts.
const PUBLIC_COMMANDS = new Set(['health', 'maintenance status', 'theme list', 'option get']);

const CONTENT_TYPES = new Set(['POST', 'PAGE']);
const CONTENT_STATUSES = new Set(['DRAFT', 'PENDING', 'PUBLISHED', 'SCHEDULED', 'TRASHED']);

function positiveInt(raw, flag, max) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || (max && value > max)) {
    throw usageError(`${flag} must be an integer between 1 and ${max ?? 'a large number'}.`);
  }
  return value;
}

/**
 * Parse site CLI argv into { command, args, flags }.
 * Pure: no I/O, throws SiteCliError (exitCode 2) on bad usage.
 */
export function parseSiteArgs(argv) {
  const positionals = [];
  const flags = { json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) throw usageError(`${name} does not take a value.`);
      flags[BOOLEAN_FLAGS.get(name)] = true;
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) throw usageError(`Pass a value after ${name}.`);
        index += 1;
      }
      if (value === '') throw usageError(`Pass a non-empty value after ${name}.`);
      flags[VALUE_FLAGS.get(name)] = value;
      continue;
    }
    throw usageError(`Unknown option ${name}.`);
  }

  if (flags.help || positionals.length === 0 || positionals[0] === 'help') {
    return { command: 'help', args: [], flags };
  }

  // Longest command match wins ("plugin list", "search-replace", ...).
  let command;
  let rest;
  for (const length of [2, 1]) {
    const candidate = positionals.slice(0, length).join(' ');
    if (Object.hasOwn(COMMANDS, candidate)) {
      command = candidate;
      rest = positionals.slice(length);
      break;
    }
  }
  if (!command) {
    throw usageError(`Unknown command "${positionals.slice(0, 2).join(' ')}".`);
  }
  const spec = COMMANDS[command];
  const [min, max] = spec.positionals;
  if (rest.length < min || rest.length > max) {
    throw usageError(
      `Usage: openpress ${command}${min > 0 ? ` <${min === max ? 'arg' : 'args'}...>` : ''} (got ${rest.length} argument${rest.length === 1 ? '' : 's'}).`,
    );
  }
  const allowed = new Set(['json', 'help', 'url', ...spec.flags]);
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) throw usageError(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} does not apply to "openpress ${command}".`);
  }

  if (flags.page !== undefined) flags.page = positiveInt(flags.page, '--page', 1000);
  if (flags.perPage !== undefined) flags.perPage = positiveInt(flags.perPage, '--per-page', 200);
  if (flags.retryAfter !== undefined) {
    flags.retryAfter = positiveInt(flags.retryAfter, '--retry-after', 86400);
    if (flags.retryAfter < 60) throw usageError('--retry-after must be at least 60 seconds.');
  }
  if (command.startsWith('content ') || command === 'search-replace') {
    if (flags.type !== undefined) {
      flags.type = flags.type.toUpperCase();
      if (!CONTENT_TYPES.has(flags.type)) throw usageError('--type must be POST or PAGE.');
    }
    if (flags.status !== undefined) {
      flags.status = flags.status.toUpperCase();
      if (!CONTENT_STATUSES.has(flags.status)) {
        throw usageError(`--status must be one of ${[...CONTENT_STATUSES].join(', ')}.`);
      }
    }
  }
  if (command === 'option set' && flags.type !== undefined) {
    flags.type = flags.type.toLowerCase();
    if (!['string', 'number', 'boolean', 'json'].includes(flags.type)) {
      throw usageError('--type must be string, number, boolean or json.');
    }
  }
  if (flags.role !== undefined) {
    flags.role = flags.role.toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(flags.role)) throw usageError('--role must look like ADMIN, EDITOR, AUTHOR or SUBSCRIBER.');
  }
  if (command === 'search-replace') {
    if (flags.apply && flags.dryRun) throw usageError('Use either --apply or --dry-run, not both.');
    if (rest[0] === '') throw usageError('The search text must not be empty.');
    if (rest[0] === rest[1]) throw usageError('Search and replacement text are identical; nothing to do.');
  }
  return { command, args: rest, flags };
}

/** Normalize a site/API base URL to ".../api" without a trailing slash. */
export function normalizeApiBase(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new SiteCliError(`OPENPRESS_URL is not a valid URL: ${raw}`, 2);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SiteCliError('OPENPRESS_URL must start with http:// or https://.', 2);
  }
  if (url.username || url.password) {
    throw new SiteCliError('Do not put credentials in OPENPRESS_URL; use OPENPRESS_API_KEY or OPENPRESS_USER + OPENPRESS_APP_PASSWORD.', 2);
  }
  if (url.search || url.hash) {
    throw new SiteCliError('OPENPRESS_URL must not contain a query string or fragment.', 2);
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/api') ? path : `${path}/api`;
  return url.toString().replace(/\/+$/, '');
}

/**
 * Authorization header from the environment, or null when no credential
 * is configured. Throws on a half-configured credential so a typo does
 * not silently become an unauthenticated request.
 */
export function buildAuthHeaders(env = {}) {
  const apiKey = env.OPENPRESS_API_KEY?.trim();
  const user = env.OPENPRESS_USER?.trim();
  const appPassword = env.OPENPRESS_APP_PASSWORD;
  if (apiKey && (user || appPassword)) {
    throw new SiteCliError('Set either OPENPRESS_API_KEY or OPENPRESS_USER + OPENPRESS_APP_PASSWORD, not both.', 2);
  }
  if (apiKey) {
    if (!apiKey.startsWith('opk_')) {
      throw new SiteCliError('OPENPRESS_API_KEY does not look like an OpenPress API key (expected an "opk_" prefix).', 2);
    }
    return { authorization: `Bearer ${apiKey}` };
  }
  if (user || appPassword) {
    if (!user || !appPassword) {
      throw new SiteCliError('Set both OPENPRESS_USER and OPENPRESS_APP_PASSWORD, or neither.', 2);
    }
    const basic = Buffer.from(`${user}:${appPassword}`, 'utf8').toString('base64');
    return { authorization: `Basic ${basic}` };
  }
  return null;
}

export function resolveSiteConfig(env = {}, flags = {}) {
  const baseUrl = normalizeApiBase(flags.url || env.OPENPRESS_URL?.trim() || DEFAULT_SITE_URL);
  const authHeaders = buildAuthHeaders(env);
  const secrets = [
    env.OPENPRESS_API_KEY,
    env.OPENPRESS_APP_PASSWORD,
    env.OPENPRESS_NEW_PASSWORD,
    env.OPENPRESS_CURRENT_PASSWORD,
    env.OPENPRESS_TOTP_CODE,
  ].filter((value) => typeof value === 'string' && value.length >= 4);
  return { baseUrl, authHeaders, secrets };
}

/** Remove configured secret values from text before it is printed. */
export function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) out = out.split(secret).join('[redacted]');
  return out;
}

/**
 * Build one API request. Pure: returns { url, init } for fetch.
 * `path` is API-relative ("/plugins"); `query` drops empty values.
 */
export function buildRequest(config, method, path, { body, formData, query } = {}) {
  if (!path.startsWith('/')) throw new SiteCliError(`Internal error: API path must start with "/": ${path}`);
  const url = new URL(`${config.baseUrl}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const headers = { accept: 'application/json', ...(config.authHeaders ?? {}) };
  const init = { method, headers };
  if (formData !== undefined) {
    init.body = formData; // fetch sets the multipart boundary itself
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return { url: url.toString(), init };
}

function serverMessage(payload, fallbackText) {
  const message = payload?.message;
  if (Array.isArray(message)) return message.join('; ');
  if (typeof message === 'string' && message) return message;
  if (typeof payload?.error === 'string' && payload.error) return payload.error;
  const text = (fallbackText ?? '').trim();
  return text ? text.slice(0, 300) : 'no error detail from the server';
}

/** Thin API client with an injectable fetch (used by the unit tests). */
export function createSiteClient(config, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new SiteCliError('This Node.js has no fetch; OpenPress site commands need Node.js 20 or newer.');
  }
  return {
    config,
    async request(method, path, options = {}) {
      const { url, init } = buildRequest(config, method, path, options);
      let response;
      try {
        response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(30_000) });
      } catch (error) {
        const cause = error?.cause?.message || error?.message || String(error);
        throw new SiteCliError(
          redactSecrets(`Could not reach the OpenPress API at ${config.baseUrl} (${method} ${path}): ${cause}`, config.secrets),
        );
      }
      const text = typeof response.text === 'function' ? await response.text() : '';
      let payload = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      if (!response.ok) {
        const hint =
          response.status === 401 || response.status === 403
            ? ' Check OPENPRESS_API_KEY (admin commands need a "*" scoped key) or OPENPRESS_USER + OPENPRESS_APP_PASSWORD, and that the account has the needed capability.'
            : '';
        throw new SiteCliError(
          redactSecrets(
            `${method} ${path} failed (${response.status}): ${serverMessage(payload, text)}.${hint}`,
            config.secrets,
          ),
        );
      }
      return payload;
    },
  };
}

/**
 * Parse an `option set` value. Without --type: true/false/null, numbers
 * and JSON objects/arrays are typed, everything else stays a string.
 * Use --type string to force e.g. "123" to remain a string.
 */
export function parseOptionValue(raw, type) {
  if (type === 'string') return raw;
  if (type === 'number') {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw usageError(`"${raw}" is not a number.`);
    return value;
  }
  if (type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw usageError('--type boolean needs the value true or false.');
  }
  if (type === 'json') {
    try {
      return JSON.parse(raw);
    } catch {
      throw usageError('The value is not valid JSON.');
    }
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

/** Literal (non-regex) occurrence count. */
export function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Deep literal replace over JSON-shaped values (strings inside objects
 * and arrays). Returns { value, count }; the input is not mutated.
 */
export function replaceInValue(value, from, to) {
  if (typeof value === 'string') {
    const count = countOccurrences(value, from);
    return { value: count ? value.split(from).join(to) : value, count };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const next = value.map((item) => {
      const replaced = replaceInValue(item, from, to);
      count += replaced.count;
      return replaced.value;
    });
    return { value: next, count };
  }
  if (value && typeof value === 'object') {
    let count = 0;
    const next = {};
    for (const [key, item] of Object.entries(value)) {
      const replaced = replaceInValue(item, from, to);
      count += replaced.count;
      next[key] = replaced.value;
    }
    return { value: next, count };
  }
  return { value, count: 0 };
}

// Content fields search-replace may rewrite. Slug/id/status are never
// touched: changing a slug would silently move the page.
export const SEARCH_REPLACE_FIELDS = ['title', 'excerpt', 'coverImage', 'blocks', 'seo'];

/**
 * Plan a search-replace over content items. Pure.
 * Items whose body the API redacted (passwordRequired) are skipped, so
 * an apply can never wipe a body the operator could not read.
 */
export function planSearchReplace(items, from, to) {
  const changes = [];
  let skipped = 0;
  let totalOccurrences = 0;
  for (const item of items) {
    if (item?.passwordRequired) {
      skipped += 1;
      continue;
    }
    const patch = {};
    const fields = {};
    let occurrences = 0;
    for (const field of SEARCH_REPLACE_FIELDS) {
      if (!(field in item) || item[field] === null || item[field] === undefined) continue;
      const replaced = replaceInValue(item[field], from, to);
      if (replaced.count > 0) {
        patch[field] = replaced.value;
        fields[field] = replaced.count;
        occurrences += replaced.count;
      }
    }
    if (occurrences > 0) {
      changes.push({ id: item.id, slug: item.slug ?? '', type: item.type ?? '', occurrences, fields, patch });
      totalOccurrences += occurrences;
    }
  }
  return { changes, skipped, totalOccurrences, scanned: items.length };
}

function truncate(value, max = 48) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Simple aligned text table. Pure. */
export function formatTable(headers, rows) {
  if (rows.length === 0) return '(none)';
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => String(row[column] ?? '').length)),
  );
  const line = (cells) =>
    cells.map((cell, column) => String(cell ?? '').padEnd(widths[column])).join('  ').trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

function asArray(payload, what) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.items)) return payload.items;
  throw new SiteCliError(`Unexpected response for ${what}: expected a list.`);
}

async function fetchAllContent(client, flags) {
  const items = [];
  let page = 1;
  for (;;) {
    const payload = await client.request('GET', '/content', {
      query: { type: flags.type, status: flags.status, search: flags.search, page, perPage: 100 },
    });
    const batch = asArray(payload, 'content list');
    items.push(...batch);
    const totalPages = Number(payload?.totalPages) || page;
    if (batch.length === 0 || page >= totalPages) break;
    page += 1;
    if (page > 1000) throw new SiteCliError('Content list is larger than 100,000 items; narrow it with --type or --status.');
  }
  return items;
}

function requireAuth(config, command) {
  if (config.authHeaders || PUBLIC_COMMANDS.has(command)) return;
  throw new SiteCliError(
    `"openpress ${command}" needs credentials. Set OPENPRESS_API_KEY (admin commands need a "*" scoped key) or OPENPRESS_USER + OPENPRESS_APP_PASSWORD.`,
    2,
  );
}

function newPasswordFromEnv(env, { required }) {
  const password = env.OPENPRESS_NEW_PASSWORD;
  if (!password) {
    if (required) {
      throw new SiteCliError(
        'Set OPENPRESS_NEW_PASSWORD (at least 8 characters) in the environment; passwords are never taken from argv.',
        2,
      );
    }
    return undefined;
  }
  if (password.length < 8) throw new SiteCliError('OPENPRESS_NEW_PASSWORD must be at least 8 characters.', 2);
  return password;
}

async function runPlugin(ctx) {
  const { client, flags, args } = ctx;
  const sub = ctx.command.split(' ')[1];
  if (sub === 'list') {
    const plugins = asArray(await client.request('GET', '/plugins'), 'plugin list');
    return {
      data: plugins,
      human: formatTable(
        ['ID', 'NAME', 'VERSION', 'ENABLED', 'LOADED'],
        plugins.map((p) => [p.id, truncate(p.name), p.version ?? '', p.enabled ? 'yes' : 'no', p.loaded ? 'yes' : 'no']),
      ),
    };
  }
  if (sub === 'activate' || sub === 'deactivate') {
    const [id] = args;
    const wantEnabled = sub === 'activate';
    // The API only exposes PATCH /plugins/:id/toggle, so read the current
    // state first and toggle only when a change is actually needed.
    const plugins = asArray(await client.request('GET', '/plugins'), 'plugin list');
    const plugin = plugins.find((p) => p.id === id);
    if (!plugin) throw new SiteCliError(`Plugin "${id}" is not installed. Run "openpress plugin list".`);
    if (Boolean(plugin.enabled) === wantEnabled) {
      return {
        data: { id, enabled: wantEnabled, changed: false },
        human: `Plugin ${id} is already ${wantEnabled ? 'active' : 'inactive'}.`,
      };
    }
    const result = await client.request('PATCH', `/plugins/${encodeURIComponent(id)}/toggle`);
    if (Boolean(result?.enabled) !== wantEnabled) {
      throw new SiteCliError(`Plugin ${id} toggle did not reach the requested state; check "openpress plugin list".`);
    }
    return {
      data: { ...result, changed: true },
      human: `Plugin ${id} ${wantEnabled ? 'activated' : 'deactivated'}.`,
    };
  }
  if (sub === 'install-zip') {
    const [file] = args;
    if (!file.toLowerCase().endsWith('.zip')) throw usageError('plugin install-zip needs a .zip file.');
    let bytes;
    try {
      bytes = ctx.readFile(file);
    } catch (error) {
      throw new SiteCliError(`Could not read ${file}: ${error.message}`);
    }
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'application/zip' }), basename(file));
    // Install is two-step on the API: stage (review) then commit.
    const staged = await client.request('POST', '/plugins/stage', { formData: form });
    const manifest = staged?.manifest ?? {};
    ctx.progress(
      `Staged ${manifest.id ?? 'plugin'} ${manifest.version ?? ''}`.trimEnd() +
        ` (signature: ${staged?.signatureStatus ?? 'unknown'}, permissions: ${(staged?.permissions ?? []).join(', ') || 'none'}). Committing…`,
    );
    if (!staged?.token) throw new SiteCliError('Plugin stage response did not include a commit token.');
    const result = await client.request('POST', `/plugins/stage/${encodeURIComponent(staged.token)}/commit`);
    return {
      data: { staged: { id: manifest.id, version: manifest.version, signatureStatus: staged.signatureStatus, permissions: staged.permissions ?? [] }, result },
      human: `Installed plugin ${manifest.id ?? result?.id ?? ''} ${manifest.version ?? ''}.`.replace(/\s+\./, '.') +
        ' It is not activated automatically; run "openpress plugin activate <id>" if needed.',
    };
  }
  if (sub === 'delete') {
    const [id] = args;
    if (!flags.yes) {
      throw usageError(`Deleting plugin "${id}" removes its files. Re-run with --yes to confirm.`);
    }
    const result = await client.request('DELETE', `/plugins/${encodeURIComponent(id)}`);
    return { data: result ?? { id, deleted: true }, human: `Deleted plugin ${id}.` };
  }
  throw usageError(`Unknown plugin command "${sub}".`);
}

async function runTheme(ctx) {
  const { client, args } = ctx;
  const sub = ctx.command.split(' ')[1];
  if (sub === 'list') {
    const [installed, settings] = await Promise.all([
      client.request('GET', '/themes/installed'),
      client.request('GET', '/settings'),
    ]);
    const themes = asArray(installed, 'theme list');
    const active = settings?.activeTheme ?? 'default';
    const rows = themes.map((t) => ({ ...t, active: t.id === active }));
    if (!rows.some((t) => t.id === 'default')) {
      rows.unshift({ id: 'default', name: 'Default (built-in)', version: '', active: active === 'default' });
    }
    return {
      data: { activeTheme: active, themes: rows },
      human: formatTable(
        ['ID', 'NAME', 'VERSION', 'ACTIVE'],
        rows.map((t) => [t.id, truncate(t.name), t.version ?? '', t.active ? 'yes' : '']),
      ),
    };
  }
  if (sub === 'activate') {
    const [id] = args;
    if (id !== 'default') {
      const themes = asArray(await client.request('GET', '/themes/installed'), 'theme list');
      if (!themes.some((t) => t.id === id)) {
        throw new SiteCliError(`Theme "${id}" is not installed. Run "openpress theme list".`);
      }
    }
    // There is no theme-activate route; activation is the activeTheme
    // option, exactly what the admin Themes screen writes. Note this is
    // a /settings write, so an app password cannot do it (API key only).
    const result = await client.request('PUT', '/settings/option', { body: { key: 'activeTheme', value: id } });
    return { data: result ?? { key: 'activeTheme', value: id }, human: `Active theme is now ${id}.` };
  }
  throw usageError(`Unknown theme command "${sub}".`);
}

async function runUser(ctx) {
  const { client, flags, args, env } = ctx;
  const sub = ctx.command.split(' ')[1];
  if (sub === 'list') {
    const payload = await client.request('GET', '/users', {
      query: { role: flags.role, search: flags.search, page: flags.page ?? 1, perPage: flags.perPage ?? 50 },
    });
    const users = asArray(payload, 'user list');
    return {
      data: payload,
      human:
        formatTable(
          ['ID', 'EMAIL', 'NAME', 'ROLE'],
          users.map((u) => [u.id, u.email, truncate(u.name), u.role ?? '']),
        ) + (payload?.total !== undefined ? `\n${users.length} of ${payload.total} users (page ${payload.page}/${payload.totalPages}).` : ''),
    };
  }
  if (sub === 'create') {
    const [email] = args;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw usageError(`"${email}" does not look like an email address.`);
    if (!flags.name) throw usageError('user create needs --name "Full Name".');
    const password = newPasswordFromEnv(env, { required: false });
    const body = { email, name: flags.name, ...(flags.role ? { role: flags.role } : {}) };
    if (password) body.password = password;
    else body.invite = true;
    const user = await client.request('POST', '/users', { body });
    return {
      data: user,
      human: `Created user ${user?.email ?? email} (${user?.id ?? '?'}, role ${user?.role ?? flags.role ?? 'AUTHOR'})` +
        (password ? '.' : '; invited by email to set their own password.'),
    };
  }
  if (sub === 'reset-password') {
    const [target] = args;
    const password = newPasswordFromEnv(env, { required: true });
    let id = target;
    if (target.includes('@')) {
      const payload = await client.request('GET', '/users', { query: { search: target, page: 1, perPage: 50 } });
      const matches = asArray(payload, 'user list').filter(
        (u) => String(u.email).toLowerCase() === target.toLowerCase(),
      );
      if (matches.length === 0) throw new SiteCliError(`No user with email ${target}.`);
      if (matches.length > 1) throw new SiteCliError(`More than one user matches ${target}; use the user id instead.`);
      id = matches[0].id;
    }
    const user = await client.request('PATCH', `/users/${encodeURIComponent(id)}`, { body: { password } });
    return {
      data: { id: user?.id ?? id, email: user?.email ?? (target.includes('@') ? target : undefined), passwordReset: true },
      human: `Password reset for ${user?.email ?? target}.`,
    };
  }
  throw usageError(`Unknown user command "${sub}".`);
}

async function runOption(ctx) {
  const { client, config, flags, args } = ctx;
  const sub = ctx.command.split(' ')[1];
  if (sub === 'get') {
    const [key] = args;
    const settings = await client.request('GET', '/settings');
    if (settings && Object.hasOwn(settings, key)) {
      const value = settings[key];
      return {
        data: { key, value },
        human: typeof value === 'string' ? value : JSON.stringify(value),
      };
    }
    if (config.authHeaders) {
      const registry = asArray(await client.request('GET', '/settings/registry'), 'settings registry');
      const def = registry.find((entry) => entry.key === key);
      if (def) {
        throw new SiteCliError(
          `Option "${key}" is registered but not exposed by GET /settings (private key); its current value cannot be read through the API. Registered default: ${JSON.stringify(def.defaultValue)}.`,
        );
      }
      throw new SiteCliError(`Option "${key}" is not registered. Only registered options can be read or set.`);
    }
    throw new SiteCliError(
      `Option "${key}" is not in the public settings. It may be private or unregistered; set credentials to check the registry.`,
    );
  }
  if (sub === 'set') {
    const [key, raw] = args;
    const value = parseOptionValue(raw, flags.type);
    const result = await client.request('PUT', '/settings/option', { body: { key, value } });
    const shown = /password|secret|token/i.test(key) ? '[redacted]' : JSON.stringify(result?.value ?? value);
    return { data: result ?? { key, value }, human: `${key} = ${shown}` };
  }
  throw usageError(`Unknown option command "${sub}".`);
}

async function runCron(ctx) {
  const { client } = ctx;
  const sub = ctx.command.split(' ')[1];
  if (sub === 'list') {
    const events = asArray(await client.request('GET', '/cron'), 'cron list');
    return {
      data: events,
      human: formatTable(
        ['ID', 'HOOK', 'NEXT RUN', 'INTERVAL (S)', 'ATTEMPTS', 'LAST ERROR'],
        events.map((e) => [
          e.id,
          truncate(e.hook, 40),
          e.nextRunAt ?? '',
          e.intervalSeconds ?? '',
          e.attempts ?? 0,
          truncate(e.lastError ?? '', 40),
        ]),
      ),
    };
  }
  if (sub === 'run') {
    // POST /cron/run ticks due events only; there is no run-one-hook route.
    const result = await client.request('POST', '/cron/run', { body: {} });
    return {
      data: result ?? { ran: 0 },
      human: `Ran ${result?.ran ?? 0} due cron event(s). Events that are not due yet were not run.`,
    };
  }
  throw usageError(`Unknown cron command "${sub}".`);
}

async function runContent(ctx) {
  const { client, config, flags, args } = ctx;
  const sub = ctx.command.split(' ')[1];
  if (sub === 'list') {
    const payload = await client.request('GET', '/content', {
      query: {
        type: flags.type,
        status: flags.status,
        search: flags.search,
        page: flags.page ?? 1,
        perPage: flags.perPage ?? 20,
      },
    });
    const items = asArray(payload, 'content list');
    return {
      data: payload,
      human:
        formatTable(
          ['ID', 'TYPE', 'STATUS', 'SLUG', 'TITLE'],
          items.map((item) => [item.id, item.type, item.status, truncate(item.slug, 36), truncate(item.title, 44)]),
        ) + (payload?.total !== undefined ? `\n${items.length} of ${payload.total} items (page ${payload.page}/${payload.totalPages}).` : ''),
    };
  }
  if (sub === 'export') {
    const [file] = args;
    if (ctx.exists(file) && !flags.force) {
      throw new SiteCliError(`${file} already exists. Re-run with --force to overwrite it.`);
    }
    const items = await fetchAllContent(client, flags);
    const document = {
      exportedAt: new Date().toISOString(),
      source: config.baseUrl,
      filters: { type: flags.type ?? null, status: flags.status ?? null, search: flags.search ?? null },
      total: items.length,
      items,
    };
    try {
      ctx.writeFile(file, `${JSON.stringify(document, null, 2)}\n`);
    } catch (error) {
      throw new SiteCliError(`Could not write ${file}: ${error.message}`);
    }
    return {
      data: { file, total: items.length },
      human: `Exported ${items.length} content item(s) to ${file}.`,
    };
  }
  throw usageError(`Unknown content command "${sub}".`);
}

async function runSearchReplace(ctx) {
  const { client, flags, args } = ctx;
  const [from, to] = args;
  const items = await fetchAllContent(client, flags);
  const plan = planSearchReplace(items, from, to);
  const summary = {
    dryRun: !flags.apply,
    from,
    to,
    scanned: plan.scanned,
    skippedRedacted: plan.skipped,
    itemsToChange: plan.changes.length,
    totalOccurrences: plan.totalOccurrences,
    changes: plan.changes.map(({ patch, ...rest }) => rest),
  };
  const lines = plan.changes.map(
    (change) =>
      `${change.id}  ${change.slug || '(no slug)'}  ${change.occurrences} occurrence(s) in ${Object.entries(change.fields)
        .map(([field, count]) => `${field}×${count}`)
        .join(', ')}`,
  );
  if (!flags.apply) {
    return {
      data: summary,
      human: [
        `Dry run: ${plan.totalOccurrences} occurrence(s) in ${plan.changes.length} of ${plan.scanned} item(s) would change` +
          (plan.skipped ? `; ${plan.skipped} redacted item(s) skipped.` : '.'),
        ...lines,
        'No changes were made. Re-run with --apply to write them.',
      ].join('\n'),
    };
  }
  let applied = 0;
  const failures = [];
  for (const change of plan.changes) {
    try {
      await client.request('PATCH', `/content/${encodeURIComponent(change.id)}`, { body: change.patch });
      applied += 1;
    } catch (error) {
      failures.push({ id: change.id, slug: change.slug, error: error.message });
    }
  }
  const data = { ...summary, applied, failures };
  const human = [
    `Replaced ${plan.totalOccurrences} occurrence(s): updated ${applied} of ${plan.changes.length} item(s)` +
      (plan.skipped ? `; ${plan.skipped} redacted item(s) skipped.` : '.'),
    ...lines,
    ...failures.map((failure) => `FAILED ${failure.id} (${failure.slug}): ${failure.error}`),
  ].join('\n');
  if (failures.length > 0) {
    const error = new SiteCliError(`${human}\n${failures.length} update(s) failed; the rest were applied.`);
    error.result = data;
    throw error;
  }
  return { data, human };
}

async function runOps(ctx) {
  const { client, config, flags, env } = ctx;
  if (ctx.command === 'maintenance status') {
    const state = await client.request('GET', '/ops/maintenance');
    return {
      data: state,
      human: state?.enabled
        ? `Maintenance mode is ON: ${state.message} (Retry-After ${state.retryAfterSeconds}s${state.bypass ? ', you bypass it' : ''}).`
        : 'Maintenance mode is off.',
    };
  }
  if (ctx.command === 'maintenance on' || ctx.command === 'maintenance off') {
    const enabled = ctx.command === 'maintenance on';
    const body = { enabled };
    if (enabled && flags.message) body.message = flags.message;
    if (enabled && flags.retryAfter) body.retryAfterSeconds = flags.retryAfter;
    const state = await client.request('POST', '/ops/maintenance', { body });
    return {
      data: state,
      human: enabled ? `Maintenance mode is ON: ${state?.message ?? ''}`.trimEnd() : 'Maintenance mode is off.',
    };
  }
  if (ctx.command === 'backup list') {
    const backups = asArray(await client.request('GET', '/ops/backup'), 'backup list');
    return {
      data: backups,
      human: formatTable(
        ['ID', 'KIND', 'CREATED', 'SIZE (BYTES)'],
        backups.map((b) => [b.id, b.kind, b.createdAt ?? '', b.sizeBytes ?? '']),
      ),
    };
  }
  if (ctx.command === 'backup create') {
    // POST /ops/backup requires step-up confirmation (current password
    // or authenticator code) on top of manage_options.
    const currentPassword = env.OPENPRESS_CURRENT_PASSWORD;
    const code = env.OPENPRESS_TOTP_CODE;
    if (!currentPassword && !code) {
      throw new SiteCliError(
        'backup create needs step-up confirmation: set OPENPRESS_CURRENT_PASSWORD or OPENPRESS_TOTP_CODE in the environment.',
        2,
      );
    }
    const backup = await client.request('POST', '/ops/backup', {
      body: { ...(currentPassword ? { currentPassword } : {}), ...(code ? { code } : {}) },
    });
    return {
      data: backup,
      human: `Created backup ${backup?.id ?? ''} (${backup?.kind ?? 'manual'}, ${backup?.sizeBytes ?? '?'} bytes, ${backup?.createdAt ?? ''}).`.replace('  ', ' '),
    };
  }
  if (ctx.command === 'health') {
    const health = await client.request('GET', '/health');
    let checks = null;
    let checksError = null;
    if (config.authHeaders) {
      try {
        checks = await client.request('GET', '/ops/health/checks');
      } catch (error) {
        checksError = error.message;
      }
    }
    const lines = [`API health: ${health?.ok ? 'ok' : 'NOT OK'} (${health?.service ?? 'openpress-api'} at ${config.baseUrl}).`];
    if (checks) {
      lines.push(`Site health checks: ${checks.status}.`);
      for (const check of checks.checks ?? []) {
        lines.push(`  [${check.status}] ${check.label}: ${check.detail}`);
      }
    } else if (checksError) {
      lines.push(`Site health checks unavailable: ${checksError}`);
    } else {
      lines.push('Set credentials to also run the admin site health checks.');
    }
    return { data: { health, checks, ...(checksError ? { checksError } : {}) }, human: lines.join('\n') };
  }
  if (ctx.command === 'cache flush' || ctx.command === 'transient flush') {
    const result = await client.request('POST', '/ops/cache/flush');
    return {
      data: result,
      human: `Cache flushed (${result?.transientsDeleted ?? 0} transients deleted).`,
    };
  }
  throw usageError(`Unknown command "${ctx.command}".`);
}

const RUNNERS = [
  [/^plugin /, runPlugin],
  [/^theme /, runTheme],
  [/^user /, runUser],
  [/^option /, runOption],
  [/^cron /, runCron],
  [/^content /, runContent],
];

/**
 * Run one parsed site command. Dependencies are injectable for tests:
 * { fetch, env, readFile, writeFile, exists, progress }.
 * Returns { data, human }; printing is siteMain's job.
 */
export async function runSiteCommand(parsed, deps = {}) {
  const env = deps.env ?? process.env;
  const config = resolveSiteConfig(env, parsed.flags);
  requireAuth(config, parsed.command);
  const client = createSiteClient(config, deps.fetch ?? globalThis.fetch);
  const ctx = {
    command: parsed.command,
    args: parsed.args,
    flags: parsed.flags,
    env,
    config,
    client,
    readFile: deps.readFile ?? ((file) => readFileSync(file)),
    writeFile: deps.writeFile ?? ((file, text) => writeFileSync(file, text)),
    exists: deps.exists ?? ((file) => existsSync(file)),
    progress: deps.progress ?? (() => {}),
  };
  for (const [pattern, runner] of RUNNERS) {
    if (pattern.test(parsed.command)) return runner(ctx);
  }
  if (parsed.command === 'search-replace') return runSearchReplace(ctx);
  return runOps(ctx);
}

export function siteHelpText() {
  return `openpress — OpenPress site operations

Talks to a running OpenPress API. Also available as "create-openpress site ...".

Usage
  openpress <command> [arguments] [--json] [--url <base>]

Environment
  OPENPRESS_URL             API base (default ${DEFAULT_SITE_URL}; /api is appended)
  OPENPRESS_API_KEY         Bearer API key (opk_...). Admin commands need a
                            key with "*" scope owned by a manage_options user.
  OPENPRESS_USER +
  OPENPRESS_APP_PASSWORD    Application password (Basic auth). Ignored by the
                            API on users/settings/roles/network/sites/
                            extensions/tools/platform, so user, option and
                            theme activate need an API key.
  OPENPRESS_NEW_PASSWORD    Password for user create / reset-password
                            (omit on create to invite by email).
  OPENPRESS_CURRENT_PASSWORD / OPENPRESS_TOTP_CODE
                            Step-up confirmation for backup create.
  Secrets are read from the environment only and are never printed.

Commands
  plugin list
  plugin activate <id>          Idempotent (API exposes a toggle only)
  plugin deactivate <id>
  plugin install-zip <file.zip> Stage + commit; does not activate
  plugin delete <id> --yes
  theme list                    Marks the active theme
  theme activate <id>           Writes the activeTheme option
  user list [--role R] [--search text] [--page n] [--per-page n]
  user create <email> --name "Name" [--role ROLE]
  user reset-password <id|email>
  option get <key>              Public settings; private keys cannot be read
  option set <key> <value> [--type string|number|boolean|json]
  cron list
  cron run                      Runs due events only (no run-one-hook route)
  content list [--type POST|PAGE] [--status STATUS] [--search text]
               [--page n] [--per-page n]
  content export <file.json> [--type ...] [--status ...] [--search ...] [--force]
  search-replace <from> <to> [--type ...] [--status ...] [--apply]
                                Dry run by default; literal text in title,
                                excerpt, coverImage, blocks and seo.
                                Slugs are never changed.
  maintenance status|on|off     on: [--message text] [--retry-after seconds]
  backup create                 Stored backup; needs step-up (see above)
  backup list
  health                        Public liveness + admin checks when authed
  cache flush                   Delete this site's transients (alias: transient flush)

Global flags
  --json                        Machine-readable output (lists and health too)
  --url <base>                  Overrides OPENPRESS_URL
  --help, -h                    This help

Exit code is non-zero on any failure; errors go to stderr.
`;
}

/**
 * CLI entry: parse, run, print. Throws SiteCliError on failure; the bin
 * wrapper turns that into a non-zero exit code.
 */
export async function siteMain(argv = process.argv.slice(2), io, deps = {}) {
  const out = io ?? {
    log: (message) => console.log(message),
    error: (message) => console.error(message),
  };
  const parsed = parseSiteArgs(argv);
  if (parsed.command === 'help') {
    out.log(siteHelpText());
    return { command: 'help' };
  }
  const env = deps.env ?? process.env;
  const config = resolveSiteConfig(env, parsed.flags);
  const progress = (message) => {
    const line = redactSecrets(message, config.secrets);
    if (parsed.flags.json) out.error(line);
    else out.log(line);
  };
  try {
    const result = await runSiteCommand(parsed, { ...deps, env, progress });
    if (parsed.flags.json) out.log(redactSecrets(JSON.stringify(result.data, null, 2), config.secrets));
    else out.log(redactSecrets(result.human, config.secrets));
    return result;
  } catch (error) {
    if (parsed.flags.json && error?.result) {
      out.log(redactSecrets(JSON.stringify(error.result, null, 2), config.secrets));
    }
    throw error;
  }
}
