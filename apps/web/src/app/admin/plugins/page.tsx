'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client-api';
import { Notice, Screen } from '@/components/admin/screen';
import {
  describeBulkResults,
  normalizeBulkResults,
  type BulkItemResult,
} from '@/components/admin/bulk-results';

interface PluginItem {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  enabled: boolean;
  loaded: boolean;
  permissions?: string[];
  requires?: { openpress?: string };
  dependencies?: string[];
  allowedHosts?: string[];
  sandbox?: boolean;
  canRollback?: boolean;
  /** Must-use plugin: always active, read-only in the admin. */
  mustUse?: boolean;
  error?: string | null;
}

interface StagedPlugin {
  token: string;
  hash: string;
  signatureStatus: 'trusted' | 'unsigned' | 'invalid';
  permissions: string[];
  allowedHosts: string[];
  requires?: { openpress?: string };
  manifest: { id: string; name: string; version: string; description?: string };
}

export default function PluginsPage() {
  const [plugins, setPlugins] = useState<PluginItem[]>([]);
  const [view, setView] = useState<'all' | 'active' | 'inactive'>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [review, setReview] = useState<StagedPlugin | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkAction, setBulkAction] = useState<'activate' | 'deactivate' | 'delete'>('activate');
  const [bulkNotice, setBulkNotice] = useState<{ kind: 'success' | 'warning' | 'error'; lines: string[] } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    api<PluginItem[]>('/plugins')
      .then(setPlugins)
      .catch((err) => {
        console.error('Could not load plugins', err);
        setError(err instanceof Error ? err.message : 'Could not load plugins');
      });
  }, []);

  useEffect(load, [load]);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', files[0]);
      const staged = await api<StagedPlugin>('/plugins/stage', { method: 'POST', body: fd });
      setReview(staged);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function toggle(id: string) {
    setBusy(true);
    setError('');
    try {
      await api(`/plugins/${encodeURIComponent(id)}/toggle`, { method: 'PATCH' });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!confirm('Delete this plugin permanently?')) return;
    setError('');
    try {
      await api(`/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  }

  const visible = plugins.filter(
    (plugin) => view === 'all' || (view === 'active' ? plugin.enabled : !plugin.enabled),
  );
  const selectable = visible.filter((plugin) => !plugin.mustUse);
  const allSelected =
    selectable.length > 0 && selectable.every((plugin) => selected.has(plugin.id));

  function toggleSelected(id: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function applyBulk() {
    const ids = selectable.filter((plugin) => selected.has(plugin.id)).map((plugin) => plugin.id);
    if (!ids.length) return;
    if (
      bulkAction === 'delete' &&
      !confirm(`Delete ${ids.length} plugin${ids.length === 1 ? '' : 's'} permanently?`)
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setBulkNotice(null);
    try {
      const payload = await api<unknown>('/plugins/bulk', {
        method: 'POST',
        body: JSON.stringify({ action: bulkAction, ids }),
      });
      const results: BulkItemResult[] = normalizeBulkResults(payload, ids);
      const label =
        bulkAction === 'activate'
          ? 'Bulk activate'
          : bulkAction === 'deactivate'
            ? 'Bulk deactivate'
            : 'Bulk delete';
      setBulkNotice(
        describeBulkResults(label, results, (id) => plugins.find((p) => p.id === id)?.name ?? id),
      );
      // Keep only the failures selected so they can be retried.
      setSelected(new Set(results.filter((result) => !result.ok).map((result) => result.id)));
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk action failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      title="Plugins"
      action={{ href: '/admin/plugins/new', label: 'Add Plugin' }}
      help="Active plugins run on the server. Deactivate one before you delete it if it is still handling a request."
    >
      <input
        aria-label="Plugin zip file"
        ref={fileRef}
        type="file"
        accept=".zip"
        className="hidden"
        onChange={(e) => upload(e.target.files)}
      />
      <p className="op-description mb-3">
        A plugin zip contains plugin.json and a main file that exports activate(ctx). Uploads stop on a permission review before anything is installed. Each plugin then runs in its own process; content, storage, email, and network calls work only when the manifest declares them.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {bulkNotice ? (
        <Notice kind={bulkNotice.kind}>
          {bulkNotice.lines.map((line) => (
            <span key={line} className="block">
              {line}
            </span>
          ))}
        </Notice>
      ) : null}
      {review ? (
        <div className="op-postbox mb-4">
          <h2 className="px-3 py-2">Review {review.manifest.name}</h2>
          <div className="space-y-2 p-3 text-[13px]">
            <p>
              Version {review.manifest.version}. Signature: {review.signatureStatus}. Package hash {review.hash.slice(0, 12)}.
            </p>
            <p>Permissions: {review.permissions.length ? review.permissions.join(', ') : 'hooks only'}</p>
            <p>Allowed hosts: {review.allowedHosts.length ? review.allowedHosts.join(', ') : 'none'}</p>
            <p>The plugin runs in a separate process. These permissions are the only host APIs it can call.</p>
            <div className="flex gap-2">
              <button
                type="button"
                className="border border-[#3858e9] bg-[#3858e9] px-3 py-1 text-white"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    await api(`/plugins/stage/${encodeURIComponent(review.token)}/commit`, { method: 'POST' });
                    setReview(null);
                    load();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Install failed');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Install
              </button>
              <button type="button" onClick={() => setReview(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <ul className="op-subsubsub">
        {(
          [
            ['all', 'All'],
            ['active', 'Active'],
            ['inactive', 'Inactive'],
          ] as const
        ).map(([key, label]) => {
          const count =
            key === 'active'
              ? plugins.filter((plugin) => plugin.enabled).length
              : key === 'inactive'
                ? plugins.filter((plugin) => !plugin.enabled).length
                : plugins.length;
          return (
            <li key={key}>
              <button type="button" className={view === key ? 'is-current' : undefined} onClick={() => setView(key)}>
                {label} <span className="op-status">({count})</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="op-tablenav flex items-center gap-2">
        <label className="sr-only" htmlFor="plugin-bulk-action">
          Bulk action
        </label>
        <select
          id="plugin-bulk-action"
          className="min-h-[30px] rounded-[3px] border border-[#8c8f94] bg-white px-2 text-[13px]"
          value={bulkAction}
          onChange={(e) => setBulkAction(e.target.value as typeof bulkAction)}
        >
          <option value="activate">Activate</option>
          <option value="deactivate">Deactivate</option>
          <option value="delete">Delete</option>
        </select>
        <button
          type="button"
          className="min-h-[30px] rounded-[3px] border border-[#3858e9] bg-[#f6f7f7] px-3 text-[13px] text-[#3858e9] disabled:cursor-not-allowed disabled:opacity-60"
          disabled={busy || selected.size === 0}
          onClick={applyBulk}
        >
          Apply
        </button>
        <span className="text-[13px] text-[#646970]">
          {selected.size} selected
        </span>
      </div>
      <table className="op-list">
        <thead>
          <tr>
            <th className="w-8">
              <input
                type="checkbox"
                aria-label="Select all plugins"
                checked={allSelected}
                disabled={busy || selectable.length === 0}
                ref={(el) => {
                  if (el) el.indeterminate = !allSelected && selectable.some((p) => selected.has(p.id));
                }}
                onChange={(e) =>
                  setSelected(e.target.checked ? new Set(selectable.map((p) => p.id)) : new Set())
                }
              />
            </th>
            <th>Plugin</th>
            <th>Description</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((p) => (
            <tr key={p.id}>
              <td>
                <input
                  type="checkbox"
                  aria-label={`Select ${p.name}`}
                  checked={selected.has(p.id)}
                  disabled={busy || p.mustUse}
                  title={p.mustUse ? 'Must-use plugins cannot be selected' : undefined}
                  onChange={(e) => toggleSelected(p.id, e.target.checked)}
                />
              </td>
              <td>
                <span className="op-row-title">{p.name}</span>
                {p.mustUse ? (
                  <span className="ml-2 rounded-[3px] border border-[#8c8f94] bg-[#f0f0f1] px-1.5 py-0.5 text-[11px] text-[#50575e]">
                    Must-use
                  </span>
                ) : null}
                <div className="op-row-actions">
                  {p.mustUse ? (
                    <span className="text-[#646970]">
                      Must-use plugins are always active and cannot be deactivated or deleted here.
                    </span>
                  ) : (
                    <>
                  <button type="button" disabled={busy} onClick={() => toggle(p.id)}>
                    {p.enabled ? 'Deactivate' : 'Activate'}
                  </button>
                  {' | '}
                  {p.canRollback ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setError('');
                          try {
                            await api(`/plugins/${encodeURIComponent(p.id)}/rollback`, { method: 'POST' });
                            load();
                          } catch (err) {
                            setError(err instanceof Error ? err.message : 'Rollback failed');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Rollback
                      </button>
                      {' | '}
                    </>
                  ) : null}
                  <button type="button" className="is-delete" disabled={busy} onClick={() => remove(p.id)}>
                    Delete
                  </button>
                    </>
                  )}
                </div>
              </td>
              <td>
                {p.description}
                <div className="mt-1 text-[12px] text-[#646970]">
                  Version {p.version}
                  {p.author ? ` | By ${p.author}` : ''} | {p.mustUse ? 'Must-use (always active)' : p.enabled ? 'Active' : 'Inactive'}
                  {p.requires?.openpress ? ` | Requires OpenPress ${p.requires.openpress}` : ''}
                  {p.dependencies?.length ? ` | Depends on ${p.dependencies.join(', ')}` : ''}
                  <br />
                  Sandbox: {p.sandbox ? 'isolated process' : 'off'}
                  {' | '}
                  Permissions: {p.permissions?.length ? p.permissions.join(', ') : 'hooks only'}
                  {p.error ? <span className="text-[#b32d2e]"> — {p.error}</span> : null}
                </div>
              </td>
            </tr>
          ))}
          {plugins.length === 0 ? (
            <tr>
              <td colSpan={3}>
                No plugins found.{' '}
                <button type="button" onClick={() => fileRef.current?.click()}>
                  Upload a plugin zip
                </button>
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </Screen>
  );
}
