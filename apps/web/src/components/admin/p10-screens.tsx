'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/client-api';
import { useI18n } from '@/lib/i18n';
import { Screen } from '@/components/admin/screen';
import { Button, Input, Label, Textarea } from '@/components/ui';

function Notice({ kind, children }: { kind: 'error' | 'success'; children: React.ReactNode }) {
  return (
    <p role="status" className={kind === 'error' ? 'op-notice op-notice-error' : 'op-notice'}>
      {children}
    </p>
  );
}

interface PrivacyRequest {
  id: string; email: string; kind: string; status: string; createdAt: string;
}

export function PrivacyScreen() {
  const { t } = useI18n();
  const [requests, setRequests] = useState<PrivacyRequest[]>([]);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [policy, setPolicy] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    const [rows, loaded] = await Promise.all([
      api<PrivacyRequest[]>('/privacy/requests'),
      api<Record<string, unknown>>('/settings'),
    ]);
    setRequests(rows);
    setSettings(loaded);
  }, []);

  useEffect(() => {
    void (async () => {
      try { await load(); } catch (e) { setError(e instanceof Error ? e.message : 'Could not load privacy requests'); }
    })();
  }, [load]);

  async function act(id: string, action: 'complete' | 'reject') {
    setError('');
    try {
      await api(`/privacy/requests/${id}/${action}`, { method: 'POST', body: '{}' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed');
    }
  }

  async function saveSettings() {
    setError('');
    setSaved(false);
    try {
      await api('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          cookieConsentEnabled: settings.cookieConsentEnabled === true,
          cookieConsentText: String(settings.cookieConsentText ?? ''),
          retentionCommentDays: Number(settings.retentionCommentDays) || 0,
          retentionTrashDays: Number(settings.retentionTrashDays) || 0,
          retentionLogDays: Number(settings.retentionLogDays) || 0,
        }),
      });
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    }
  }

  return (
    <Screen title={t('privacy.title')} help="Personal-data export/erase requests, cookie consent, retention and the privacy policy generator.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">{t('settings.saved')}</Notice> : null}
      <h2>{t('privacy.requests')}</h2>
      {requests.length === 0 ? <p>No requests yet. Visitors request from /privacy.</p> : (
        <table className="op-list-table">
          <thead><tr><th>Email</th><th>Kind</th><th>Status</th><th>Requested</th><th>Actions</th></tr></thead>
          <tbody>
            {requests.map((row) => (
              <tr key={row.id}>
                <td>{row.email}</td><td>{row.kind}</td><td>{row.status}</td>
                <td>{new Date(row.createdAt).toLocaleString()}</td>
                <td>
                  {row.status === 'CONFIRMED' ? (
                    <>
                      <Button type="button" onClick={() => act(row.id, 'complete')}>Complete</Button>{' '}
                      <Button type="button" variant="secondary" onClick={() => act(row.id, 'reject')}>Reject</Button>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>{t('privacy.cookieConsent')}</h2>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.cookieConsentEnabled === true}
          onChange={(e) => setSettings({ ...settings, cookieConsentEnabled: e.target.checked })}
        />
        Show the cookie consent banner on the public site
      </label>
      <Label>Banner text</Label>
      <Textarea
        aria-label="Banner text"
        value={String(settings.cookieConsentText ?? '')}
        onChange={(e) => setSettings({ ...settings, cookieConsentText: e.target.value })}
      />
      <h2>{t('privacy.retention')}</h2>
      {([
        ['retentionCommentDays', 'Delete spam/trashed comments after (days, 0 = never)'],
        ['retentionTrashDays', 'Delete trashed content after (days, 0 = never)'],
        ['retentionLogDays', 'Delete mail/error logs after (days, 0 = never)'],
      ] as const).map(([key, label]) => (
        <div key={key}>
          <Label>{label}</Label>
          <Input
            aria-label={label}
            type="number"
            min={0}
            value={String(settings[key] ?? 0)}
            onChange={(e) => setSettings({ ...settings, [key]: Number(e.target.value) })}
          />
        </div>
      ))}
      <p>
        <Button type="button" onClick={saveSettings}>{t('settings.save')}</Button>{' '}
        <Button
          type="button"
          variant="secondary"
          onClick={() => api('/privacy/retention/run', { method: 'POST', body: '{}' }).then(() => setSaved(true)).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Retention failed'))}
        >
          Run retention now
        </Button>
      </p>
      <h2>Privacy policy generator</h2>
      <Button
        type="button"
        variant="secondary"
        onClick={() => api<{ text: string }>('/privacy/policy').then((d) => setPolicy(d.text)).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not generate'))}
      >
        Generate policy text
      </Button>
      {policy ? <Textarea aria-label="Generated privacy policy" rows={18} value={policy} readOnly /> : null}
    </Screen>
  );
}

interface EmailSettings {
  mailFromName: string; mailFromAddress: string; smtpHost: string; smtpPort: number;
  smtpUser: string; smtpSecure: boolean; smtpPasswordSet: boolean;
  dnsGuidance: { domain: string; records: { type: string; host: string; value: string; purpose: string }[] };
}

export function EmailScreen() {
  const { t } = useI18n();
  const [form, setForm] = useState<Partial<EmailSettings>>({});
  const [password, setPassword] = useState('');
  const [log, setLog] = useState<Record<string, unknown>[]>([]);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  const load = useCallback(async () => {
    const [loaded, rows] = await Promise.all([
      api<EmailSettings>('/email/settings'),
      api<Record<string, unknown>[]>('/email/log?limit=50'),
    ]);
    setForm(loaded);
    setLog(rows);
  }, []);

  useEffect(() => {
    void (async () => {
      try { await load(); } catch (e) { setError(e instanceof Error ? e.message : 'Could not load email settings'); }
    })();
  }, [load]);

  async function save() {
    setError('');
    try {
      const loaded = await api<EmailSettings>('/email/settings', {
        method: 'PUT',
        body: JSON.stringify({ ...form, smtpPassword: password || undefined }),
      });
      setForm(loaded);
      setPassword('');
      setSaved(t('settings.saved'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    }
  }

  const field = (key: keyof EmailSettings, label: string, type = 'text') => (
    <div>
      <Label>{label}</Label>
      <Input
        aria-label={label}
        type={type}
        value={String(form[key] ?? '')}
        onChange={(e) => setForm({ ...form, [key]: type === 'number' ? Number(e.target.value) : e.target.value })}
      />
    </div>
  );

  return (
    <Screen title={t('email.title')} help="Outgoing mail identity and SMTP. The password is stored encrypted and never shown again.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">{saved}</Notice> : null}
      {field('mailFromName', t('email.fromName'))}
      {field('mailFromAddress', t('email.fromAddress'))}
      {field('smtpHost', 'SMTP host')}
      {field('smtpPort', 'SMTP port', 'number')}
      {field('smtpUser', 'SMTP user')}
      <div>
        <Label>SMTP password {form.smtpPasswordSet ? '(set — leave blank to keep)' : ''}</Label>
        <Input aria-label="SMTP password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={form.smtpSecure === true}
          onChange={(e) => setForm({ ...form, smtpSecure: e.target.checked })}
        />
        Implicit TLS (usually port 465)
      </label>
      <p>
        <Button type="button" onClick={save}>{t('settings.save')}</Button>{' '}
        <Button
          type="button"
          variant="secondary"
          onClick={() => api('/email/test', { method: 'POST', body: '{}' }).then(() => { setSaved('Test email queued/sent.'); return load(); }).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Test failed'))}
        >
          {t('email.testSend')}
        </Button>
      </p>
      {form.dnsGuidance ? (
        <>
          <h2>SPF / DKIM / DMARC for {form.dnsGuidance.domain}</h2>
          <ul>
            {form.dnsGuidance.records.map((record) => (
              <li key={record.host}>
                <strong>{record.type} {record.host}</strong> — {record.purpose}
                <br /><code>{record.value}</code>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <h2>{t('email.log')}</h2>
      {log.length === 0 ? <p>No mail yet.</p> : (
        <table className="op-list-table">
          <thead><tr><th>To</th><th>Subject</th><th>Status</th><th>When</th><th>Error</th></tr></thead>
          <tbody>
            {log.map((row) => (
              <tr key={String(row.id)}>
                <td>{String(row.toAddress ?? '')}</td>
                <td>{String(row.subject ?? '')}</td>
                <td>{String(row.status ?? '')}</td>
                <td>{row.createdAt ? new Date(String(row.createdAt)).toLocaleString() : ''}</td>
                <td>{String(row.error ?? '')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Screen>
  );
}

interface RecoveryStatus {
  errors: { id: string; pluginId: string; message: string; context: string; createdAt: string }[];
  paused: { pluginId: string; reason: string; pausedAt: string }[];
  safeMode: boolean;
}

export function RecoveryScreen() {
  const { t } = useI18n();
  const [status, setStatus] = useState<RecoveryStatus | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setStatus(await api<RecoveryStatus>('/recovery'));
  }, []);

  useEffect(() => {
    // A recovery link lands here with ?token= — redeem before loading.
    const token = new URLSearchParams(window.location.search).get('token');
    (async () => {
      if (token) {
        try {
          await api('/recovery/redeem', { method: 'POST', body: JSON.stringify({ token }) });
          setNotice('Recovery link accepted: errored plugins paused, safe mode on. Restart the API to apply.');
          window.history.replaceState(null, '', window.location.pathname);
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Recovery link failed');
        }
      }
      await load();
    })().catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not load recovery status'));
  }, [load]);

  async function act(path: string, body: Record<string, unknown>, message: string) {
    setError('');
    try {
      await api(path, { method: 'POST', body: JSON.stringify(body) });
      setNotice(message);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed');
    }
  }

  return (
    <Screen title={t('recovery.title')} help="Plugins that failed to load, paused plugins and safe mode. Changes apply on the next API restart.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {notice ? <Notice kind="success">{notice}</Notice> : null}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={status?.safeMode === true}
          onChange={(e) => act('/recovery/safe-mode', { enabled: e.target.checked }, 'Safe mode updated; restart the API to apply.')}
        />
        {t('recovery.safeMode')}
      </label>
      <p>
        <Button type="button" variant="secondary" onClick={() => act('/recovery/send-link', {}, 'Recovery link emailed to the admin address.')}>
          Email me a recovery link
        </Button>
      </p>
      <h2>Unresolved plugin errors</h2>
      {!status?.errors.length ? <p>None.</p> : (
        <ul>
          {status.errors.map((row) => (
            <li key={row.id}>
              <strong>{row.pluginId}</strong> ({row.context}, {new Date(row.createdAt).toLocaleString()}): {row.message}{' '}
              <Button type="button" variant="secondary" onClick={() => act('/recovery/pause', { pluginId: row.pluginId }, `${row.pluginId} paused; restart the API to apply.`)}>
                Pause
              </Button>
            </li>
          ))}
        </ul>
      )}
      <h2>{t('recovery.paused')}</h2>
      {!status?.paused.length ? <p>None.</p> : (
        <ul>
          {status.paused.map((row) => (
            <li key={row.pluginId}>
              <strong>{row.pluginId}</strong> — {row.reason}{' '}
              <Button type="button" variant="secondary" onClick={() => act('/recovery/resume', { pluginId: row.pluginId }, `${row.pluginId} resumed; restart the API to apply.`)}>
                {t('recovery.resume')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <DebugPanel />
    </Screen>
  );
}

function DebugPanel() {
  const [debug, setDebug] = useState<{ debugMode: boolean; cache: { backend: string; memoryEntries: number }; entries: { at: string; message: string; path?: string; status?: number }[] } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setDebug(await api('/debug'));
  }, []);
  useEffect(() => {
    void (async () => { try { await load(); } catch { /* debug panel is best-effort */ } })();
  }, [load]);
  return (
    <>
      <h2>Debug mode &amp; object cache</h2>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={debug?.debugMode === true}
          onChange={(e) =>
            api('/debug', { method: 'POST', body: JSON.stringify({ enabled: e.target.checked }) })
              .then(load)
              .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Failed'))
          }
        />
        Collect recent API errors (redacted, in memory only)
      </label>
      <p>
        Cache backend: {debug?.cache.backend ?? '…'} ({debug?.cache.memoryEntries ?? 0} memory entries){' '}
        <Button
          type="button"
          variant="secondary"
          onClick={() => api('/cache/flush', { method: 'POST', body: '{}' }).then(load).catch((err: unknown) => setError(err instanceof Error ? err.message : 'Flush failed'))}
        >
          Flush cache
        </Button>
      </p>
      {debug?.entries.length ? (
        <ul>
          {debug.entries.map((entry, index) => (
            <li key={`${entry.at}-${index}`}>
              {new Date(entry.at).toLocaleString()} [{entry.status ?? ''}] {entry.path ?? ''} — {entry.message}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
