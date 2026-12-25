'use client';

import { FormEvent, useEffect, useState } from 'react';
import { api } from '@/lib/client-api';
import { Button, Input, Select, Textarea } from '@/components/ui';
import { Notice, Screen } from '@/components/admin/screen';

type Site = { id: string; name: string; slug: string; domain: string; status: string };
type Membership = { siteId: string; slug: string; name: string; role: string };
type NetworkUser = { id: string; email: string; name: string; networkAdmin: boolean; sites: Membership[] };
type NetworkSettings = {
  networkTitle: string;
  allowNewSites: boolean;
  signupMode: 'none' | 'site' | 'user' | 'both';
  networkAdminEmail: string;
  defaultTheme: string;
  defaultPlugins: string[];
  uploadLimitMb: number;
  welcomeEmailSubject: string;
  welcomeEmailBody: string;
  bannedEmailDomains: string[];
  reservedSlugs: string[];
};
type MatrixRow = { siteId: string; pluginId?: string; themeId?: string; enabled: boolean };
type PluginItem = { id: string; name: string; version: string };
type ThemeItem = { id: string; name: string; version: string };

export default function NetworkPage() {
  const [section, setSection] = useState('sites');
  const [sites, setSites] = useState<Site[]>([]);
  const [users, setUsers] = useState<NetworkUser[]>([]);
  const [settings, setSettings] = useState<NetworkSettings>({
    networkTitle: '',
    allowNewSites: true,
    signupMode: 'site',
    networkAdminEmail: '',
    defaultTheme: 'default',
    defaultPlugins: [],
    uploadLimitMb: 25,
    welcomeEmailSubject: '',
    welcomeEmailBody: '',
    bannedEmailDomains: [],
    reservedSlugs: [],
  });
  const [plugins, setPlugins] = useState<PluginItem[]>([]);
  const [themes, setThemes] = useState<ThemeItem[]>([]);
  const [pluginRows, setPluginRows] = useState<MatrixRow[]>([]);
  const [themeRows, setThemeRows] = useState<MatrixRow[]>([]);
  const [cloneName, setCloneName] = useState('');
  const [cloneSlug, setCloneSlug] = useState('');
  const [cloneContent, setCloneContent] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [domain, setDomain] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  function load() {
    api<Site[]>('/sites').then(setSites).catch((err) => setError(err instanceof Error ? err.message : 'Could not load sites'));
    api<NetworkUser[]>('/network/users')
      .then(setUsers)
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load network users'));
    api<NetworkSettings>('/network/settings')
      .then(setSettings)
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load network settings'));
    api<PluginItem[]>('/plugins').then(setPlugins).catch(() => setPlugins([]));
    api<ThemeItem[]>('/themes/installed').then(setThemes).catch(() => setThemes([]));
    api<{ rows: MatrixRow[] }>('/plugins/matrix').then((d) => setPluginRows(d.rows)).catch(() => setPluginRows([]));
    api<{ rows: MatrixRow[] }>('/themes/matrix').then((d) => setThemeRows(d.rows)).catch(() => setThemeRows([]));
  }

  const matrixOn = (rows: MatrixRow[], siteId: string, id: string, key: 'pluginId' | 'themeId') =>
    rows.some((row) => row.siteId === siteId && row[key] === id && row.enabled);

  async function setMatrix(kind: 'plugins' | 'themes', siteId: string, id: string, enabled: boolean) {
    await api(`/${kind}/matrix/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ siteId, enabled }),
    });
    setMessage('Updated.');
    load();
  }

  async function assignTheme(siteId: string, themeId: string) {
    await api('/themes/assign', {
      method: 'PUT',
      body: JSON.stringify({ siteId, themeId }),
    });
    setMessage('Theme assigned.');
    load();
  }

  async function cloneSite(site: Site) {
    await api(`/network/sites/${encodeURIComponent(site.id)}/clone`, {
      method: 'POST',
      body: JSON.stringify({ name: cloneName, slug: cloneSlug, includeContent: cloneContent }),
    });
    setMessage(`Cloned ${site.name} to ${cloneSlug}.`);
    setCloneName('');
    setCloneSlug('');
    load();
  }

  useEffect(() => {
    const read = () => setSection(window.location.hash.replace('#', '') || 'sites');
    read();
    window.addEventListener('hashchange', read);
    load();
    return () => window.removeEventListener('hashchange', read);
  }, []);

  async function createSite(event: FormEvent) {
    event.preventDefault();
    setError('');
    await api('/sites', { method: 'POST', body: JSON.stringify({ name, slug, domain }) });
    setName('');
    setSlug('');
    setDomain('');
    setMessage('Site created.');
    load();
  }

  async function setStatus(site: Site, status: 'public' | 'archived') {
    await api(`/sites/${encodeURIComponent(site.id)}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    setMessage(status === 'public' ? 'Site activated.' : 'Site deactivated.');
    load();
  }

  return (
    <Screen title="Network">
      {message ? <Notice kind="success">{message}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {section === 'settings' ? (
        <form
          className="op-form max-w-lg"
          onSubmit={(event) => {
            event.preventDefault();
            api('/network/settings', { method: 'PUT', body: JSON.stringify(settings) })
              .then(() => setMessage('Network settings saved.'))
              .catch((err) => setError(err instanceof Error ? err.message : 'Could not save settings'));
          }}
        >
          <label>Network title<Input value={settings.networkTitle} onChange={(event) => setSettings({ ...settings, networkTitle: event.target.value })} /></label>
          <label>
            Signup
            <Select
              value={settings.signupMode}
              onChange={(event) => setSettings({ ...settings, signupMode: event.target.value as NetworkSettings['signupMode'] })}
            >
              <option value="none">No public signup</option>
              <option value="site">Site signup (/signup)</option>
              <option value="user">User registration only</option>
              <option value="both">Site + user signup</option>
            </Select>
          </label>
          <label>Network admin email<Input value={settings.networkAdminEmail} onChange={(event) => setSettings({ ...settings, networkAdminEmail: event.target.value })} /></label>
          <label>
            Default theme for new sites
            <Select value={settings.defaultTheme} onChange={(event) => setSettings({ ...settings, defaultTheme: event.target.value })}>
              <option value="default">default</option>
              {themes.map((theme) => (
                <option key={theme.id} value={theme.id}>{theme.name}</option>
              ))}
            </Select>
          </label>
          <label>
            Default plugins for new sites (comma-separated ids)
            <Input
              value={settings.defaultPlugins.join(', ')}
              onChange={(event) => setSettings({ ...settings, defaultPlugins: event.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
            />
          </label>
          <label>
            Upload limit per site (MB)
            <Input
              type="number"
              min={1}
              max={512}
              value={settings.uploadLimitMb}
              onChange={(event) => setSettings({ ...settings, uploadLimitMb: Number(event.target.value) || 25 })}
            />
          </label>
          <label>Welcome email subject<Input value={settings.welcomeEmailSubject} onChange={(event) => setSettings({ ...settings, welcomeEmailSubject: event.target.value })} /></label>
          <label>
            Welcome email body (placeholders: siteName, siteUrl, name, email in double braces)
            <Textarea rows={5} value={settings.welcomeEmailBody} onChange={(event) => setSettings({ ...settings, welcomeEmailBody: event.target.value })} />
          </label>
          <label>
            Banned email domains (comma-separated)
            <Input
              value={settings.bannedEmailDomains.join(', ')}
              onChange={(event) => setSettings({ ...settings, bannedEmailDomains: event.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
            />
          </label>
          <label>
            Reserved site slugs (comma-separated)
            <Input
              value={settings.reservedSlugs.join(', ')}
              onChange={(event) => setSettings({ ...settings, reservedSlugs: event.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
            />
          </label>
          <Button type="submit">Save network settings</Button>
        </form>
      ) : null}
      {section === 'users' ? (
        <table className="op-list w-full">
          <thead>
            <tr><th>User</th><th>Network admin</th><th>Sites</th></tr>
          </thead>
          <tbody>
            {users.map((person) => (
              <tr key={person.id}>
                <td>{person.name}<div className="text-[#646970]">{person.email}</div></td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Network admin for ${person.name}`}
                    checked={person.networkAdmin}
                    onChange={(event) => {
                      api(`/network/users/${encodeURIComponent(person.id)}`, { method: 'PUT', body: JSON.stringify({ networkAdmin: event.target.checked }) })
                        .then(load)
                        .catch((err) => setError(err instanceof Error ? err.message : 'Could not update the user'));
                    }}
                  />
                </td>
                <td>{person.sites.map((site) => `${site.name} (${site.role})`).join(', ') || 'No site'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {section === 'sites' ? (
        <>
          <table className="op-list mb-6 w-full">
            <thead>
              <tr><th>Name</th><th>Slug</th><th>Domain</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {sites.map((site) => (
                <tr key={site.id}>
                  <td>{site.name}</td>
                  <td>{site.slug}</td>
                  <td>{site.domain || '—'}</td>
                  <td>{site.status}</td>
                  <td className="space-x-2">
                    {site.status === 'public' ? (
                      <button type="button" onClick={() => setStatus(site, 'archived').catch((err) => setError(err instanceof Error ? err.message : 'Could not deactivate'))}>Deactivate</button>
                    ) : (
                      <button type="button" onClick={() => setStatus(site, 'public').catch((err) => setError(err instanceof Error ? err.message : 'Could not activate'))}>Activate</button>
                    )}
                    {site.slug !== 'primary' ? (
                      <button
                        type="button"
                        className="is-delete"
                        onClick={() => {
                          if (!window.confirm(`Delete ${site.name}? Its content is removed.`)) return;
                          api(`/sites/${encodeURIComponent(site.id)}`, { method: 'DELETE' }).then(() => { setMessage('Site deleted.'); load(); }).catch((err) => setError(err instanceof Error ? err.message : 'Could not delete'));
                        }}
                      >
                        Delete
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <form className="op-form max-w-lg" onSubmit={(event) => createSite(event).catch((err) => setError(err instanceof Error ? err.message : 'Could not create the site'))}>
            <label>Name<Input value={name} onChange={(event) => setName(event.target.value)} required /></label>
            <label>Slug<Input value={slug} onChange={(event) => setSlug(event.target.value)} required /></label>
            <label>Domain<Input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder="news.example.com" /></label>
            <Button type="submit">Add site</Button>
          </form>
          <h2 className="mb-2 mt-8 text-[15px] font-semibold">Clone a site (template)</h2>
          <div className="op-form max-w-lg">
            <label>New site name<Input value={cloneName} onChange={(event) => setCloneName(event.target.value)} /></label>
            <label>New site slug<Input value={cloneSlug} onChange={(event) => setCloneSlug(event.target.value)} /></label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={cloneContent} onChange={(event) => setCloneContent(event.target.checked)} />
              Include content (posts/pages with categories and tags)
            </label>
            <div className="flex flex-wrap gap-2">
              {sites.map((site) => (
                <Button
                  key={site.id}
                  type="button"
                  variant="secondary"
                  disabled={!cloneName || !cloneSlug}
                  onClick={() => cloneSite(site).catch((err) => setError(err instanceof Error ? err.message : 'Clone failed'))}
                >
                  Clone {site.name}
                </Button>
              ))}
            </div>
          </div>
          <h2 className="mb-2 mt-8 text-[15px] font-semibold">Plugins per site</h2>
          <p className="mb-2 text-[13px] text-[#646970]">
            Network = on for every site and subsite admins cannot turn it off.
          </p>
          <table className="op-list mb-6 w-full">
            <thead>
              <tr>
                <th>Plugin</th>
                <th>Network</th>
                {sites.map((site) => (
                  <th key={site.id}>{site.slug}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {plugins.map((plugin) => (
                <tr key={plugin.id}>
                  <td>{plugin.name} <span className="text-[#646970]">v{plugin.version}</span></td>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Network-activate ${plugin.name}`}
                      checked={matrixOn(pluginRows, '*', plugin.id, 'pluginId')}
                      onChange={(event) => setMatrix('plugins', '*', plugin.id, event.target.checked).catch((err) => setError(err instanceof Error ? err.message : 'Update failed'))}
                    />
                  </td>
                  {sites.map((site) => (
                    <td key={site.id}>
                      <input
                        type="checkbox"
                        aria-label={`${plugin.name} on ${site.slug}`}
                        checked={matrixOn(pluginRows, '*', plugin.id, 'pluginId') || matrixOn(pluginRows, site.id, plugin.id, 'pluginId')}
                        disabled={matrixOn(pluginRows, '*', plugin.id, 'pluginId')}
                        onChange={(event) => setMatrix('plugins', site.id, plugin.id, event.target.checked).catch((err) => setError(err instanceof Error ? err.message : 'Update failed'))}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <h2 className="mb-2 mt-8 text-[15px] font-semibold">Themes per site</h2>
          <p className="mb-2 text-[13px] text-[#646970]">
            Network/site checkboxes control which themes a site may use; the select assigns the site&apos;s active theme.
          </p>
          <table className="op-list mb-6 w-full">
            <thead>
              <tr>
                <th>Theme</th>
                <th>Network</th>
                {sites.map((site) => (
                  <th key={site.id}>{site.slug}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {themes.map((theme) => (
                <tr key={theme.id}>
                  <td>{theme.name} <span className="text-[#646970]">v{theme.version}</span></td>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Network-enable theme ${theme.name}`}
                      checked={matrixOn(themeRows, '*', theme.id, 'themeId')}
                      onChange={(event) => setMatrix('themes', '*', theme.id, event.target.checked).catch((err) => setError(err instanceof Error ? err.message : 'Update failed'))}
                    />
                  </td>
                  {sites.map((site) => (
                    <td key={site.id}>
                      <input
                        type="checkbox"
                        aria-label={`${theme.name} allowed on ${site.slug}`}
                        checked={matrixOn(themeRows, '*', theme.id, 'themeId') || matrixOn(themeRows, site.id, theme.id, 'themeId')}
                        disabled={matrixOn(themeRows, '*', theme.id, 'themeId')}
                        onChange={(event) => setMatrix('themes', site.id, theme.id, event.target.checked).catch((err) => setError(err instanceof Error ? err.message : 'Update failed'))}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex max-w-2xl flex-wrap gap-3">
            {sites.map((site) => (
              <label key={site.id}>
                Active theme: {site.slug}
                <Select
                  defaultValue=""
                  onChange={(event) => {
                    if (event.target.value) {
                      assignTheme(site.id, event.target.value).catch((err) => setError(err instanceof Error ? err.message : 'Assign failed'));
                    }
                  }}
                >
                  <option value="">Assign…</option>
                  <option value="default">default</option>
                  {themes.map((theme) => (
                    <option key={theme.id} value={theme.id}>{theme.name}</option>
                  ))}
                </Select>
              </label>
            ))}
          </div>
        </>
      ) : null}
    </Screen>
  );
}
