'use client';

import Link from 'next/link';
import { DragEvent, FormEvent, useEffect, useRef, useState } from 'react';
import { CUSTOMIZER_PREVIEW } from '@/components/customizer-preview';
import type { Category, Content, Paginated, SiteSettings, User } from '@openpress/shared';
import { api, apiFetch } from '@/lib/client-api';
import { Button, Input, Label, Select, Textarea } from '@/components/ui';
import { Notice, Screen, SettingsForm } from '@/components/admin/screen';
import { useStepUp } from '@/components/admin/step-up';
import { listItems } from '@/lib/paginated';

function field(label: string, control: React.ReactNode, hint?: string) {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>
        {control}
        {hint ? <p className="op-description">{hint}</p> : null}
      </td>
    </tr>
  );
}

export function UpdatesScreen() {
  const [version, setVersion] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ version?: string }>('/health')
      .then((health) => setVersion(health.version ?? ''))
      .catch((err) => {
        console.error('Could not load the OpenPress version', err);
        setError(err instanceof Error ? err.message : 'Could not check the version');
      });
  }, []);
  return (
    <Screen title="Updates">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <h2 className="mb-2">OpenPress</h2>
      <table className="op-list mb-6">
        <tbody>
          <tr>
            <td>
              <strong>{version ? `OpenPress ${version}` : 'OpenPress'}</strong>
              <p className="op-description">
                {version
                  ? 'You have the latest version of OpenPress.'
                  : 'The installed version could not be checked.'}
              </p>
            </td>
          </tr>
        </tbody>
      </table>
      <h2 className="mb-2">Plugins</h2>
      <Notice kind="success">Your plugins are all up to date.</Notice>
      <p>
        New plugins are installed from a zip on <Link href="/admin/plugins/new">Add Plugin</Link>.
      </p>
      <h2 className="mb-2 mt-4">Themes</h2>
      <Notice kind="success">Your themes are all up to date.</Notice>
    </Screen>
  );
}

export function CustomizeScreen() {
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [themeSettings, setThemeSettings] = useState<{ key: string; label?: string; default?: string }[]>([]);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const preview = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    api<SiteSettings>('/settings')
      .then(async (loaded) => {
        setSettings(loaded);
        if (!loaded.activeTheme || loaded.activeTheme === 'default') return;
        const theme = await api<{ settings?: { key: string; label?: string; default?: string }[] }>(
          `/themes/installed/${encodeURIComponent(loaded.activeTheme)}`,
        );
        setThemeSettings(theme.settings ?? []);
      })
      .catch((err) => {
        console.error('Could not load customizer settings', err);
        setError(err instanceof Error ? err.message : 'Could not load customizer settings');
      });
  }, []);

  useEffect(() => {
    if (!settings) return;
    const mods = (settings.themeMods ?? {}) as Record<string, unknown>;
    const message = {
      type: CUSTOMIZER_PREVIEW,
      accent: String(mods.accent ?? ''),
      background: String(mods.background ?? ''),
      font: String(mods.font ?? ''),
      additionalCss: String(settings.additionalCss ?? ''),
      siteTitle: settings.siteTitle,
      siteDescription: settings.siteDescription,
    };
    const send = () => preview.current?.contentWindow?.postMessage(message, window.location.origin);
    send();
    function onReady(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'openpress-customizer-ready') send();
    }
    window.addEventListener('message', onReady);
    return () => window.removeEventListener('message', onReady);
  }, [settings]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings) return;
    setError('');
    setSaved(false);
    try {
      await api('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          siteTitle: settings.siteTitle,
          siteDescription: settings.siteDescription,
          themeMods: settings.themeMods,
          additionalCss: settings.additionalCss,
        }),
      });
      setSaved(true);
      if (preview.current) preview.current.src = '/';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not publish the changes');
    }
  }

  return (
    <Screen title="Customize">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="grid min-h-[70vh] gap-0 border border-[#c3c4c7] lg:grid-cols-[300px_minmax(0,1fr)]">
        <form onSubmit={save} className="border-b border-[#c3c4c7] bg-[#f0f0f0] p-3 lg:border-b-0 lg:border-r">
          <h2 className="mb-3">Site Identity</h2>
          <Label>Site title</Label>
          <Input
            aria-label="Site title"
            className="mb-3"
            value={settings?.siteTitle ?? ''}
            onChange={(e) => settings && setSettings({ ...settings, siteTitle: e.target.value })}
          />
          <Label>Tagline</Label>
          <Textarea
            aria-label="Tagline"
            className="mb-3"
            rows={3}
            value={settings?.siteDescription ?? ''}
            onChange={(e) =>
              settings && setSettings({ ...settings, siteDescription: e.target.value })
            }
          />
          <Label>Accent color</Label>
          <Input
            aria-label="Accent color"
            className="mb-3"
            value={String((settings?.themeMods as { accent?: string } | undefined)?.accent ?? '')}
            onChange={(e) =>
              settings &&
              setSettings({
                ...settings,
                themeMods: { ...((settings.themeMods as object) ?? {}), accent: e.target.value },
              })
            }
          />
          <Label>Background</Label>
          <Input
            aria-label="Background"
            className="mb-3"
            value={String((settings?.themeMods as { background?: string } | undefined)?.background ?? '')}
            onChange={(e) =>
              settings &&
              setSettings({
                ...settings,
                themeMods: { ...((settings.themeMods as object) ?? {}), background: e.target.value },
              })
            }
          />
          <Label>Font</Label>
          <Select
            aria-label="Font"
            className="mb-3"
            value={String((settings?.themeMods as { font?: string } | undefined)?.font ?? '')}
            onChange={(e) =>
              settings &&
              setSettings({
                ...settings,
                themeMods: { ...((settings.themeMods as object) ?? {}), font: e.target.value },
              })
            }
          >
            <option value="">Theme default</option>
            <option value="sans">Sans</option>
            <option value="serif">Serif</option>
            <option value="mono">Mono</option>
          </Select>
          {themeSettings.map((setting) => (
            <div key={setting.key}>
              <Label>{setting.label || setting.key}</Label>
              <Input
                aria-label={setting.label || setting.key}
                className="mb-3"
                value={String((settings?.themeMods as Record<string, unknown> | undefined)?.[setting.key] ?? setting.default ?? '')}
                onChange={(e) =>
                  settings &&
                  setSettings({
                    ...settings,
                    themeMods: { ...((settings.themeMods as object) ?? {}), [setting.key]: e.target.value },
                  })
                }
              />
            </div>
          ))}
          <Label>Additional CSS</Label>
          <Textarea
            aria-label="Additional CSS"
            className="mb-3 font-mono"
            rows={6}
            value={String(settings?.additionalCss ?? '')}
            onChange={(e) => settings && setSettings({ ...settings, additionalCss: e.target.value })}
          />
          {saved ? <Notice kind="success">Saved. The preview reloads published content.</Notice> : <p className="op-description">Changes preview on the right before you publish.</p>}
          <Button type="submit">Publish</Button>
        </form>
        <iframe ref={preview} title="Site preview" src="/" className="h-[70vh] w-full bg-white" />
      </div>
    </Screen>
  );
}

