'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteSettings } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { Button } from '@/components/ui';
import { Notice, Screen } from '@/components/admin/screen';
import { DirectoryBrowse } from '@/components/admin/directory-browse';
import {
  describeBulkResults,
  type BulkItemResult,
} from '@/components/admin/bulk-results';

interface ThemeItem {
  id: string;
  name: string;
  description?: string;
  author?: string;
  version: string;
  builtIn: boolean;
}

/** POST /themes/stage response: nothing is installed until commit. */
interface StagedTheme {
  token: string;
  manifest: {
    id?: string;
    name: string;
    version: string;
    author?: string;
    description?: string;
    engine?: string;
    dependencies?: unknown;
  };
  hash: string;
  signatureStatus: string;
  engine: string;
  dependencies?: unknown;
  codeTheme: boolean;
}

function dependencyList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).map(
      ([name, range]) => `${name} ${String(range)}`,
    );
  }
  return [];
}

export default function ThemesPage() {
  const [themes, setThemes] = useState<ThemeItem[]>([]);
  const [active, setActive] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [review, setReview] = useState<StagedTheme | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkNotice, setBulkNotice] = useState<{ kind: 'success' | 'warning' | 'error'; lines: string[] } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    fetch('/api/themes')
      .then((r) => {
        if (!r.ok) throw new Error(`Could not load themes (${r.status})`);
        return r.json();
      })
      .then(setThemes)
      .catch((err) => {
        console.error('Could not load themes', err);
        setError(err instanceof Error ? err.message : 'Could not load themes');
      });
    api<SiteSettings>('/settings')
      .then((s) => setActive(s.activeTheme))
      .catch((err) => {
        console.error('Could not load site settings', err);
        setError(err instanceof Error ? err.message : 'Could not load site settings');
      });
  }, []);

  useEffect(load, [load]);

  async function activate(id: string) {
    setBusy(true);
    setError('');
    try {
      await api('/settings', {
        method: 'PUT',
        body: JSON.stringify({ activeTheme: id }),
      });
      setActive(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  }

  // Upload stages the zip for review only; nothing is installed until
  // the admin confirms on the review card (Install commits, Cancel
  // discards the stage). There is no direct-upload fallback.
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const fd = new FormData();
      fd.append('file', files[0]);
      const staged = await api<StagedTheme>('/themes/stage', { method: 'POST', body: fd });
      if (!staged?.token || !staged.manifest) {
        throw new Error('The server did not return a theme review. Nothing was installed.');
      }
      setReview(staged);
    } catch (err) {
      setReview(null);
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function installStaged() {
    if (!review) return;
    setBusy(true);
    setError('');
    try {
      const installed = await api<ThemeItem>(
        `/themes/stage/${encodeURIComponent(review.token)}/commit`,
        { method: 'POST' },
      );
      setReview(null);
      setMessage(
        `${installed?.name || review.manifest.name} ${installed?.version || review.manifest.version} installed. Activate it below when you are ready.`,
      );
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Install failed');
    } finally {
      setBusy(false);
    }
  }

  async function cancelStaged() {
    if (!review) return;
    setBusy(true);
    setError('');
    try {
      await api(`/themes/stage/${encodeURIComponent(review.token)}`, { method: 'DELETE' });
      setReview(null);
      setMessage('Theme upload discarded. Nothing was installed.');
    } catch (err) {
      // The stage may already have expired; either way it cannot be
      // installed from here, so close the review and say what happened.
      setReview(null);
      setError(
        err instanceof Error
          ? `Could not discard the staged theme: ${err.message}`
          : 'Could not discard the staged theme',
      );
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!confirm('Delete this theme?')) return;
    setError('');
    try {
      await api(`/themes/installed/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (active === id) await activate('default');
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  }

  // No bulk theme endpoint exists, so delete one by one over the existing
  // DELETE and report a result per theme.
  const deletable = themes.filter((theme) => !theme.builtIn);
  const allSelected =
    deletable.length > 0 && deletable.every((theme) => selected.has(theme.id));

  function toggleSelected(id: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function bulkDelete() {
    const ids = deletable.filter((theme) => selected.has(theme.id)).map((theme) => theme.id);
    if (!ids.length) return;
    if (!confirm(`Delete ${ids.length} theme${ids.length === 1 ? '' : 's'} permanently?`)) return;
    setBusy(true);
    setError('');
    setMessage('');
    setBulkNotice(null);
    const results: BulkItemResult[] = [];
    for (const id of ids) {
      try {
        await api(`/themes/installed/${encodeURIComponent(id)}`, { method: 'DELETE' });
        results.push({ id, ok: true });
      } catch (err) {
        results.push({
          id,
          ok: false,
          message: err instanceof Error ? err.message : 'Delete failed',
        });
      }
    }
    if (results.some((result) => result.ok && result.id === active)) {
      try {
        await activate('default');
      } catch {
        // activate() already surfaces the error; deleted themes stay deleted.
      }
    }
    setBulkNotice(
      describeBulkResults('Bulk delete', results, (id) => themes.find((t) => t.id === id)?.name ?? id),
    );
    setSelected(new Set(results.filter((result) => !result.ok).map((result) => result.id)));
    setBusy(false);
    load();
  }

  return (
    <Screen title="Themes">
      <div className="op-tablenav">
        <input
          aria-label="Theme zip file"
          ref={fileRef}
          type="file"
          accept=".zip"
          className="hidden"
          onChange={(e) => upload(e.target.files)}
        />
        <Button disabled={busy || review !== null} onClick={() => fileRef.current?.click()}>
          Add New Theme
        </Button>
      </div>
      <p className="op-description mb-4">
        A theme zip needs theme.json and an optional style.css. Built-in themes live in packages/themes.
        Uploading only stages the zip for review — nothing is installed until you confirm.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}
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
        <div className="op-postbox mb-4 max-w-xl">
          <h2 className="px-3 py-2">Review {review.manifest.name}</h2>
          <div className="space-y-2 p-3 text-[13px]">
            <p>
              Version {review.manifest.version} by {review.manifest.author || 'Unknown'}.
              {review.manifest.description ? ` ${review.manifest.description}` : ''}
            </p>
            <p>Engine: {review.engine || review.manifest.engine || 'runtime-v1'}</p>
            <p>
              Signature: {review.signatureStatus || 'unknown'}. Package hash{' '}
              {review.hash ? review.hash.slice(0, 12) : 'unknown'}.
            </p>
            <p>
              Dependencies:{' '}
              {dependencyList(review.dependencies ?? review.manifest.dependencies).length
                ? dependencyList(review.dependencies ?? review.manifest.dependencies).join(', ')
                : 'none'}
            </p>
            {review.codeTheme ? (
              <Notice kind="warning">
                This is a code theme: it runs its own program code on your server, with the same
                access as OpenPress itself. Only install it if you trust where it came from
                completely. It also stays inactive until code themes are switched on in the
                server settings.
              </Notice>
            ) : null}
            <div className="flex gap-2">
              <Button type="button" disabled={busy} onClick={installStaged}>
                Install
              </Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={cancelStaged}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      <div className="op-tablenav mb-3 flex items-center gap-2">
        <label className="flex items-center gap-2 text-[13px]">
          <input
            type="checkbox"
            aria-label="Select all deletable themes"
            checked={allSelected}
            disabled={busy || deletable.length === 0}
            ref={(el) => {
              if (el) el.indeterminate = !allSelected && deletable.some((t) => selected.has(t.id));
            }}
            onChange={(e) =>
              setSelected(e.target.checked ? new Set(deletable.map((t) => t.id)) : new Set())
            }
          />
          Select all
        </label>
        <Button
          type="button"
          variant="secondary"
          disabled={busy || selected.size === 0}
          onClick={bulkDelete}
        >
          Delete selected
        </Button>
        <span className="text-[13px] text-[#646970]">{selected.size} selected</span>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {themes.map((t) => (
          <div key={t.id} className="op-theme-card">
            <div className="op-theme-shot">
              <span className="dashicons dashicons-admin-appearance" />
            </div>
            <div className="op-theme-meta">
              <label className="mb-2 flex items-center gap-2 text-[13px] text-[#646970]">
                <input
                  type="checkbox"
                  aria-label={`Select ${t.name}`}
                  checked={selected.has(t.id)}
                  disabled={busy || t.builtIn}
                  title={t.builtIn ? 'Built-in themes cannot be deleted' : undefined}
                  onChange={(e) => toggleSelected(t.id, e.target.checked)}
                />
                {t.builtIn ? 'Built-in theme (cannot be deleted)' : 'Select for bulk delete'}
              </label>
              <h2>
                {t.name}
                {t.id === active ? <span className="ml-2 text-[#00a32a]">Active</span> : null}
              </h2>
              <p className="op-description">{t.description}</p>
              <p className="mt-1 text-[12px] text-[#646970]">
                By {t.author || 'Unknown'} · Version {t.version}
              </p>
              <div className="mt-3 flex gap-2">
                {t.id !== active ? (
                  <Button variant="secondary" disabled={busy} onClick={() => activate(t.id)}>
                    Activate
                  </Button>
                ) : null}
                {!t.builtIn ? (
                  <Button variant="ghost" disabled={busy} onClick={() => remove(t.id)}>
                    Delete
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        ))}
      </div>
      <DirectoryBrowse kind="theme" />
    </Screen>
  );
}
