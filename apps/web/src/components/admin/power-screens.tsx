'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { startRegistration } from '@simplewebauthn/browser';
import type { Media, SiteSettings } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { Button, Input, Label, Textarea } from '@/components/ui';
import { Notice, Screen, useSiteSettings } from '@/components/admin/screen';
import { useStepUp } from '@/components/admin/step-up';

type PostType = { slug: string; label: string; singular: string; builtin: boolean; public: boolean };
type Taxonomy = { slug: string; label: string; singular: string; hierarchical: boolean; builtin: boolean };
type Term = { id: string; name: string; slug: string };
type FieldGroup = { id: string; title: string; postTypes: string[]; fields: { id: string; key: string; label: string; type: string }[] };
type Pattern = { id: string; title: string; synced: boolean };
type Webhook = { id: string; name: string; url: string; events: string[]; active: boolean };
type Session = { id: string; userAgent?: string | null; ip?: string | null; createdAt: string; revokedAt?: string | null };
type ApiKey = { id: string; name: string; prefix: string; scopes: string[]; createdAt: string };
type Passkey = { id: string; transports?: string[] | null; createdAt: string };

export function PostTypesScreen() {
  const [rows, setRows] = useState<PostType[]>([]);
  const [slug, setSlug] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  function load() {
    return api<PostType[]>('/modeling/post-types').then(setRows);
  }
  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : 'Could not load post types'));
  }, []);
  return (
    <Screen title="Post Types" help="Register a public type such as book or event. Posts and pages stay built in.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <form
        className="mb-4 flex flex-wrap gap-2"
        onSubmit={async (event) => {
          event.preventDefault();
          setError('');
          try {
            await api('/modeling/post-types', { method: 'POST', body: JSON.stringify({ slug, label, singular: label }) });
            setSlug('');
            setLabel('');
            await load();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not register that type');
          }
        }}
      >
        <Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="book" aria-label="Slug" />
        <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Books" aria-label="Label" />
        <Button type="submit">Add post type</Button>
      </form>
      <table className="op-list">
        <thead>
          <tr><th>Label</th><th>Slug</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.slug}>
              <td>{row.label}</td>
              <td>{row.slug}</td>
              <td>
                {row.builtin ? 'Built-in' : (
                  <button
                    type="button"
                    className="is-delete"
                    onClick={() => {
                      if (!confirm(`Delete the ${row.label} post type?`)) return;
                      setError('');
                      api(`/modeling/post-types/${encodeURIComponent(row.slug)}`, { method: 'DELETE' })
                        .then(load)
                        .catch((err) => setError(err instanceof Error ? err.message : 'Could not delete the post type'));
                    }}
                  >
                    Delete
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Screen>
  );
}