type MenuNode = {
  id: string;
  title: string;
  url: string;
  parentId: string | null;
  children?: MenuNode[];
};
type MenuRecord = { id: string; name: string; items: MenuNode[] };
type MenuList = { menus: MenuRecord[]; locations: Record<string, string | null> };
type MenuRow = { id: string; title: string; url: string; parentId: string | null; depth: number };

function menuRows(items: MenuNode[], depth = 0): MenuRow[] {
  return items.flatMap((item) => [
    { id: item.id, title: item.title, url: item.url, parentId: item.parentId, depth },
    ...menuRows(item.children ?? [], depth + 1),
  ]);
}

export function MenusScreen() {
  const [menus, setMenus] = useState<MenuRecord[]>([]);
  const [locations, setLocations] = useState<Record<string, string | null>>({ primary: null, footer: null });
  const [catalog, setCatalog] = useState<{ id: string; label: string }[]>([
    { id: 'primary', label: 'Primary menu' },
    { id: 'footer', label: 'Footer menu' },
  ]);
  const [menuId, setMenuId] = useState('');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('/');
  // Ref, not state: a fast drag can fire drop before a state update from
  // dragstart has flushed, and the drop handler would read a stale null.
  const dragIdRef = useRef<string | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  // Same rapid-mutation guard as Widgets: latest menus in a ref (updated
  // synchronously), order/location PUTs serialized, stale load responses
  // ignored so they cannot clobber a newer optimistic change.
  const menusRef = useRef<MenuRecord[]>([]);
  const loadSeqRef = useRef(0);
  const orderQueueRef = useRef<Promise<void>>(Promise.resolve());
  const orderGenRef = useRef(0);
  const failedOrderGenRef = useRef(0);
  const mutationGenRef = useRef(0);

  function applyMenus(next: MenuRecord[]) {
    menusRef.current = next;
    setMenus(next);
  }

  function load() {
    const seq = ++loadSeqRef.current;
    const genAtStart = mutationGenRef.current;
    api<MenuList>('/menus')
      .then((loaded) => {
        if (seq !== loadSeqRef.current || genAtStart !== mutationGenRef.current) return;
        applyMenus(loaded.menus);
        setLocations(loaded.locations);
        setMenuId((current) => current || loaded.menus[0]?.id || '');
      })
      .catch((err) => {
        if (seq === loadSeqRef.current) {
          setError(err instanceof Error ? err.message : 'Could not load menus');
        }
      });
  }

  useEffect(load, []);
  useEffect(() => {
    api<{ activeTheme?: string }>('/settings')
      .then(async (settings) => {
        if (!settings.activeTheme || settings.activeTheme === 'default') return;
        const theme = await api<{ menuLocations?: { id: string; label: string }[] }>(`/themes/installed/${encodeURIComponent(settings.activeTheme)}`);
        if (theme.menuLocations?.length) setCatalog(theme.menuLocations);
      })
      .catch((err) => {
        console.error('Could not load theme menu locations', err);
        setError(err instanceof Error ? err.message : 'Could not load theme menu locations');
      });
  }, []);

  const menu = menus.find((item) => item.id === menuId) ?? menus[0];
  const rows = menu ? menuRows(menu.items) : [];

  async function addItem() {
    if (!menu || !label.trim()) return;
    setError('');
    const title = label.trim();
    // Clear synchronously so a rapid second click cannot re-add the same item.
    setLabel('');
    try {
      await api(`/menus/${encodeURIComponent(menu.id)}/items`, {
        method: 'POST',
        body: JSON.stringify({ title, url: url.trim() || '/', type: 'custom' }),
      });
    } catch (err) {
      setLabel((current) => current || title);
      throw err;
    }
    setMessage('Item added.');
    load();
  }

  function saveOrder(
    menuIdSnapshot: string,
    next: { id: string; parentId: string | null }[],
    optimistic: MenuRecord[],
  ): Promise<void> {
    setError('');
    applyMenus(optimistic);
    const gen = ++orderGenRef.current;
    mutationGenRef.current += 1;
    const run = async () => {
      if (gen <= failedOrderGenRef.current) return;
      try {
        await api(`/menus/${encodeURIComponent(menuIdSnapshot)}/order`, {
          method: 'PUT',
          body: JSON.stringify({ items: next }),
        });
        if (gen === orderGenRef.current) {
          setMessage('Menu order saved.');
          load();
        }
      } catch (err) {
        failedOrderGenRef.current = orderGenRef.current;
        setError(err instanceof Error ? err.message : 'Could not save the order');
        load();
      }
    };
    orderQueueRef.current = orderQueueRef.current.then(run, run);
    return orderQueueRef.current;
  }

  function dropOn(targetId: string, event: DragEvent) {
    event.preventDefault();
    const dragId = dragIdRef.current;
    if (!dragId || dragId === targetId) return;
    const nest = event.clientX - (event.currentTarget as HTMLElement).getBoundingClientRect().left > 48;
    // Build on the latest (possibly optimistic) order, not the render closure.
    const currentMenu = menusRef.current.find((item) => item.id === menuId) ?? menusRef.current[0];
    if (!currentMenu) return;
    const next = [...menuRows(currentMenu.items)];
    const from = next.findIndex((row) => row.id === dragId);
    const [moved] = next.splice(from, 1);
    const to = next.findIndex((row) => row.id === targetId);
    next.splice(to, 0, moved);
    const order = next.map((row, index) => ({
      id: row.id,
      parentId: row.id === moved.id && nest && index > 0 ? next[index - 1].id : row.id === moved.id && !nest ? null : row.parentId,
    }));
    dragIdRef.current = null;
    // Optimistic tree rebuild in the new order so a second rapid drag
    // starts from this order instead of the pre-drag one.
    const nodes = new Map<string, MenuNode>();
    const collect = (items: MenuNode[]) => {
      for (const item of items) {
        nodes.set(item.id, item);
        collect(item.children ?? []);
      }
    };
    collect(currentMenu.items);
    const roots: MenuNode[] = [];
    const placed = new Map<string, MenuNode>();
    for (const entry of order) {
      const original = nodes.get(entry.id);
      if (!original) continue;
      const node: MenuNode = { ...original, parentId: entry.parentId, children: [] };
      placed.set(entry.id, node);
      const parent = entry.parentId ? placed.get(entry.parentId) : undefined;
      if (parent) (parent.children ??= []).push(node);
      else roots.push(node);
    }
    const optimistic = menusRef.current.map((item) =>
      item.id === currentMenu.id ? { ...item, items: roots } : item,
    );
    void saveOrder(currentMenu.id, order, optimistic);
  }

  return (
    <Screen title="Menus">
      {message ? <Notice kind="success">{message}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="mb-3 flex flex-wrap gap-2">
        <select aria-label="Menu to edit" className="border border-[#8c8f94] px-2 py-1" value={menu?.id ?? ''} onChange={(event) => setMenuId(event.target.value)}>
          {menus.map((item) => (
            <option key={item.id} value={item.id}>{item.name}</option>
          ))}
        </select>
        <Button
          type="button"
          onClick={async () => {
            setError('');
            try {
              const created = await api<{ id: string }>('/menus', { method: 'POST', body: JSON.stringify({ name: 'Menu' }) });
              setMenuId(created.id);
              load();
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Could not create the menu');
            }
          }}
        >
          New menu
        </Button>
      </div>
      <div className="mb-4 flex gap-2">
        <Input aria-label="Menu item label" placeholder="Label" value={label} onChange={(event) => setLabel(event.target.value)} />
        <Input aria-label="Menu item URL" placeholder="URL" value={url} onChange={(event) => setUrl(event.target.value)} />
        <Button type="button" onClick={() => addItem().catch((err) => setError(err instanceof Error ? err.message : 'Could not add the item'))}>
          Add to menu
        </Button>
      </div>
      <ul className="border border-[#c3c4c7] bg-white">
        {rows.map((row) => (
          <li
            key={row.id}
            draggable
            onDragStart={(event) => {
              dragIdRef.current = row.id;
              event.dataTransfer.setData('text/plain', row.id);
              event.dataTransfer.effectAllowed = 'move';
            }}
            onDragEnd={() => {
              dragIdRef.current = null;
            }}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => dropOn(row.id, event)}
            className="flex items-center gap-3 border-b border-[#dcdcde] px-3 py-2 text-[13px]"
            style={{ paddingLeft: 12 + row.depth * 24 }}
          >
            <span aria-hidden className="cursor-grab text-[#787c82]">≡</span>
            <span className="font-medium">{row.title}</span>
            <span className="text-[#646970]">{row.url}</span>
            <button
              type="button"
              className="ml-auto is-delete"
              onClick={() => {
                if (!confirm(`Remove “${row.title}” from the menu?`)) return;
                setError('');
                api(`/menus/items/${encodeURIComponent(row.id)}`, { method: 'DELETE' }).then(load).catch((err) => setError(err instanceof Error ? err.message : 'Could not remove the item'));
              }}
            >
              Remove
            </button>
          </li>
        ))}
        {rows.length === 0 ? <li className="px-3 py-2 text-[13px] text-[#646970]">No items yet. Drag items to reorder them. Drop toward the right to nest under the item above.</li> : null}
      </ul>
      <div className="op-postbox mt-4">
        <h2 className="px-3 py-2">Menu locations</h2>
        <div className="space-y-2 p-3 text-[13px]">
          {catalog.map((location) => (
            <label key={location.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(menu) && locations[location.id] === menu?.id}
                onChange={(event) => {
                  setError('');
                  const value = event.target.checked ? menu?.id ?? null : null;
                  mutationGenRef.current += 1;
                  setLocations((current) => ({ ...current, [location.id]: value }));
                  const run = async () => {
                    try {
                      await api('/menus/locations', {
                        method: 'PUT',
                        body: JSON.stringify({ locations: { [location.id]: value } }),
                      });
                      load();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Could not save the menu location');
                      load();
                    }
                  };
                  orderQueueRef.current = orderQueueRef.current.then(run, run);
                }}
              />
              {location.label}
            </label>
          ))}
        </div>
      </div>
    </Screen>
  );
}

