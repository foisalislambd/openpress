import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** Pure helpers for P10 (i18n/install/recovery/privacy/email/cache). */

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function tokenMatches(token: string, storedHash: string): boolean {
  const a = Buffer.from(hashToken(token));
  const b = Buffer.from(storedHash);
  return a.length === b.length && timingSafeEqual(a, b);
}

const SECRET_RE =
  /(password|passwd|secret|token|api[-_]?key|authorization|cookie|credential)/i;

/** Redact secret-looking values from anything shown in admin/logs. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth]';
  if (typeof value === 'string') {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
      .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, '$1[redacted]')
      .slice(0, 2000);
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_RE.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Core mail HTML template: plain text stays authoritative, HTML wraps it. */
export function mailHtml(input: { siteTitle: string; subject: string; text: string }): string {
  const paragraphs = input.text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 12px">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
  return [
    '<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#1d2327;max-width:560px;margin:24px auto;padding:0 16px">',
    `<h1 style="font-size:18px">${escapeHtml(input.siteTitle)}</h1>`,
    `<h2 style="font-size:15px;color:#50575e">${escapeHtml(input.subject)}</h2>`,
    paragraphs,
    `<hr style="border:0;border-top:1px solid #dcdcde"><p style="font-size:12px;color:#787c82">Sent by ${escapeHtml(input.siteTitle)} (OpenPress)</p>`,
    '</body></html>',
  ].join('');
}

export interface RequirementCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

export function evaluateRequirements(input: {
  nodeVersion: string;
  databaseUrlSet: boolean;
  databaseReachable: boolean;
  jwtSecretSet: boolean;
  uploadsWritable: boolean;
  smtpConfigured: boolean;
  redisConfigured: boolean;
}): RequirementCheck[] {
  const major = Number(input.nodeVersion.replace(/^v/, '').split('.')[0]) || 0;
  return [
    { id: 'node', label: 'Node.js 20+', ok: major >= 20, detail: input.nodeVersion, required: true },
    { id: 'database-url', label: 'DATABASE_URL set', ok: input.databaseUrlSet, detail: input.databaseUrlSet ? 'set' : 'missing', required: true },
    { id: 'database', label: 'PostgreSQL reachable', ok: input.databaseReachable, detail: input.databaseReachable ? 'connected' : 'unreachable', required: true },
    { id: 'jwt-secret', label: 'JWT_SECRET set', ok: input.jwtSecretSet, detail: input.jwtSecretSet ? 'set' : 'using dev fallback', required: true },
    { id: 'uploads', label: 'Uploads directory writable', ok: input.uploadsWritable, detail: input.uploadsWritable ? 'writable' : 'not writable', required: false },
    { id: 'smtp', label: 'SMTP configured', ok: input.smtpConfigured, detail: input.smtpConfigured ? 'configured' : 'mail will queue only', required: false },
    { id: 'redis', label: 'Redis configured', ok: input.redisConfigured, detail: input.redisConfigured ? 'configured' : 'memory cache + DB queue', required: false },
  ];
}

/** Retention cutoff; 0/negative days means keep forever (null). */
export function retentionCutoff(days: unknown, now = new Date()): Date | null {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(now.getTime() - Math.min(n, 3650) * 86_400_000);
}

export function clampRetentionDays(days: unknown): number {
  const n = Math.floor(Number(days));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 3650);
}

/**
 * Parse a plugin/theme `languages/<locale>.json` catalog. Accepts either a
 * flat {key: text} map or {messages: {key: text}}. Anything else is ignored
 * entry-by-entry so a bad package file cannot break the admin.
 */
export function parsePackageCatalog(raw: unknown): Record<string, string> {
  const source =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? ((raw as Record<string, unknown>).messages ?? raw)
      : null;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source as Record<string, unknown>).slice(0, 2000)) {
    if (/^[a-zA-Z0-9_.:-]{1,80}$/.test(key) && typeof value === 'string' && value.length <= 2000) {
      out[key] = value;
    }
  }
  return out;
}

/** SPF/DKIM/DMARC guidance for the configured From domain (health screen). */
export function mailDnsGuidance(fromAddress: string): { domain: string; records: { type: string; host: string; value: string; purpose: string }[] } {
  const domain = (fromAddress.split('@')[1] ?? '').trim().toLowerCase() || 'example.com';
  return {
    domain,
    records: [
      { type: 'TXT', host: domain, value: 'v=spf1 include:_spf.your-smtp-provider.example -all', purpose: 'SPF: authorize your SMTP provider to send for this domain' },
      { type: 'TXT', host: `selector._domainkey.${domain}`, value: 'v=DKIM1; k=rsa; p=<public key from your SMTP provider>', purpose: 'DKIM: sign outgoing mail so receivers can verify it' },
      { type: 'TXT', host: `_dmarc.${domain}`, value: 'v=DMARC1; p=none; rua=mailto:dmarc@' + domain, purpose: 'DMARC: start in monitoring mode, tighten to quarantine/reject later' },
    ],
  };
}

/** Privacy policy starter text generated from actual site settings. */
export function privacyPolicyText(input: {
  siteTitle: string;
  siteUrl?: string;
  adminEmail?: string;
  commentsEnabled: boolean;
  registrationEnabled: boolean;
  cookieConsentEnabled: boolean;
  retentionCommentDays: number;
}): string {
  const contact = input.adminEmail || 'the site administrator';
  const lines = [
    `# Privacy Policy — ${input.siteTitle}`,
    '',
    `This policy explains what personal data ${input.siteTitle}${input.siteUrl ? ` (${input.siteUrl})` : ''} collects and why. Contact: ${contact}.`,
    '',
    '## What we collect',
    input.registrationEnabled
      ? '- Account data: name, email address and profile fields you provide when you register.'
      : '- Account data for site staff only; public registration is disabled.',
    input.commentsEnabled
      ? '- Comments: the name, email address and text you submit, plus your IP address and browser user agent for spam protection.'
      : '- Comments are disabled on this site.',
    '- Technical data: server logs and security events needed to operate and protect the site.',
    input.cookieConsentEnabled
      ? '- Cookies: essential cookies for sign-in and preferences; the consent banner records your choice.'
      : '- Cookies: essential cookies for sign-in and preferences only.',
    '',
    '## How long we keep it',
    input.retentionCommentDays > 0
      ? `- Spam/trashed comments are deleted after ${input.retentionCommentDays} days.`
      : '- Spam/trashed comments are kept until an administrator deletes them.',
    '- Account data is kept while your account exists.',
    '',
    '## Your rights',
    'You may request an export of your personal data, or its erasure, from the privacy request form or by contacting us. We confirm every request by email before acting on it.',
    '',
    '_Generated by OpenPress from current site settings — review and adapt it to your jurisdiction before publishing._',
  ];
  return lines.join('\n');
}

export interface DebugLogEntry {
  at: string;
  level: 'error' | 'warn';
  message: string;
  path?: string;
  status?: number;
}

/** Bounded in-memory ring buffer for recent API errors (admin log viewer). */
export class DebugLog {
  private entries: DebugLogEntry[] = [];
  constructor(private capacity = 200) {}
  record(entry: Omit<DebugLogEntry, 'at'>) {
    this.entries.push({
      at: new Date().toISOString(),
      level: entry.level,
      message: String(redact(entry.message)).slice(0, 1000),
      path: entry.path?.slice(0, 300),
      status: entry.status,
    });
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }
  list(limit = 100): DebugLogEntry[] {
    return this.entries.slice(-Math.min(limit, this.capacity)).reverse();
  }
  clear() {
    this.entries = [];
  }
}