export function TaxonomiesScreen() {
  const [rows, setRows] = useState<Taxonomy[]>([]);
  const [terms, setTerms] = useState<Term[]>([]);
  const [slug, setSlug] = useState('');
  const [label, setLabel] = useState('');
  const [active, setActive] = useState('');
  const [termName, setTermName] = useState('');
  const [error, setError] = useState('');
  function load() {
    return api<Taxonomy[]>('/modeling/taxonomies').then(setRows);
  }
  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : 'Could not load taxonomies'));
  }, []);
  useEffect(() => {
    if (!active || active === 'category' || active === 'post_tag') return;
    api<Term[]>(`/modeling/taxonomies/${encodeURIComponent(active)}/terms`)
      .then(setTerms)
      .catch((err) => {
        console.error('Could not load taxonomy terms', err);
        setTerms([]);
        setError(err instanceof Error ? err.message : 'Could not load terms');
      });
  }, [active]);
  return (
    <Screen title="Taxonomies" help="Categories and tags stay on their own screens. Custom taxonomies get terms here.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <form
        className="mb-4 flex flex-wrap gap-2"
        onSubmit={async (event) => {
          event.preventDefault();
          setError('');
          try {
            await api('/modeling/taxonomies', { method: 'POST', body: JSON.stringify({ slug, label, hierarchical: false }) });
            setSlug('');
            setLabel('');
            await load();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not register that taxonomy');
          }
        }}
      >
        <Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="genre" aria-label="Slug" />
        <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Genres" aria-label="Label" />
        <Button type="submit">Add taxonomy</Button>
      </form>
      <ul className="mb-4 space-y-1">
        {rows.map((row) => (
          <li key={row.slug}>
            <button type="button" onClick={() => { setActive(row.slug); setTerms([]); }}>{row.label} ({row.slug})</button>
            {row.builtin ? null : (
              <button
                type="button"
                className="ml-2 text-[#b32d2e]"
                onClick={() => {
                  if (!confirm(`Delete the ${row.label} taxonomy?`)) return;
                  setError('');
                  api(`/modeling/taxonomies/${encodeURIComponent(row.slug)}`, { method: 'DELETE' })
                    .then(load)
                    .catch((err) => setError(err instanceof Error ? err.message : 'Could not delete the taxonomy'));
                }}
              >
                Delete
              </button>
            )}
          </li>
        ))}
      </ul>
      {active && active !== 'category' && active !== 'post_tag' ? (
        <form
          className="flex gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            setError('');
            try {
              await api(`/modeling/taxonomies/${encodeURIComponent(active)}/terms`, { method: 'POST', body: JSON.stringify({ name: termName }) });
              setTermName('');
              setTerms(await api<Term[]>(`/modeling/taxonomies/${encodeURIComponent(active)}/terms`));
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Could not add the term');
            }
          }}
        >
          <Input value={termName} onChange={(e) => setTermName(e.target.value)} placeholder="Term name" aria-label="Term name" />
          <Button type="submit">Add term</Button>
          <ul>{terms.map((term) => <li key={term.id}>{term.name}</li>)}</ul>
        </form>
      ) : null}
    </Screen>
  );
}

export function FieldGroupsScreen() {
  const [rows, setRows] = useState<FieldGroup[]>([]);
  const [title, setTitle] = useState('');
  const [keyName, setKeyName] = useState('');
  const [label, setLabel] = useState('');
  const [groupId, setGroupId] = useState('');
  const [error, setError] = useState('');
  function load() {
    return api<FieldGroup[]>('/modeling/field-groups').then((next) => {
      setRows(next);
      setGroupId((current) => current || next[0]?.id || '');
    });
  }
  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : 'Could not load field groups'));
  }, []);
  return (
    <Screen title="Field Groups" help="Fields are stored as content meta and shown on the post editor for the post type.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <form
        className="mb-4 flex gap-2"
        onSubmit={async (event) => {
          event.preventDefault();
          setError('');
          try {
            await api('/modeling/field-groups', { method: 'POST', body: JSON.stringify({ title, postTypes: ['post'] }) });
            setTitle('');
            await load();
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not add the group');
          }
        }}
      >
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Group title" aria-label="Group title" />
        <Button type="submit">Add group</Button>
      </form>
      {rows.map((group) => (
        <div key={group.id} className="mb-4 border border-[#c3c4c7] bg-white p-3">
          <strong>{group.title}</strong>
          <ul>{group.fields.map((field) => <li key={field.id}>{field.label} ({field.key}, {field.type})</li>)}</ul>
          {groupId === group.id || true ? (
            <form
              className="mt-2 flex flex-wrap gap-2"
              onSubmit={async (event) => {
                event.preventDefault();
                setError('');
                try {
                  await api(`/modeling/field-groups/${encodeURIComponent(group.id)}/fields`, { method: 'POST', body: JSON.stringify({ key: keyName, label, type: 'text' }) });
                  setKeyName('');
                  setLabel('');
                  await load();
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not add the field');
                }
              }}
            >
              <Input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="field_key" aria-label="Field key" />
              <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label" aria-label="Field label" />
              <Button type="submit">Add text field</Button>
            </form>
          ) : null}
        </div>
      ))}
    </Screen>
  );
}