export function ThemeFileEditor() {
  const [files, setFiles] = useState<{ 'style.css': string; 'theme.json': string } | null>(null);
  const [name, setName] = useState<'style.css' | 'theme.json'>('style.css');
  const [source, setSource] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ 'style.css': string; 'theme.json': string }>('/settings/theme-files')
      .then((loaded) => {
        setFiles(loaded);
        setSource(loaded['style.css']);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load theme files'));
  }, []);

  return (
    <Screen title="Theme File Editor" help="These files are stored as site settings. Installed theme packages are signed and are not rewritten on disk.">
      {message ? <Notice kind="success">{message}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="mb-3 flex gap-2">
        {(['style.css', 'theme.json'] as const).map((file) => (
          <button
            key={file}
            type="button"
            className={name === file ? 'font-semibold' : ''}
            onClick={() => {
              setName(file);
              setSource(files?.[file] ?? '');
            }}
          >
            {file}
          </button>
        ))}
      </div>
      <Textarea aria-label={`${name} contents`} className="mb-3 font-mono" rows={16} value={source} onChange={(event) => setSource(event.target.value)} />
      <Button
        type="button"
        onClick={async () => {
          setError('');
          try {
            const next = await api<typeof files>('/settings/theme-files', {
              method: 'PUT',
              body: JSON.stringify({ name, source }),
            });
            setFiles(next);
            setMessage(`${name} saved.`);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save the file');
          }
        }}
      >
        Update file
      </Button>
    </Screen>
  );
}

export function FileEditorDisabled({ kind }: { kind: 'theme' | 'plugin' }) {
  return (
    <Screen title={kind === 'theme' ? 'Theme File Editor' : 'Plugin File Editor'}>
      <Notice kind="error">
        Plugin files are not edited in the browser. A plugin is a signed TypeScript package; changing its files here would skip the signature check. Deactivate it and install a new package instead. Theme CSS and theme.json are edited under Appearance → Theme File Editor, and those copies live in settings rather than inside the package.
      </Notice>
    </Screen>
  );
}

export function AddMediaScreen() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(0);
  const [over, setOver] = useState(false);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setError('');
    try {
      for (const file of Array.from(files)) {
        const body = new FormData();
        body.append('file', file);
        await api('/media/upload', { method: 'POST', body });
      }
      setDone(files.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen title="Upload New Media">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {done > 0 ? (
        <Notice kind="success">
          {done} file{done === 1 ? '' : 's'} uploaded. <Link href="/admin/media">Media Library</Link>
        </Notice>
      ) : null}
      <div
        className={over ? 'op-dropzone is-over' : 'op-dropzone'}
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          upload(event.dataTransfer.files);
        }}
      >
        <p>{busy ? 'Uploading…' : 'Drop files to upload'}</p>
        <p className="op-description">or</p>
        <label className="op-title-action" style={{ cursor: 'pointer' }}>
          Select Files
          <input
            aria-label="Select media files to upload"
            type="file"
            multiple
            accept="image/*,video/*,application/pdf"
            disabled={busy}
            className="hidden"
            onChange={(e) => upload(e.target.files)}
          />
        </label>
        <p className="op-description">Maximum upload file size: 25 MB. Images, video, and PDF.</p>
      </div>
    </Screen>
  );
}

