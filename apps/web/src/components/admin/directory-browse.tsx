'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/client-api';
import { Button, Input } from '@/components/ui';
import { Notice } from '@/components/admin/screen';

interface RegistryPackage {
  kind: 'plugin' | 'theme';
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string | null;
  tags: string[];
  sha256: string | null;
  signature: string;
  permissions: string[];
  screenshots: string[];
  installedVersion: string | null;
  installed: boolean;
  updateAvailable: boolean;
}

interface BrowseResult {
  packages: RegistryPackage[];
  tags: string[];
  registryUrl: string;
  configured: boolean;
  feedName: string | null;
  fetchedAt: string | null;
  error: string | null;
  note: string | null;
}

interface StageResult {
  kind: string;
  warnings: string[];
  staged: {
    token: string;
    manifest: { id?: string; name: string; version: string };
    hash: string;
    signatureStatus: string;
    permissions?: string[];
    warnings?: string[];
  };
}

/**
 * Directory browse/search for plugins or themes from the configured
 * registry feed. Install = download + hash verify + stage; the review
 * card below is the human gate before commit, same as zip upload.
 */
export function DirectoryBrowse({ kind }: { kind: 'plugin' | 'theme' }) {
  const [result, setResult] = useState<BrowseResult | null>(null);
  const [q, setQ] = useState('');
  const [tag, setTag] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [registryUrl, setRegistryUrl] = useState('');
  const [review, setReview] = useState<StageResult | null>(null);
  const [busy, setBusy] = useState('');

  const load = useCallback(
    async (force = false) => {
      setError('');
      try {
        const params = new URLSearchParams({ kind });
        if (q) params.set('q', q);
        if (tag) params.set('tag', tag);
        if (force) params.set('force', '1');
        const data = await api<BrowseResult>(`/plugins/directory?${params.toString()}`);
        setResult(data);
        setRegistryUrl(data.registryUrl);
      } catch (err) {
        // Unconfigured registry: still show the settings form.
        try {
          const settings = await api<BrowseResult>('/plugins/directory/settings');
          setResult({ ...settings, packages: [], tags: [] });
          setRegistryUrl(settings.registryUrl);
        } catch {
          setError(err instanceof Error ? err.message : 'Could not load the directory');
        }
      }
    },
    [kind, q, tag],
  );

  useEffect(() => {
    let live = true;
    api<BrowseResult>(`/plugins/directory?kind=${kind}`)
      .then((data) => {
        if (!live) return;
        setResult(data);
        setRegistryUrl(data.registryUrl);
      })
      .catch(() =>
        api<BrowseResult>('/plugins/directory/settings')
          .then((settings) => {
            if (!live) return;
            setResult({ ...settings, packages: [], tags: [] });
            setRegistryUrl(settings.registryUrl);
          })
          .catch((err) => {
            if (live) setError(err instanceof Error ? err.message : 'Could not load the directory');
          }),
      );
    return () => {
      live = false;
    };
  }, [kind]);

  async function saveRegistry() {
    setError('');
    try {
      await api('/plugins/directory/settings', {
        method: 'PUT',
        body: JSON.stringify({ registryUrl }),
      });
      setMessage('Registry saved.');
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the registry URL');
    }
  }

  async function stage(pkg: RegistryPackage) {
    setBusy(pkg.id);
    setError('');
    try {
      const data = await api<StageResult>('/plugins/directory/stage', {
        method: 'POST',
        body: JSON.stringify({ kind, id: pkg.id }),
      });
      setReview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not stage the package');
    } finally {
      setBusy('');
    }
  }

  async function commitReview() {
    if (!review) return;
    setBusy('commit');
    setError('');
    try {
      const path =
        kind === 'plugin'
          ? `/plugins/stage/${encodeURIComponent(review.staged.token)}/commit`
          : `/themes/stage/${encodeURIComponent(review.staged.token)}/commit`;
      await api(path, { method: 'POST', body: JSON.stringify({}) });
      setMessage(`${review.staged.manifest.name} ${review.staged.manifest.version} installed.`);
      setReview(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Install failed');
    } finally {
      setBusy('');
    }
  }

  return (
    <section className="mb-8">
      <h2 className="mb-2 text-[15px] font-semibold">
        {kind === 'plugin' ? 'Plugin directory' : 'Theme directory'}
      </h2>
      {message ? <Notice kind="success">{message}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {result?.note ? <Notice kind="warning">{result.note}</Notice> : null}
      {result?.error ? <Notice kind="warning">Last registry fetch failed: {result.error}</Notice> : null}
      <div className="mb-4 flex max-w-2xl flex-wrap items-end gap-2">
        <label className="min-w-64 flex-1">
          Registry feed URL (https JSON)
          <Input
            value={registryUrl}
            onChange={(event) => setRegistryUrl(event.target.value)}
            placeholder="https://example.com/openpress-registry.json"
          />
        </label>
        <Button type="button" variant="secondary" onClick={() => void saveRegistry()}>
          Save registry
        </Button>
        <Button type="button" variant="secondary" onClick={() => void load(true)}>
          Refresh
        </Button>
      </div>
      {result?.configured ? (
        <>
          <div className="mb-4 flex max-w-2xl flex-wrap items-end gap-2">
            <label className="min-w-48 flex-1">
              Search
              <Input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Name, tag, author…" />
            </label>
            <label>
              Tag
              <select
                className="block border border-[#8c8f94] bg-white px-2 py-1.5"
                value={tag}
                onChange={(event) => setTag(event.target.value)}
              >
                <option value="">All tags</option>
                {result.tags.map((entry) => (
                  <option key={entry} value={entry}>
                    {entry}
                  </option>
                ))}
              </select>
            </label>
            <Button type="button" onClick={() => void load()}>
              Search
            </Button>
          </div>
          <p className="mb-3 text-[13px] text-[#646970]">
            {result.feedName ?? 'Registry'}
            {result.fetchedAt ? ` · fetched ${new Date(result.fetchedAt).toLocaleString()}` : ''}
          </p>
          {result.packages.length === 0 ? (
            <p>No packages match.</p>
          ) : (
            <ul className="grid max-w-5xl gap-3 md:grid-cols-2">
              {result.packages.map((pkg) => (
                <li key={pkg.id} className="op-postbox p-3">
                  {pkg.screenshots[0] ? (
                    // Registry screenshots are remote metadata, shown as-is.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={pkg.screenshots[0]} alt="" className="mb-2 h-32 w-full object-cover" />
                  ) : null}
                  <div className="flex items-baseline justify-between gap-2">
                    <strong>{pkg.name}</strong>
                    <span className="text-[13px] text-[#646970]">v{pkg.version}</span>
                  </div>
                  <p className="my-1 text-[13px]">{pkg.description || 'No description.'}</p>
                  <p className="text-[12px] text-[#646970]">
                    {pkg.author ? `By ${pkg.author} · ` : ''}
                    {pkg.signature === 'signed' ? 'Signed package' : 'Unsigned package'}
                    {pkg.sha256 ? ' · hash in feed' : ' · no hash in feed'}
                    {pkg.tags.length ? ` · ${pkg.tags.join(', ')}` : ''}
                  </p>
                  {pkg.permissions.length ? (
                    <p className="text-[12px] text-[#646970]">Permissions: {pkg.permissions.join(', ')}</p>
                  ) : null}
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      type="button"
                      disabled={busy === pkg.id || (pkg.installed && !pkg.updateAvailable)}
                      onClick={() => void stage(pkg)}
                    >
                      {pkg.updateAvailable
                        ? `Update from ${pkg.installedVersion}`
                        : pkg.installed
                          ? 'Installed'
                          : 'Install…'}
                    </Button>
                    {pkg.homepage ? (
                      <a href={pkg.homepage} target="_blank" rel="noreferrer">
                        Homepage
                      </a>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
      {review ? (
        <div className="op-postbox mt-4 max-w-2xl p-4" role="dialog" aria-label="Install review">
          <h3 className="mb-2 font-semibold">
            Review install: {review.staged.manifest.name} v{review.staged.manifest.version}
          </h3>
          <p className="text-[13px]">
            Signature: {review.staged.signatureStatus} · Package hash {review.staged.hash.slice(0, 12)}…
          </p>
          {review.staged.permissions?.length ? (
            <p className="text-[13px]">Permissions requested: {review.staged.permissions.join(', ')}</p>
          ) : null}
          {[...review.warnings, ...(review.staged.warnings ?? [])].map((warning) => (
            <Notice key={warning} kind="warning">
              {warning}
            </Notice>
          ))}
          <div className="mt-3 flex gap-2">
            <Button type="button" disabled={busy === 'commit'} onClick={() => void commitReview()}>
              Install
            </Button>
            <Button type="button" variant="secondary" onClick={() => setReview(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