export function PatternsScreen() {
  const [rows, setRows] = useState<Pattern[]>([]);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [synced, setSynced] = useState(false);
  const [error, setError] = useState('');
  function load() {
    return api<Pattern[]>('/modeling/patterns').then(setRows);
  }
  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : 'Could not load patterns'));
  }, []);
  return (
    <Screen title="Patterns" help="Reusable block patterns. Synced patterns stay linked and expand on the public site.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <form className="mb-4 space-y-2" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        try {
        await api('/modeling/patterns', {
          method: 'POST',
          body: JSON.stringify({
            title,
            synced,
            content: [{ id: 'p', type: 'paragraph', props: {}, content: [{ type: 'text', text: body, styles: {} }], children: [] }],
          }),
        });
        setTitle('');
        setBody('');
        await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not save the pattern');
        }
      }}>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Pattern name" aria-label="Pattern name" />
        <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} placeholder="Paragraph text" aria-label="Paragraph text" />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={synced} onChange={(e) => setSynced(e.target.checked)} /> Synced pattern</label>
        <Button type="submit">Save pattern</Button>
      </form>
      <ul>{rows.map((row) => <li key={row.id}>{row.title}{row.synced ? ' · synced' : ''}</li>)}</ul>
    </Screen>
  );
}

export function SeoSettingsScreen() {
  const { settings, setSettings, save, saved, error } = useSettingsForm();
  if (!settings) {
    return (
      <Screen title="SEO">
        {error ? <Notice kind="error">{error}</Notice> : <p>Loading…</p>}
      </Screen>
    );
  }
  return (
    <Screen title="SEO">
      <form onSubmit={save} className="max-w-xl space-y-3">
        {error ? <Notice kind="error">{error}</Notice> : null}
        {saved ? <Notice kind="success">Saved.</Notice> : null}
        <label className="flex items-center gap-2"><input type="checkbox" checked={settings.blogPublic !== false} onChange={(e) => setSettings({ ...settings, blogPublic: e.target.checked })} /> Allow search engines to index this site</label>
        <Label>Default Open Graph image</Label>
        <Input aria-label="Default Open Graph image" value={String(settings.defaultOgImage ?? '')} onChange={(e) => setSettings({ ...settings, defaultOgImage: e.target.value })} />
        <Label>Twitter site</Label>
        <Input aria-label="Twitter site" value={String(settings.twitterSite ?? '')} onChange={(e) => setSettings({ ...settings, twitterSite: e.target.value })} placeholder="@site" />
        <Button type="submit">Save changes</Button>
      </form>
    </Screen>
  );
}