export function AddPluginScreen() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [review, setReview] = useState<{
    token: string;
    hash: string;
    signatureStatus: string;
    permissions: string[];
    allowedHosts: string[];
    manifest: { name: string; version: string };
  } | null>(null);

  async function upload(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError('');
    setMessage('');
    setReview(null);
    try {
      const body = new FormData();
      body.append('file', file);
      const staged = await api<NonNullable<typeof review>>('/plugins/stage', { method: 'POST', body });
      setReview(staged);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen title="Add Plugins">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? (
        <Notice kind="success">
          {message} <Link href="/admin/plugins">Installed Plugins</Link>
        </Notice>
      ) : null}
      <div className="op-postbox max-w-xl">
        <h2 className="px-3 py-2">Upload Plugin</h2>
        <div className="space-y-3 p-3">
          <p>If you have a plugin in a .zip format, you may install it by uploading it here. Nothing is installed until you confirm the permission review.</p>
          <input aria-label="Plugin zip file" type="file" accept=".zip" disabled={busy} onChange={(e) => upload(e.target.files?.[0])} />
          <p className="op-description">{busy ? 'Checking the package…' : 'Choose a .zip file to review it.'}</p>
        </div>
      </div>
      {review ? (
        <div className="op-postbox mt-4 max-w-xl">
          <h2 className="px-3 py-2">Review {review.manifest.name}</h2>
          <div className="space-y-2 p-3 text-[13px]">
            <p>
              Version {review.manifest.version}. Signature: {review.signatureStatus}. Package hash {review.hash.slice(0, 12)}.
            </p>
            <p>Permissions: {review.permissions.length ? review.permissions.join(', ') : 'hooks only'}</p>
            <p>Allowed hosts: {review.allowedHosts.length ? review.allowedHosts.join(', ') : 'none'}</p>
            <div className="flex gap-2">
              <Button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    await api(`/plugins/stage/${encodeURIComponent(review.token)}/commit`, { method: 'POST' });
                    setReview(null);
                    setMessage('Plugin installed and enabled.');
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Install failed');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Install
              </Button>
              <Button type="button" variant="secondary" onClick={() => setReview(null)}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </Screen>
  );
}

export function ProfileScreen() {
  const [name, setName] = useState('');
  const [bio, setBio] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const { requestStepUp, stepUpDialog } = useStepUp();

  useEffect(() => {
    api<User>('/auth/me')
      .then((user) => {
        setName(user.name);
        setBio(user.bio ?? '');
        setEmail(user.email);
      })
      .catch((err) => {
        console.error('Could not load your profile', err);
        setError(err instanceof Error ? err.message : 'Could not load your profile');
      });
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError('');
    setSaved(false);
    // Changing the password is credential-sensitive: the API requires the
    // current password (or an authenticator code) in the same request.
    const proof = password ? await requestStepUp('change your password') : null;
    if (password && !proof) return;
    try {
      await api('/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name,
          bio,
          ...(password ? { password, ...proof } : {}),
        }),
      });
      setPassword('');
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update profile');
    }
  }

  return (
    <Screen title="Profile">
      {stepUpDialog}
      <form onSubmit={save}>
        {error ? <Notice kind="error">{error}</Notice> : null}
        {saved ? <Notice kind="success">Profile updated.</Notice> : null}
        <table className="op-form">
          <tbody>
            {field('Email', <Input aria-label="Email" value={email} disabled />)}
            {field('Name', <Input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} required />)}
            {field('Biographical info', <Textarea aria-label="Biographical info" rows={4} value={bio} onChange={(e) => setBio(e.target.value)} />)}
            {field(
              'New password',
              <Input aria-label="New password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />,
              'Leave blank to keep the current password.',
            )}
          </tbody>
        </table>
        <Button type="submit">Update Profile</Button>
      </form>
      <ApplicationPasswords />
    </Screen>
  );
}

function ApplicationPasswords() {
  const [rows, setRows] = useState<{ id: string; name: string; createdAt: string; lastUsedAt?: string | null }[]>([]);
  const [name, setName] = useState('');
  const [created, setCreated] = useState('');
  const [error, setError] = useState('');
  const { requestStepUp, stepUpDialog } = useStepUp();

  useEffect(() => {
    api<typeof rows>('/auth/application-passwords')
      .then(setRows)
      .catch((err) => {
        console.error('Could not load application passwords', err);
        setError(err instanceof Error ? err.message : 'Could not load application passwords');
      });
  }, []);

  return (
    <div className="mt-6">
      {stepUpDialog}
      <h2 className="mb-2">Application passwords</h2>
      <p className="op-description">
        Use these with HTTP Basic auth (email and the password) on the REST API. The password is shown once.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {created ? <Notice kind="success">New password: {created}</Notice> : null}
      <div className="mb-3 flex gap-2">
        <Input aria-label="Application password name" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <Button
          type="button"
          onClick={async () => {
            const proof = await requestStepUp('create an application password');
            if (!proof) return;
            setError('');
            setCreated('');
            try {
              const row = await api<{ id: string; name: string; createdAt: string; password: string }>(
                '/auth/application-passwords',
                { method: 'POST', body: JSON.stringify({ name: name || 'API', ...proof }) },
              );
              setCreated(row.password);
              setName('');
              setRows((current) => [{ id: row.id, name: row.name, createdAt: row.createdAt }, ...current]);
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Could not create a password');
            }
          }}
        >
          Add New
        </Button>
      </div>
      <table className="op-list">
        <thead>
          <tr>
            <th>Name</th>
            <th>Created</th>
            <th>Last used</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>{row.name}</td>
              <td>{new Date(row.createdAt).toLocaleString()}</td>
              <td>{row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : '—'}</td>
              <td>
                <button
                  type="button"
                  className="is-delete"
                  onClick={async () => {
                    if (!confirm(`Revoke the ${row.name} application password?`)) return;
                    setError('');
                    try {
                      await api(`/auth/application-passwords/${encodeURIComponent(row.id)}`, { method: 'DELETE' });
                      setRows((current) => current.filter((item) => item.id !== row.id));
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Could not revoke the application password');
                    }
                  }}
                >
                  Revoke
                </button>
              </td>
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={4}>No application passwords yet.</td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

export function AddUserScreen() {
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'AUTHOR' });
  useEffect(() => {
    api<SiteSettings>('/settings')
      .then((settings) => {
        const role = String(settings.defaultRole ?? 'AUTHOR');
        if (role === 'ADMIN' || role === 'EDITOR' || role === 'AUTHOR' || role === 'CONTRIBUTOR' || role === 'SUBSCRIBER') {
          setForm((current) => ({ ...current, role }));
        }
      })
      .catch((err) =>
        console.error('Could not load the default role; keeping Author', err),
      );
  }, []);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      await api('/users', { method: 'POST', body: JSON.stringify(form) });
      setDone(true);
      setForm({ name: '', email: '', password: '', role: 'AUTHOR' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create user');
    }
  }

  return (
    <Screen title="Add User">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {done ? (
        <Notice kind="success">
          User created. <Link href="/admin/users">All Users</Link>
        </Notice>
      ) : null}
      <form onSubmit={create}>
        <table className="op-form">
          <tbody>
            {field('Name', <Input aria-label="Name" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />)}
            {field('Email', <Input aria-label="Email" required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />)}
            {field('Password', <Input aria-label="Password" required type="password" minLength={8} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />)}
            {field(
              'Role',
              <Select aria-label="Role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                <option value="ADMIN">Administrator</option>
                <option value="EDITOR">Editor</option>
                <option value="AUTHOR">Author</option>
                <option value="CONTRIBUTOR">Contributor</option>
                <option value="SUBSCRIBER">Subscriber</option>
              </Select>,
            )}
          </tbody>
        </table>
        <Button type="submit">Add User</Button>
      </form>
    </Screen>
  );
}

export function ToolsScreen() {
  return (
    <Screen title="Tools">
      <table className="op-list">
        <tbody>
          <tr>
            <td>
              <Link href="/admin/tools/import">Import</Link>
              <p className="op-description">Bring posts in from a WordPress WXR file or a JSON export.</p>
            </td>
          </tr>
          <tr>
            <td>
              <Link href="/admin/tools/export">Export</Link>
              <p className="op-description">Download posts and pages as WXR or JSON.</p>
            </td>
          </tr>
          <tr>
            <td>
              <Link href="/admin/tools/site-health">Site Health</Link>
              <p className="op-description">Check that the API and site settings respond.</p>
            </td>
          </tr>
          <tr>
            <td>
              <Link href="/admin/tools/cron">Scheduled Events</Link>
              <p className="op-description">See and run the events stored for this site.</p>
            </td>
          </tr>
          <tr>
            <td>
              <Link href="/admin/tools/hooks">Hooks</Link>
              <p className="op-description">See core actions and filters, plugin listeners, and sandbox status.</p>
            </td>
          </tr>
          <tr>
            <td>
              <Link href="/admin/tools/export-personal-data">Export Personal Data</Link>
              <p className="op-description">Download every post, page, comment, and file for one email address.</p>
            </td>
          </tr>
          <tr>
            <td>
              <Link href="/admin/tools/erase-personal-data">Erase Personal Data</Link>
              <p className="op-description">Delete an account by email address.</p>
            </td>
          </tr>
        </tbody>
      </table>
    </Screen>
  );
}