export function LanguagesScreen() {
  const { settings, setSettings, save, saved, error: settingsError } = useSettingsForm();
  const [error, setError] = useState('');
  const [rows, setRows] = useState<{ locale: string; key: string; value: string }[]>([]);
  const [messages, setMessages] = useState<{ locale: string; domain: string; context: string; msgid: string; msgstr: string; msgstrPlural: string }[]>([]);
  const [poNote, setPoNote] = useState('');
  const [locale, setLocale] = useState('en');
  const [keyName, setKeyName] = useState('nav.search');
  const [value, setValue] = useState('');
  useEffect(() => {
    api<typeof rows>('/i18n')
      .then(setRows)
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load strings'));
    api<typeof messages>('/i18n/messages')
      .then(setMessages)
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load messages'));
  }, []);
  return (
    <Screen title="Languages" help="Per-post translations are edited on the post. This catalog is the admin string foundation. RTL locales set dir=rtl on the public site.">
      {error || settingsError ? <Notice kind="error">{error || settingsError}</Notice> : null}
      {settings ? (
        <form onSubmit={save} className="mb-4 flex items-end gap-2">
          <label>Site language<Input value={String(settings.siteLanguage ?? 'en')} onChange={(e) => setSettings({ ...settings, siteLanguage: e.target.value })} /></label>
          <Button type="submit">Save</Button>
          {saved ? <span>Saved.</span> : null}
        </form>
      ) : null}
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        try {
          await api('/i18n', { method: 'PUT', body: JSON.stringify({ locale, key: keyName, value }) });
          setRows(await api('/i18n'));
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not save the string');
        }
      }}>
        <Input value={locale} onChange={(e) => setLocale(e.target.value)} aria-label="Locale" />
        <Input value={keyName} onChange={(e) => setKeyName(e.target.value)} aria-label="Key" />
        <Input value={value} onChange={(e) => setValue(e.target.value)} aria-label="Value" />
        <Button type="submit">Save string</Button>
      </form>
      <ul>{rows.map((row) => <li key={`${row.locale}:${row.key}`}>{row.locale} · {row.key}: {row.value}</li>)}</ul>
      <h2 className="mb-2 mt-6">Gettext</h2>
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        const data = new FormData(event.currentTarget);
        try {
        await api('/i18n/messages', {
          method: 'PUT',
          body: JSON.stringify({
            locale: String(data.get('glocale') ?? 'en'),
            domain: String(data.get('domain') ?? 'openpress'),
            context: String(data.get('context') ?? ''),
            msgid: String(data.get('msgid') ?? ''),
            msgidPlural: String(data.get('plural') ?? ''),
            msgstr: String(data.get('msgstr') ?? ''),
            msgstrPlural: String(data.get('msgstrPlural') ?? ''),
          }),
        });
        setMessages(await api('/i18n/messages'));
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not save the message');
        }
      }}>
        <Input name="glocale" defaultValue="en" aria-label="Gettext locale" />
        <Input name="domain" defaultValue="openpress" aria-label="Domain" />
        <Input name="context" placeholder="context" aria-label="Context" />
        <Input name="msgid" placeholder="msgid" aria-label="Message" required />
        <Input name="plural" placeholder="msgid plural" aria-label="Plural" />
        <Input name="msgstr" placeholder="translation" aria-label="Translation" />
        <Input name="msgstrPlural" placeholder="plural translation" aria-label="Plural translation" />
        <Button type="submit">Save message</Button>
      </form>
      <form className="mb-4 flex flex-wrap items-end gap-2" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        const data = new FormData(event.currentTarget);
        const file = data.get('po');
        try {
          const source = file instanceof File ? await file.text() : '';
          const result = await api<{ imported: number; json: unknown }>('/i18n/compile', {
            method: 'POST',
            body: JSON.stringify({ locale: String(data.get('polocale') ?? 'en'), domain: String(data.get('podomain') ?? 'openpress'), source }),
          });
          setMessages(await api('/i18n/messages'));
          setPoNote(`Imported ${result.imported} messages and compiled JSON plus a .mo file.`);
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not compile the .po file');
        }
      }}>
        <Input name="polocale" defaultValue="en" aria-label="PO locale" />
        <Input name="podomain" defaultValue="openpress" aria-label="PO domain" />
        <input name="po" type="file" accept=".po,text/plain" aria-label="PO file" />
        <Button type="submit">Compile .po</Button>
      </form>
      {poNote ? <p className="mb-2 text-[13px]">{poNote}</p> : null}
      <ul>
        {messages.map((row) => (
          <li key={`${row.locale}:${row.domain}:${row.context}:${row.msgid}`}>
            {row.locale} · {row.domain} · {row.msgid} → {row.msgstr}
            {row.msgstrPlural ? ` / ${row.msgstrPlural}` : ''}
          </li>
        ))}
      </ul>
    </Screen>
  );
}

export function WebhooksScreen() {
  const [rows, setRows] = useState<Webhook[]>([]);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  function load() { return api<Webhook[]>('/webhooks').then(setRows); }
  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : 'Could not load webhooks'));
  }, []);
  return (
    <Screen title="Webhooks" help="Deliveries include an X-OpenPress-Signature header, sha256 of the JSON body.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {secret ? <Notice kind="success">Signing secret (shown once): {secret}</Notice> : null}
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        try {
          const created = await api<Webhook & { secret: string }>('/webhooks', { method: 'POST', body: JSON.stringify({ name, url, events: ['content.published', 'comment.created'] }) });
          setSecret(created.secret);
          setName('');
          setUrl('');
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not add the webhook');
        }
      }}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Webhook name" />
        <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hook" aria-label="Webhook URL" />
        <Button type="submit">Add webhook</Button>
      </form>
      <ul>{rows.map((row) => (
        <li key={row.id}>
          {row.name} → {row.url}{' '}
          <button
            type="button"
            className="is-delete"
            onClick={() => {
              if (!confirm(`Delete the ${row.name} webhook?`)) return;
              setError('');
              api(`/webhooks/${encodeURIComponent(row.id)}`, { method: 'DELETE' })
                .then(load)
                .catch((err) => setError(err instanceof Error ? err.message : 'Could not delete the webhook'));
            }}
          >
            Delete
          </button>
        </li>
      ))}</ul>
    </Screen>
  );
}