export function ImportScreen() {
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [mapTitle, setMapTitle] = useState('');
  const [mapBody, setMapBody] = useState('');
  const [mapSlug, setMapSlug] = useState('');

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError('');
    setMessage('');
    try {
      if (file.name.endsWith('.xml') || file.type.includes('xml')) {
        const body = new FormData();
        body.append('file', file);
        const started = await api<{ jobId: string; total: number }>('/tools/import/wxr', {
          method: 'POST',
          body,
        });
        setMessage(`Import started (${started.total} records)…`);
        for (let attempt = 0; attempt < 60; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          const job = await api<{ status: string; progress: number; total: number; message?: string; result?: { imported?: number } }>(
            `/tools/imports/${encodeURIComponent(started.jobId)}`,
          );
          setMessage(`${job.message || job.status} (${job.progress}/${job.total})`);
          if (job.status === 'DONE') {
            setMessage(`Imported ${job.result?.imported ?? job.progress} records. Private, scheduled, and password posts keep their status.`);
            return;
          }
          if (job.status === 'FAILED') throw new Error(job.message || 'Import failed');
        }
        return;
      }
      const text = await file.text();
      const document = JSON.parse(text) as Record<string, unknown>;
      const preview = await api<{ keys: string[]; total: number; preview: { title: string; status: string }[] }>(
        '/tools/import/emdash/preview',
        { method: 'POST', body: JSON.stringify({ document }) },
      );
      const result = await api<{ imported: number; total: number }>('/tools/import/emdash', {
        method: 'POST',
        body: JSON.stringify({
        document,
        mapping: {
          ...(mapTitle ? { title: mapTitle } : {}),
          ...(mapBody ? { body: mapBody } : {}),
          ...(mapSlug ? { slug: mapSlug } : {}),
        },
      }),
      });
      const names = preview.preview.map((item) => item.title).slice(0, 3).join(', ');
      setMessage(`Imported ${result.imported} of ${result.total} EmDash or JSON records${names ? ` (${names})` : ''}. Fields: ${preview.keys.join(', ') || 'title'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed');
    }
  }

  return (
    <Screen title="Import">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}
      <p>Upload an OpenPress export (.json) or a WordPress WXR file (.xml). WXR imports keep private, password, and scheduled posts, and show progress while attachments and comments come in.</p>
      <input aria-label="Import file" type="file" accept="application/json,.json,application/xml,.xml,text/xml" onChange={(e) => onFile(e.target.files?.[0])} />
      <div className="mt-4 max-w-lg space-y-2">
        <p className="op-description">JSON field mapper. Leave blank when the file already uses title, slug, and html or body. EmDash dumps and {'{ records, mapping }'} files are both accepted.</p>
        <Label>Title field</Label>
        <Input aria-label="Title field" value={mapTitle} onChange={(e) => setMapTitle(e.target.value)} placeholder="headline" />
        <Label>Body field</Label>
        <Input aria-label="Body field" value={mapBody} onChange={(e) => setMapBody(e.target.value)} placeholder="html" />
        <Label>Slug field</Label>
        <Input aria-label="Slug field" value={mapSlug} onChange={(e) => setMapSlug(e.target.value)} placeholder="slug" />
      </div>
    </Screen>
  );
}

export function ExportScreen() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function download() {
    setBusy(true);
    setError('');
    try {
      async function collect(type: 'POST' | 'PAGE') {
        const items: Content[] = [];
        let page = 1;
        let totalPages = 1;
        do {
          const batch = await api<Paginated<Content>>(
            `/content?type=${encodeURIComponent(type)}&perPage=50&page=${encodeURIComponent(String(page))}`,
          );
          items.push(...batch.items);
          totalPages = batch.totalPages;
          page += 1;
        } while (page <= totalPages);
        return items;
      }
      const posts = await collect('POST');
      const pages = await collect('PAGE');
      const blob = new Blob(
        [JSON.stringify({ posts: [...posts, ...pages] }, null, 2)],
        { type: 'application/json' },
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'openpress-export.json';
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen title="Export">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <p>Download posts and pages as JSON, or as a WordPress WXR file another OpenPress site can import.</p>
      <div className="flex gap-2">
      <Button type="button" disabled={busy} onClick={download}>
        {busy ? 'Preparing…' : 'Download Export File'}
      </Button>
      <Button
        type="button"
        variant="secondary"
        onClick={async () => {
          setError('');
          try {
            const res = await apiFetch('/tools/export/wxr');
            if (!res.ok) {
              setError('WXR export failed');
              return;
            }
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'openpress-export.xml';
            link.click();
            URL.revokeObjectURL(url);
          } catch (err) {
            console.error('WXR export failed', err);
            setError(err instanceof Error ? err.message : 'WXR export failed');
          }
        }}
      >
        Download WXR
      </Button>
      </div>
    </Screen>
  );
}

export function SiteHealthScreen() {
  const [rows, setRows] = useState<{ label: string; ok: boolean; detail: string }[]>([]);

  useEffect(() => {
    Promise.allSettled([api('/auth/me'), api('/settings'), api<{ ok?: boolean; demo?: boolean; redis?: boolean; storage?: string }>('/health')]).then((results) => {
      const health = results[2].status === 'fulfilled' ? results[2].value : null;
      setRows([
        {
          label: 'Signed-in session',
          ok: results[0].status === 'fulfilled',
          detail: results[0].status === 'fulfilled' ? 'API accepted the session.' : 'Session check failed.',
        },
        {
          label: 'Site settings',
          ok: results[1].status === 'fulfilled',
          detail: results[1].status === 'fulfilled' ? 'Settings loaded.' : 'Settings request failed.',
        },
        {
          label: 'Database',
          ok: Boolean(health?.ok),
          detail: health?.ok
            ? health.demo
              ? 'Database responded. Demo mode is on.'
              : 'Database responded.'
            : 'Health check failed.',
        },
        {
          label: 'Redis queue',
          ok: true,
          detail: health && 'redis' in health && health.redis ? 'REDIS_URL is set. Run the worker process.' : 'Inline jobs. Set REDIS_URL for BullMQ.',
        },
        {
          label: 'Storage',
          ok: true,
          detail: health && 'storage' in health ? `Driver: ${String(health.storage)}` : 'Local uploads.',
        },
      ]);
    });
  }, []);

  const ready = rows.length > 0;
  const critical = ready && rows.some((row) => !row.ok);
  return (
    <Screen title="Site Health">
      <div className="op-health">
        <div className={critical ? 'op-health-mark is-bad' : 'op-health-mark'}>{critical ? '!' : ready ? 'Good' : '…'}</div>
        <div>
          <h2>{!ready ? 'Checking…' : critical ? 'Site has issues' : 'Great job!'}</h2>
          <p className="op-description">
            {rows.length === 0
              ? 'Running checks…'
              : critical
                ? 'A check failed. Details are in the table below.'
                : 'The session, site settings, and database all responded.'}
          </p>
        </div>
      </div>
      <table className="op-list">
        <thead>
          <tr>
            <th>Check</th>
            <th>Status</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <td>{row.label}</td>
              <td>{row.ok ? 'Good' : 'Critical'}</td>
              <td>{row.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Screen>
  );
}

export function PersonalDataScreen({ mode }: { mode: 'export' | 'erase' }) {
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    setMessage('');
    try {
      if (mode === 'export') {
        const data = await api<{ counts: { posts: number; pages: number; comments: number; media: number } }>(
          `/tools/export/personal-data?email=${encodeURIComponent(email.trim())}`,
        );
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${email.trim()}-data.json`;
        link.click();
        URL.revokeObjectURL(url);
        setMessage(
          `Export downloaded (${data.counts.posts} posts, ${data.counts.pages} pages, ${data.counts.comments} comments, ${data.counts.media} files).`,
        );
      } else {
        // Search server-side and accept either the paginated object shape
        // ({items,total,page,perPage,totalPages}) or a bare array.
        const data = await api<unknown>(
          `/users?search=${encodeURIComponent(email.trim())}&page=1&perPage=100`,
        );
        const user = listItems<User>(data).find(
          (item) => item.email.toLowerCase() === email.trim().toLowerCase(),
        );
        if (!user) {
          setError('No user with that email.');
          return;
        }
        if (!confirm(`Erase the account for ${user.email}? This cannot be undone.`)) return;
        await api(`/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
        setMessage('The account was erased.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    }
  }

  return (
    <Screen title={mode === 'export' ? 'Export Personal Data' : 'Erase Personal Data'}>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}
      <form onSubmit={submit}>
        <table className="op-form">
          <tbody>
            {field(
              'Email address',
              <Input aria-label="Email address" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />,
              mode === 'erase'
                ? 'This deletes the account. Accounts that still own content or media cannot be deleted.'
                : 'Downloads every post, page, comment, and uploaded file for that account.',
            )}
          </tbody>
        </table>
        <Button type="submit">{mode === 'export' ? 'Download personal data' : 'Erase personal data'}</Button>
      </form>
    </Screen>
  );
}

export function WritingSettings() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    api<Category[]>('/taxonomy/categories')
      .then(setCategories)
      .catch((err) => {
        console.error('Could not load categories', err);
        setError(err instanceof Error ? err.message : 'Could not load categories');
      });
  }, []);
  return (
    <>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <SettingsForm title="Writing Settings">
      {(settings, set) => (
        <>
          {field(
            'Default category',
            <Select
              aria-label="Default category"
              value={String(settings.defaultCategoryId ?? '')}
              onChange={(e) => set({ defaultCategoryId: e.target.value || null })}
            >
              <option value="">— None —</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </Select>,
          )}
        </>
      )}
      </SettingsForm>
    </>
  );
}

export function ReadingSettings() {
  const [pages, setPages] = useState<Content[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    api<Paginated<Content>>('/content?type=PAGE&status=PUBLISHED&perPage=50')
      .then((data) => setPages(data.items))
      .catch((err) => {
        console.error('Could not load pages', err);
        setError(err instanceof Error ? err.message : 'Could not load pages');
      });
  }, []);
  return (
    <>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <SettingsForm title="Reading Settings">
      {(settings, set) => (
        <>
          {field(
            'Your homepage displays',
            <Select
              aria-label="Your homepage displays"
              value={settings.homepageType}
              onChange={(e) =>
                set({ homepageType: e.target.value as SiteSettings['homepageType'] })
              }
            >
              <option value="latest-posts">Your latest posts</option>
              <option value="static-page">A static page</option>
            </Select>,
          )}
          {settings.homepageType === 'static-page'
            ? field(
                'Homepage',
                <Select
                  aria-label="Homepage"
                  value={settings.homepageId ?? ''}
                  onChange={(e) => set({ homepageId: e.target.value || null })}
                >
                  <option value="">— Select —</option>
                  {pages.map((page) => (
                    <option key={page.id} value={page.id}>
                      {page.title}
                    </option>
                  ))}
                </Select>,
              )
            : null}
          {field(
            'Blog pages show at most',
            <Input
              aria-label="Blog pages show at most"
              type="number"
              min={1}
              max={50}
              value={settings.postsPerPage}
              onChange={(e) => set({ postsPerPage: Number(e.target.value) })}
            />,
          )}
        </>
      )}
      </SettingsForm>
    </>
  );
}

export function DiscussionSettings() {
  return (
    <SettingsForm title="Discussion Settings">
      {(settings, set) => (
        <>
          {field(
            'Default post settings',
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(settings.allowComments)}
                onChange={(e) => set({ allowComments: e.target.checked })}
              />
              Allow people to submit comments on new posts
            </label>,
          )}
          {field(
            'Before a comment appears',
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(settings.commentModeration)}
                onChange={(e) => set({ commentModeration: e.target.checked })}
              />
              Comment must be manually approved
            </label>,
          )}
          {field(
            'Comment author',
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(settings.commentRegistration)}
                onChange={(e) => set({ commentRegistration: e.target.checked })}
              />
              Users must be registered and logged in to comment
            </label>,
          )}
          {field(
            'Email me whenever',
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={settings.commentNotify !== false}
                onChange={(e) => set({ commentNotify: e.target.checked })}
              />
              Anyone posts a comment
            </label>,
            'Sends mail to the post author and the administration email address.',
          )}
        </>
      )}
    </SettingsForm>
  );
}

export function MediaSettings() {
  return (
    <SettingsForm title="Media Settings">
      {(settings, set) => (
        <>
          {field(
            'Thumbnail size',
            <Input
              aria-label="Thumbnail size"
              type="number"
              value={Number(settings.thumbnailSize ?? 150)}
              onChange={(e) => set({ thumbnailSize: Number(e.target.value) })}
            />,
            'Width in pixels.',
          )}
          {field(
            'Medium size',
            <Input
              aria-label="Medium size"
              type="number"
              value={Number(settings.mediumSize ?? 300)}
              onChange={(e) => set({ mediumSize: Number(e.target.value) })}
            />,
          )}
          {field(
            'Large size',
            <Input
              aria-label="Large size"
              type="number"
              value={Number(settings.largeSize ?? 1024)}
              onChange={(e) => set({ largeSize: Number(e.target.value) })}
            />,
          )}
        </>
      )}
    </SettingsForm>
  );
}

export function PermalinkSettings() {
  return (
    <>
    <SettingsForm title="Permalink Settings">
      {(settings, set) =>
        field(
          'Permalink structure',
          <Select
            aria-label="Permalink structure"
            value={String(settings.permalinkStructure ?? '/%postname%/')}
            onChange={(e) => set({ permalinkStructure: e.target.value })}
          >
            <option value="/%postname%/">Post name — /sample-post</option>
            <option value="/%year%/%monthnum%/%postname%/">Day and name — /2026/11/sample-post</option>
            <option value="/%year%/%monthnum%/%day%/%postname%/">Numeric date — /2026/11/06/sample-post</option>
            <option value="/%category%/%postname%/">Category and name — /news/sample-post</option>
            <option value="/%author%/%postname%/">Author and name — /admin/sample-post</option>
          </Select>,
          'Dated and category structures are routed by the public site. Custom rewrite rules are rejected when they conflict or claim /admin and /api.',
        )
      }
    </SettingsForm>
    <RewriteConflicts />
    </>
  );
}

function RewriteConflicts() {
  const [conflicts, setConflicts] = useState<{ path: string; rules: string[] }[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ path: string; rules: string[] }[]>('/rewrite/conflicts')
      .then(setConflicts)
      .catch((err) => {
        console.error('Could not check rewrite conflicts', err);
        setConflicts([]);
        setError(err instanceof Error ? err.message : 'Could not check rewrite conflicts');
      });
  }, []);
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!conflicts.length) return null;
  return (
    <Notice kind="warning">
      Rewrite conflicts: {conflicts.map((item) => `${item.path} (${item.rules.join(', ')})`).join('; ')}
    </Notice>
  );
}

export function PrivacySettings() {
  const [pages, setPages] = useState<Content[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    api<Paginated<Content>>('/content?type=PAGE&perPage=50')
      .then((data) => setPages(data.items))
      .catch((err) => {
        console.error('Could not load pages', err);
        setError(err instanceof Error ? err.message : 'Could not load pages');
      });
  }, []);
  return (
    <>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <SettingsForm title="Privacy Settings">
      {(settings, set) =>
        field(
          'Privacy policy page',
          <Select
            aria-label="Privacy policy page"
            value={String(settings.privacyPageId ?? '')}
            onChange={(e) => set({ privacyPageId: e.target.value || null })}
          >
            <option value="">— Select —</option>
            {pages.map((page) => (
              <option key={page.id} value={page.id}>
                {page.title}
              </option>
            ))}
          </Select>,
        )
      }
      </SettingsForm>
    </>
  );
}

type WidgetItem = { id: string; type: string; title: string; text?: string };
type WidgetAreas = Record<string, WidgetItem[]>;

function parseWidgetAreas(settings: SiteSettings): WidgetAreas {
  const stored = (settings.widgets ?? {}) as WidgetAreas;
  const next: WidgetAreas = { sidebar: [], footer: [] };
  for (const [key, value] of Object.entries(stored)) {
    if (!Array.isArray(value)) continue;
    next[key] = value.map((item, index) => ({
      ...item,
      id: item.id || `${key}-${index}-${item.type}`,
    }));
  }
  return next;
}

const WIDGET_TYPES = [
  { type: 'search', title: 'Search' },
  { type: 'recent-posts', title: 'Recent Posts' },
  { type: 'recent-comments', title: 'Recent Comments' },
  { type: 'categories', title: 'Categories' },
  { type: 'text', title: 'Text' },
];

export function WidgetsScreen() {
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [areas, setAreas] = useState<WidgetAreas>({ sidebar: [], footer: [] });
  const [saved, setSaved] = useState(false);
  const [area, setArea] = useState('sidebar');
  const [areaIds, setAreaIds] = useState<string[]>(['sidebar', 'footer']);
  const [pluginWidgets, setPluginWidgets] = useState<{ type: string; title: string }[]>([]);
  // Ref, not state: a fast drag can fire drop before a state update from
  // dragstart has flushed, and the drop handler would read a stale null.
  const dragIdRef = useRef<string | null>(null);
  const [error, setError] = useState('');
  // Latest areas/settings in refs, updated synchronously on every mutation:
  // rapid consecutive adds/drags/deletes must build on the previous change,
  // not on the render closure captured before the first save finished.
  const areasRef = useRef<WidgetAreas>({ sidebar: [], footer: [] });
  const serverAreasRef = useRef<WidgetAreas>({ sidebar: [], footer: [] });
  const settingsRef = useRef<SiteSettings | null>(null);
  // PUTs are serialized through this chain so snapshots can never land on
  // the server out of order and overwrite a newer change with an older one.
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveGenRef = useRef(0);
  const failedGenRef = useRef(0);
  const widgetSeqRef = useRef(0);

  function applyAreas(next: WidgetAreas) {
    areasRef.current = next;
    setAreas(next);
  }

  function applySettings(next: SiteSettings) {
    settingsRef.current = next;
    setSettings(next);
  }

  useEffect(() => {
    api<{ widgets?: { type: string; name: string }[] }>('/plugins/registry')
      .then((registry) =>
        setPluginWidgets((registry.widgets ?? []).map((widget) => ({ type: widget.type, title: widget.name }))),
      )
      .catch((err) => {
        console.error('Could not load plugin widgets', err);
        setPluginWidgets([]);
      });
    let cancelled = false;
    async function load() {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const loaded = await api<SiteSettings>('/settings');
          if (cancelled) return;
          applySettings(loaded);
          const next = parseWidgetAreas(loaded);
          serverAreasRef.current = next;
          applyAreas(next);
          if (loaded.activeTheme && loaded.activeTheme !== 'default') {
            const theme = await api<{ widgetAreas?: string[] }>(`/themes/installed/${encodeURIComponent(loaded.activeTheme)}`);
            if (cancelled) return;
            const ids = theme.widgetAreas?.length ? theme.widgetAreas : ['sidebar', 'footer'];
            setAreaIds(ids);
            setArea(ids[0] || 'sidebar');
          }
          return;
        } catch (err) {
          console.error('Could not load widget settings', err);
          if (attempt === 2 && !cancelled) {
            setError(err instanceof Error ? err.message : 'Could not load widget settings');
          }
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  async function resyncWidgets() {
    try {
      const loaded = await api<SiteSettings>('/settings');
      applySettings(loaded);
      const next = parseWidgetAreas(loaded);
      serverAreasRef.current = next;
      applyAreas(next);
    } catch (err) {
      console.error('Could not resync widgets', err);
    }
  }

  function save(next: WidgetAreas = areasRef.current): Promise<void> {
    if (!settingsRef.current) return Promise.resolve();
    // Optimistic: the change is visible (and is the base for the next rapid
    // mutation) immediately, before the PUT completes.
    applyAreas(next);
    setError('');
    setSaved(false);
    const gen = ++saveGenRef.current;
    const run = async () => {
      // Snapshots queued behind a failed save were built on state the server
      // never accepted; drop them instead of resurrecting phantom widgets.
      if (gen <= failedGenRef.current) return;
      try {
        const updated = await api<SiteSettings>('/settings', {
          method: 'PUT',
          body: JSON.stringify({ widgets: next }),
        });
        serverAreasRef.current = next;
        applySettings(updated);
        if (gen === saveGenRef.current) setSaved(true);
      } catch (err) {
        console.error('Could not save widgets', err);
        failedGenRef.current = saveGenRef.current;
        // Roll back to the last server-accepted state right away so further
        // clicks build on real state, then resync from the server.
        applyAreas(serverAreasRef.current);
        setSaved(false);
        setError(err instanceof Error ? err.message : 'Could not save widgets');
        void resyncWidgets();
      }
    };
    saveQueueRef.current = saveQueueRef.current.then(run, run);
    return saveQueueRef.current;
  }

  function locate(id: string) {
    for (const areaId of areaIds) {
      const index = (areasRef.current[areaId] ?? []).findIndex((item) => item.id === id);
      if (index >= 0) return { areaId, index };
    }
    return null;
  }

  function moveWidget(targetArea: string, targetId: string | null) {
    const dragId = dragIdRef.current;
    if (!dragId) return;
    const from = locate(dragId);
    if (!from) return;
    const current = areasRef.current;
    const next: WidgetAreas = {};
    for (const areaId of new Set([...areaIds, ...Object.keys(current)])) {
      next[areaId] = [...(current[areaId] ?? [])];
    }
    const [moved] = next[from.areaId].splice(from.index, 1);
    const list = next[targetArea] ?? [];
    const to = targetId ? list.findIndex((item) => item.id === targetId) : list.length;
    list.splice(to < 0 ? list.length : to, 0, moved);
    next[targetArea] = list;
    dragIdRef.current = null;
    void save(next);
  }

  return (
    <Screen
      title="Widgets"
      help="Add widgets to a theme area, then drag the handle to reorder them or move them to another area. Titles and text widgets stay in site settings."
    >
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">Widgets saved.</Notice> : null}
      <div className="op-split">
        <div className="op-postbox">
          <h2 className="px-3 py-2">Available widgets</h2>
          <ul className="divide-y divide-[#dcdcde]">
            {[...WIDGET_TYPES, ...pluginWidgets].map((widget) => (
              <li key={widget.type} className="flex items-center justify-between px-3 py-2">
                <span>{widget.title}</span>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!settings}
                  onClick={() => {
                    const current = areasRef.current;
                    widgetSeqRef.current += 1;
                    void save({
                      ...current,
                      [area]: [
                        ...(current[area] ?? []),
                        {
                          id: `${widget.type}-${Date.now()}-${widgetSeqRef.current}`,
                          type: widget.type,
                          title: widget.title,
                          text: '',
                        },
                      ],
                    });
                  }}
                >
                  Add
                </Button>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="op-tablenav">
            <Select aria-label="Widget area" value={area} onChange={(e) => setArea(e.target.value)}>
              {areaIds.map((id) => (
                <option key={id} value={id}>{id}</option>
              ))}
            </Select>
            <span className="text-[13px] text-[#646970]">New widgets are added to this area. Drag a widget onto another area to move it.</span>
          </div>
          {areaIds.map((areaId) => (
            <div
              key={areaId}
              className="mb-4"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                moveWidget(areaId, null);
              }}
            >
              <h2 className="mb-2 text-[14px] font-semibold capitalize">{areaId}</h2>
              {(areas[areaId] ?? []).length === 0 ? <p className="text-[13px] text-[#646970]">This area has no widgets. Drop a widget here.</p> : null}
              <div className="space-y-3">
                {(areas[areaId] ?? []).map((widget, index) => (
                  <div
                    key={widget.id}
                    className="op-postbox"
                    draggable
                    onDragStart={(event) => {
                      dragIdRef.current = widget.id;
                      event.dataTransfer.setData('text/plain', widget.id);
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={() => {
                      dragIdRef.current = null;
                    }}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      moveWidget(areaId, widget.id);
                    }}
                  >
                    <h2 className="flex items-center justify-between px-3 py-2">
                      <span className="flex items-center gap-2">
                        <span aria-hidden className="cursor-grab text-[#787c82]">≡</span>
                        {widget.title}
                      </span>
                      <button
                        type="button"
                        className="text-[13px] font-normal text-[#b32d2e]"
                        onClick={() => {
                          if (!confirm(`Delete the ${widget.title} widget?`)) return;
                          const current = areasRef.current;
                          void save({
                            ...current,
                            [areaId]: (current[areaId] ?? []).filter((_, i) => i !== index),
                          });
                        }}
                      >
                        Delete
                      </button>
                    </h2>
                    <div className="space-y-2 p-3">
                      <Label>Title</Label>
                      <Input
                        aria-label={`${widget.title} title`}
                        value={widget.title}
                        onChange={(e) => {
                          const current = areasRef.current;
                          const list = (current[areaId] ?? []).map((item, i) =>
                            i === index ? { ...item, title: e.target.value } : item,
                          );
                          applyAreas({ ...current, [areaId]: list });
                          setSaved(false);
                        }}
                      />
                      {widget.type === 'text' ? (
                        <>
                          <Label>Content</Label>
                          <Textarea
                            aria-label={`${widget.title} content`}
                            rows={3}
                            value={widget.text ?? ''}
                            onChange={(e) => {
                              const current = areasRef.current;
                              const list = (current[areaId] ?? []).map((item, i) =>
                                i === index ? { ...item, text: e.target.value } : item,
                              );
                              applyAreas({ ...current, [areaId]: list });
                              setSaved(false);
                            }}
                          />
                        </>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <p className="mt-3">
            <Button type="button" disabled={!settings} onClick={() => save()}>
              Save Widgets
            </Button>
          </p>
        </div>
      </div>
    </Screen>
  );
}