export function AssistantScreen() {
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  return (
    <Screen title="Assistant" help="Plugins can replace this with the assistant.complete filter. The default provider is a stub unless AI_PROVIDER=openai.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <form className="max-w-xl space-y-2" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        try {
          const result = await api<{ text?: string; provider?: string }>('/assistant/complete', { method: 'POST', body: JSON.stringify({ prompt }) });
          setAnswer(`${result.provider ?? 'stub'}: ${result.text ?? ''}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : 'The assistant request failed');
        }
      }}>
        <Textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} placeholder="Summarize the latest post" aria-label="Prompt" />
        <Button type="submit">Ask</Button>
      </form>
      {answer ? <p className="mt-3 whitespace-pre-wrap">{answer}</p> : null}
    </Screen>
  );
}

export function SecurityScreen() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [keyName, setKeyName] = useState('Editorial');
  const [providers, setProviders] = useState<{ google?: boolean; github?: boolean }>({});
  const [linking, setLinking] = useState('');
  const { requestStepUp, stepUpDialog } = useStepUp();
  function load() {
    return Promise.all([
      api<Session[]>('/auth/sessions'),
      api<ApiKey[]>('/auth/api-keys'),
      api<Passkey[]>('/auth/passkeys'),
    ]).then(([nextSessions, nextKeys, nextPasskeys]) => {
      setSessions(nextSessions);
      setKeys(nextKeys);
      setPasskeys(Array.isArray(nextPasskeys) ? nextPasskeys : []);
    });
  }
  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : 'Could not load sessions and API keys'));
    api<{ google?: boolean; github?: boolean }>('/auth/oauth/providers')
      .then(setProviders)
      .catch((err) => {
        console.error('Could not load sign-in providers:', err);
      });
    // Set before leaving for the provider in linkProvider(); the OAuth
    // callback signs this same account back in and the login page sends
    // the browser here, so this is where the confirmation belongs.
    const linked = window.sessionStorage.getItem('op_oauth_link');
    if (linked) {
      window.sessionStorage.removeItem('op_oauth_link');
      const timer = window.setTimeout(() => {
        setMessage(`${linked === 'github' ? 'GitHub' : 'Google'} is now linked to your account.`);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, []);

  // Link a provider to the signed-in account. The API binds the flow to
  // this user in the signed state token (email matching never attaches
  // a provider to a privileged account); the callback then returns via
  // the login page fragment exchange, signing this account back in.
  async function linkProvider(provider: 'google' | 'github') {
    setError('');
    setMessage('');
    setLinking(provider);
    try {
      // api() fetches with credentials: 'include', which stores the
      // HttpOnly state cookie the callback requires.
      const start = await api<{ url: string }>(
        `/auth/oauth/${encodeURIComponent(provider)}/link`,
        { method: 'POST' },
      );
      const url = new URL(start.url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error('The sign-in provider returned an invalid URL');
      }
      window.sessionStorage.setItem('op_oauth_link', provider);
      window.location.href = url.toString();
    } catch (err) {
      window.sessionStorage.removeItem('op_oauth_link');
      setError(err instanceof Error ? err.message : 'Could not start linking. Try again.');
      setLinking('');
    }
  }
  return (
    <Screen title="Security" help="Authenticator app, passkeys, sessions, and scoped API keys. Application passwords stay on the profile form.">
      {stepUpDialog}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}
      {providers.google || providers.github ? (
        <>
          <h2 className="mb-2 text-base">Linked sign-in accounts</h2>
          <p className="op-description mb-2">
            Link Google or GitHub so you can sign in with it. You will be sent to the provider
            and signed back in here when it finishes.
          </p>
          <div className="mb-4 flex flex-wrap gap-2">
            {providers.google ? (
              <Button
                type="button"
                variant="secondary"
                disabled={linking !== ''}
                onClick={() => linkProvider('google')}
              >
                {linking === 'google' ? 'Opening Google…' : 'Link Google'}
              </Button>
            ) : null}
            {providers.github ? (
              <Button
                type="button"
                variant="secondary"
                disabled={linking !== ''}
                onClick={() => linkProvider('github')}
              >
                {linking === 'github' ? 'Opening GitHub…' : 'Link GitHub'}
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
      <h2 className="mb-2 text-base">Two-factor authentication</h2>
      <div className="mb-4 flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={async () => {
          const proof = await requestStepUp('set up an authenticator app');
          if (!proof) return;
          setError('');
          try {
            const setup = await api<{ secret: string; otpauth: string }>('/auth/totp/setup', { method: 'POST', body: JSON.stringify(proof) });
            setSecret(`${setup.secret} ${setup.otpauth}`);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not start authenticator setup');
          }
        }}>Set up authenticator</Button>
        <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" aria-label="Authenticator code" />
        <Button type="button" onClick={async () => {
          setError('');
          try {
            await api('/auth/totp/confirm', { method: 'POST', body: JSON.stringify({ code }) });
            setCode('');
            setSecret('');
            setMessage('Authenticator enabled.');
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not confirm the authenticator');
          }
        }}>Confirm</Button>
        <Button type="button" variant="secondary" onClick={async () => {
          if (!confirm('Disable two-factor authentication for your account?')) return;
          const proof = await requestStepUp('disable two-factor authentication');
          if (!proof) return;
          setError('');
          try {
            await api('/auth/totp', { method: 'DELETE', body: JSON.stringify(proof) });
            setMessage('Authenticator removed.');
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not disable the authenticator');
          }
        }}>Disable</Button>
      </div>
      {secret ? <p className="mb-4 break-all text-sm">{secret}</p> : null}
      <h2 className="mb-2 text-base">Passkeys</h2>
      <ul className="mb-3">
        {passkeys.map((passkey) => (
          <li key={passkey.id}>
            Passkey added {new Date(passkey.createdAt).toLocaleString()}
            {passkey.transports?.length ? ` · ${passkey.transports.join(', ')}` : ''}
            <button
              type="button"
              className="ml-2 is-delete"
              onClick={async () => {
                if (!confirm('Delete this passkey? It will no longer sign you in.')) return;
                const proof = await requestStepUp('delete this passkey');
                if (!proof) return;
                setError('');
                try {
                  await api(`/auth/passkeys/${encodeURIComponent(passkey.id)}`, {
                    method: 'DELETE',
                    body: JSON.stringify(proof),
                  });
                  setMessage('Passkey deleted.');
                  await load();
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not delete the passkey');
                }
              }}
            >
              Delete
            </button>
          </li>
        ))}
        {passkeys.length === 0 ? <li className="op-description">No passkeys yet.</li> : null}
      </ul>
      <Button type="button" className="mb-4" variant="secondary" onClick={async () => {
        const proof = await requestStepUp('register a passkey');
        if (!proof) return;
        setError('');
        try {
          const options = await api<Record<string, unknown>>('/auth/passkeys/register/options', { method: 'POST', body: JSON.stringify(proof) });
          const response = await startRegistration({ optionsJSON: options as never });
          await api('/auth/passkeys/register/verify', { method: 'POST', body: JSON.stringify({ response }) });
          setMessage('Passkey saved on this device.');
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not register a passkey');
        }
      }}>Register a passkey</Button>
      <h2 className="mb-2 text-base">Sessions</h2>
      <ul className="mb-4">
        {sessions.map((session) => (
          <li key={session.id}>
            {new Date(session.createdAt).toLocaleString()} · {session.ip || 'unknown IP'} · {session.revokedAt ? 'revoked' : 'active'}
            {session.revokedAt ? null : (
              <button
                type="button"
                className="ml-2 is-delete"
                onClick={() => {
                  if (!confirm('Revoke this session? That device will be signed out.')) return;
                  setError('');
                  api(`/auth/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' })
                    .then(load)
                    .catch((err) => setError(err instanceof Error ? err.message : 'Could not revoke the session'));
                }}
              >
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
      <h2 className="mb-2 text-base">API keys</h2>
      {token ? <Notice kind="warning">Copy this key now. It is not shown again. {token}</Notice> : null}
      <form className="mb-3 flex gap-2" onSubmit={async (event) => {
        event.preventDefault();
        const proof = await requestStepUp('create an API key');
        if (!proof) return;
        setError('');
        try {
          const created = await api<{ token: string }>('/auth/api-keys', { method: 'POST', body: JSON.stringify({ name: keyName, scopes: ['content:read', 'content:write', 'media:read', 'mcp'], ...proof }) });
          setToken(created.token);
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not create the API key');
        }
      }}>
        <Input aria-label="API key name" value={keyName} onChange={(e) => setKeyName(e.target.value)} />
        <Button type="submit">Create key</Button>
      </form>
      <ul>
        {keys.map((key) => (
          <li key={key.id}>
            {key.name} · {key.prefix}… · {key.scopes.join(', ')}{' '}
            <button
              type="button"
              className="is-delete"
              onClick={() => {
                if (!confirm(`Revoke the ${key.name} API key? Anything using it will stop working.`)) return;
                setError('');
                api(`/auth/api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' })
                  .then(load)
                  .catch((err) => setError(err instanceof Error ? err.message : 'Could not revoke the API key'));
              }}
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
    </Screen>
  );
}

export function MediaEditScreen({ id }: { id: string }) {
  const router = useRouter();
  const [media, setMedia] = useState<Media | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [terms, setTerms] = useState<{ id: string; name: string }[]>([]);
  const [attached, setAttached] = useState<string[]>([]);
  useEffect(() => {
    api<Media>(`/media/${encodeURIComponent(id)}`)
      .then(setMedia)
      .catch((err) => {
        console.error('Could not load this media item', err);
        setError(err instanceof Error ? err.message : 'Media not found');
      });
  }, [id]);
  useEffect(() => {
    api<{ id: string; name: string }[]>(`/media/${encodeURIComponent(id)}/terms`)
      .then((rows) => setAttached(rows.map((row) => row.id)))
      .catch((err) => {
        console.error('Could not load attachment terms', err);
        setError(err instanceof Error ? err.message : 'Could not load attachment terms');
      });
    api<{ slug: string }[]>('/modeling/taxonomies')
      .then(async (taxonomies) => {
        const lists = await Promise.all(
          taxonomies.map((taxonomy) =>
            api<{ id: string; name: string }[]>(
              `/modeling/taxonomies/${encodeURIComponent(taxonomy.slug)}/terms`,
            ).catch((err) => {
              console.error(`Could not load terms for ${taxonomy.slug}`, err);
              return [];
            }),
          ),
        );
        setTerms(lists.flat());
      })
      .catch((err) => {
        console.error('Could not load taxonomies', err);
        setError(err instanceof Error ? err.message : 'Could not load taxonomies');
      });
  }, [id]);
  if (!media) return <Screen title="Edit media">{error ? <Notice kind="error">{error}</Notice> : <p>Loading…</p>}</Screen>;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!media) return;
    setError('');
    setMessage('');
    try {
      const updated = await api<Media>(`/media/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ alt: media.alt, caption: media.caption, focalX: media.focalX, focalY: media.focalY }),
      });
      setMedia(updated);
      setMessage('Saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this media item');
    }
  }

  async function transform(path: string, body: Record<string, unknown>, failure: string) {
    setError('');
    try {
      setMedia(await api<Media>(path, { method: 'POST', body: JSON.stringify(body) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : failure);
    }
  }
  return (
    <Screen title="Edit media">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}
      <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        {media.mimeType.startsWith('image/') || media.sizes?.thumbnail?.url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={media.mimeType.startsWith('image/') ? media.url : media.sizes?.thumbnail?.url}
            alt={media.alt ?? ''}
            style={{ objectPosition: `${(media.focalX ?? 0.5) * 100}% ${(media.focalY ?? 0.5) * 100}%` }}
            className="w-full object-cover"
          />
        ) : null}
        <form onSubmit={save} className="space-y-2">
          <Label>Alt text</Label>
          <Input aria-label="Alt text" value={media.alt ?? ''} onChange={(e) => setMedia({ ...media, alt: e.target.value })} />
          <Label>Caption</Label>
          <Input aria-label="Caption" value={media.caption ?? ''} onChange={(e) => setMedia({ ...media, caption: e.target.value })} />
          <Label>Focal point X ({media.focalX ?? 0.5})</Label>
          <input aria-label="Focal point X" type="range" min="0" max="1" step="0.01" value={media.focalX ?? 0.5} onChange={(e) => setMedia({ ...media, focalX: Number(e.target.value) })} />
          <Label>Focal point Y ({media.focalY ?? 0.5})</Label>
          <input aria-label="Focal point Y" type="range" min="0" max="1" step="0.01" value={media.focalY ?? 0.5} onChange={(e) => setMedia({ ...media, focalY: Number(e.target.value) })} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit">Update</Button>
            <Button type="button" variant="secondary" onClick={() => transform(`/media/${encodeURIComponent(id)}/transform`, { rotate: 90 }, 'Could not rotate the image')}>Rotate 90°</Button>
            <Button type="button" variant="secondary" onClick={() => transform(`/media/${encodeURIComponent(id)}/transform`, { flip: 'horizontal' }, 'Could not flip the image')}>Flip horizontal</Button>
            <Button type="button" variant="secondary" onClick={() => transform(`/media/${encodeURIComponent(id)}/transform`, { width: 1200 }, 'Could not resize the image')}>Resize to 1200px</Button>
            <Button type="button" variant="secondary" onClick={() => transform(`/media/${encodeURIComponent(id)}/regenerate`, {}, 'Could not regenerate sizes')}>Regenerate sizes</Button>
            {media.hasOriginal ? (
              <Button type="button" variant="secondary" onClick={() => transform(`/media/${encodeURIComponent(id)}/restore-original`, {}, 'Could not restore the original')}>Restore original</Button>
            ) : null}
            <Button type="button" variant="secondary" onClick={() => router.push('/admin/media')}>Back</Button>
          </div>
          <Label>Attachment terms</Label>
          <div className="flex flex-wrap gap-3 text-[13px]">
            {terms.map((term) => (
              <label key={term.id} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={attached.includes(term.id)}
                  onChange={(event) => {
                    const previous = attached;
                    const next = event.target.checked ? [...attached, term.id] : attached.filter((item) => item !== term.id);
                    setAttached(next);
                    setError('');
                    api(`/media/${encodeURIComponent(id)}/terms`, { method: 'PUT', body: JSON.stringify({ termIds: next }) }).catch((err) => {
                      console.error('Could not save attachment terms', err);
                      setAttached(previous);
                      setError(err instanceof Error ? err.message : 'Could not save attachment terms');
                    });
                  }}
                />
                {term.name}
              </label>
            ))}
            {terms.length === 0 ? <span className="text-[#646970]">No taxonomy terms yet.</span> : null}
          </div>
          {media.exif ? (
            <div className="text-[13px]">
              <Label>EXIF (admin only)</Label>
              <dl className="space-y-0.5">
                {(
                  [
                    ['Camera', [media.exif.make, media.exif.model].filter(Boolean).join(' ')],
                    ['Taken', media.exif.dateTimeOriginal ?? media.exif.dateTime],
                    ['Exposure', media.exif.exposureTime],
                    ['Aperture', media.exif.fNumber ? `f/${media.exif.fNumber}` : undefined],
                    ['ISO', media.exif.iso],
                    ['Focal length', media.exif.focalLengthMm ? `${media.exif.focalLengthMm}mm` : undefined],
                    ['Software', media.exif.software],
                    ['GPS in file', media.exif.gpsPresent ? 'Yes (coordinates never stored or shown)' : undefined],
                  ] as [string, string | number | undefined][]
                )
                  .filter(([, value]) => value !== undefined && value !== '')
                  .map(([label, value]) => (
                    <div key={label} className="flex justify-between gap-2">
                      <dt className="text-[#646970]">{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
              </dl>
            </div>
          ) : null}
          {media.srcset ? <p className="break-all text-xs text-[#646970]">srcset: {media.srcset}</p> : null}
        </form>
      </div>
    </Screen>
  );
}

function useSettingsForm() {
  const state = useSiteSettings();
  return state;
}

export type { SiteSettings };
