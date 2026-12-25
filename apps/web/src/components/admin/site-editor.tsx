'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client-api';

/**
 * Site Editor (WP-parity P8): templates + template parts for the active
 * (or a chosen installed) theme, with database overrides, revert and
 * revision history. template-v1 themes edit HTML (strictly sanitized by
 * the API on save); runtime/default/react themes edit a block document
 * rendered in place of the named view / in layout slots.
 */

interface TemplateEntry {
  kind: 'template' | 'part';
  name: string;
  declared: boolean;
  overridden: boolean;
  format: 'html' | 'blocks';
  updatedAt: string | null;
}

interface SiteEditorList {
  activeTheme: string;
  theme: { id: string; name: string; engine: string };
  format: 'html' | 'blocks';
  templates: TemplateEntry[];
  parts: TemplateEntry[];
  installedThemes: { id: string; name: string; engine: string }[];
}

interface TemplateDetail {
  themeId: string;
  kind: 'template' | 'part';
  name: string;
  format: 'html' | 'blocks';
  origin: 'override' | 'theme' | 'starter';
  html: string;
  blocks: unknown[];
  updatedAt: string | null;
  revisions: { id: string; format: string; createdAt: string; authorId: string | null }[];
}

const DYNAMIC_BLOCKS = [
  'queryLoop', 'navigation', 'siteTitle', 'siteTagline', 'siteLogo',
  'postTitle', 'postContent', 'postDate', 'postAuthor', 'postFeaturedImage',
  'postExcerpt', 'latestPosts', 'latestComments', 'categories', 'tagCloud',
  'archives', 'calendar', 'pageList', 'search', 'loginOut', 'socialLinks',
];

export function SiteEditorScreen() {
  const [list, setList] = useState<SiteEditorList | null>(null);
  const [themeId, setThemeId] = useState('');
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [html, setHtml] = useState('');
  const [blocksText, setBlocksText] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const blockSeq = useRef(0);

  const loadList = useCallback(async (theme?: string) => {
    const query = theme ? `?theme=${encodeURIComponent(theme)}` : '';
    const data = await api<SiteEditorList>(`/themes/site-editor${query}`);
    setList(data);
    setThemeId(data.theme.id);
    return data;
  }, []);

  useEffect(() => {
    let cancelled = false;
    api<SiteEditorList>('/themes/site-editor')
      .then((data) => {
        if (cancelled) return;
        setList(data);
        setThemeId(data.theme.id);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load the site editor');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const open = async (entry: TemplateEntry) => {
    setError('');
    setNotice('');
    try {
      const data = await api<TemplateDetail>(
        `/themes/site-editor/template?theme=${encodeURIComponent(themeId)}&kind=${entry.kind}&name=${encodeURIComponent(entry.name)}`,
      );
      setDetail(data);
      setHtml(data.html);
      setBlocksText(JSON.stringify(data.blocks, null, 2));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the template');
    }
  };

  const save = async () => {
    if (!detail) return;
    setBusy(true);
    setError('');
    try {
      let blocks: unknown[] | undefined;
      if (detail.format === 'blocks') {
        blocks = JSON.parse(blocksText) as unknown[];
        if (!Array.isArray(blocks)) throw new Error('Blocks must be a JSON array');
      }
      const data = await api<TemplateDetail>(
        `/themes/site-editor/template?theme=${encodeURIComponent(themeId)}&kind=${detail.kind}&name=${encodeURIComponent(detail.name)}`,
        {
          method: 'PUT',
          body: JSON.stringify(detail.format === 'html' ? { html } : { blocks }),
        },
      );
      setDetail(data);
      setHtml(data.html);
      setBlocksText(JSON.stringify(data.blocks, null, 2));
      setNotice('Template override saved. It now wins over the theme file.');
      await loadList(themeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  const revert = async () => {
    if (!detail) return;
    setBusy(true);
    setError('');
    try {
      const data = await api<TemplateDetail>(
        `/themes/site-editor/template?theme=${encodeURIComponent(themeId)}&kind=${detail.kind}&name=${encodeURIComponent(detail.name)}`,
        { method: 'DELETE' },
      );
      setDetail(data);
      setHtml(data.html);
      setBlocksText(JSON.stringify(data.blocks, null, 2));
      setNotice('Override removed. The theme original is used again.');
      await loadList(themeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Revert failed');
    } finally {
      setBusy(false);
    }
  };

  const restore = async (revisionId: string) => {
    if (!detail) return;
    setBusy(true);
    setError('');
    try {
      const data = await api<TemplateDetail>(
        `/themes/site-editor/template/revisions/${encodeURIComponent(revisionId)}/restore?theme=${encodeURIComponent(themeId)}&kind=${detail.kind}&name=${encodeURIComponent(detail.name)}`,
        { method: 'POST', body: '{}' },
      );
      setDetail(data);
      setHtml(data.html);
      setBlocksText(JSON.stringify(data.blocks, null, 2));
      setNotice('Revision restored.');
      await loadList(themeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setBusy(false);
    }
  };

  const insertDynamicBlock = (type: string) => {
    try {
      const blocks = JSON.parse(blocksText || '[]') as unknown[];
      blockSeq.current += 1;
      blocks.push({ id: `dyn-${blockSeq.current}`, type, props: {}, content: [], children: [] });
      setBlocksText(JSON.stringify(blocks, null, 2));
    } catch {
      setError('Fix the blocks JSON before inserting a block');
    }
  };

  if (!list) {
    return (
      <div className="p-6">
        <h1 className="text-2xl font-bold">Site editor</h1>
        {error ? <p className="mt-4 text-red-600">{error}</p> : <p className="mt-4">Loading…</p>}
      </div>
    );
  }

  const renderEntries = (entries: TemplateEntry[]) => (
    <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
      {entries.map((entry) => (
        <li key={`${entry.kind}-${entry.name}`}>
          <button
            type="button"
            onClick={() => open(entry)}
            className={`flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-900 ${
              detail?.kind === entry.kind && detail?.name === entry.name ? 'bg-zinc-100 font-semibold dark:bg-zinc-900' : ''
            }`}
          >
            <span>{entry.name}</span>
            <span className="flex gap-1 text-xs">
              {entry.overridden ? (
                <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-700">customized</span>
              ) : null}
              {entry.declared ? (
                <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-zinc-600 dark:bg-zinc-800">theme</span>
              ) : null}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Site editor</h1>
          <p className="mt-1 text-sm text-zinc-500">
            Templates and template parts for {list.theme.name} ({list.theme.engine}).
            Saved overrides win over theme files; revert returns to the theme original.
            {list.format === 'blocks'
              ? ' This theme uses block-composed templates rendered in place of the named view; parts render in layout slots.'
              : ' HTML is strictly sanitized on save; use {{> header}} to include a part.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-sm">
            Theme{' '}
            <select
              value={themeId}
              onChange={(event) => {
                setDetail(null);
                loadList(event.target.value).catch((err) =>
                  setError(err instanceof Error ? err.message : 'Could not load theme'),
                );
              }}
              className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
            >
              {list.installedThemes.map((theme) => (
                <option key={theme.id} value={theme.id}>
                  {theme.name}
                  {theme.id === list.activeTheme ? ' (active)' : ''}
                </option>
              ))}
            </select>
          </label>
          <a
            href={`/?theme=${encodeURIComponent(themeId)}`}
            target="_blank"
            rel="noreferrer"
            className="rounded border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-700"
          >
            Preview theme
          </a>
        </div>
      </div>

      {error ? <p className="mt-4 rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}
      {notice ? <p className="mt-4 rounded bg-green-50 px-3 py-2 text-sm text-green-700">{notice}</p> : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-[280px_1fr]">
        <div className="space-y-6">
          <section className="rounded border border-zinc-200 dark:border-zinc-800">
            <h2 className="border-b border-zinc-200 px-3 py-2 font-semibold dark:border-zinc-800">Templates</h2>
            {renderEntries(list.templates)}
          </section>
          <section className="rounded border border-zinc-200 dark:border-zinc-800">
            <h2 className="border-b border-zinc-200 px-3 py-2 font-semibold dark:border-zinc-800">Template parts</h2>
            {renderEntries(list.parts)}
          </section>
        </div>

        <section className="rounded border border-zinc-200 p-4 dark:border-zinc-800">
          {!detail ? (
            <p className="text-sm text-zinc-500">Choose a template or template part to edit.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">
                  {detail.kind === 'part' ? 'Part' : 'Template'}: {detail.name}
                  <span className="ml-2 text-xs font-normal text-zinc-500">
                    {detail.origin === 'override'
                      ? 'customized override'
                      : detail.origin === 'theme'
                        ? 'theme original'
                        : 'starter (theme has no such template)'}
                  </span>
                </h2>
                <div className="flex gap-2">
                  {detail.origin === 'override' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={revert}
                      className="rounded border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-700"
                    >
                      Revert to theme original
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={save}
                    className="rounded bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                  >
                    Save override
                  </button>
                </div>
              </div>

              {detail.format === 'html' ? (
                <>
                  <textarea
                    aria-label="Template HTML"
                    value={html}
                    onChange={(event) => setHtml(event.target.value)}
                    rows={18}
                    spellCheck={false}
                    className="mt-3 w-full rounded border border-zinc-300 p-3 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                  <h3 className="mt-4 text-sm font-semibold">Preview</h3>
                  <iframe
                    title="Template preview"
                    sandbox=""
                    srcDoc={html}
                    className="mt-2 h-64 w-full rounded border border-zinc-200 bg-white dark:border-zinc-800"
                  />
                </>
              ) : (
                <>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {DYNAMIC_BLOCKS.map((type) => (
                      <button
                        key={type}
                        type="button"
                        onClick={() => insertDynamicBlock(type)}
                        className="rounded bg-zinc-100 px-2 py-1 text-xs dark:bg-zinc-800"
                      >
                        + {type}
                      </button>
                    ))}
                  </div>
                  <textarea
                    aria-label="Block document JSON"
                    value={blocksText}
                    onChange={(event) => setBlocksText(event.target.value)}
                    rows={20}
                    spellCheck={false}
                    className="mt-3 w-full rounded border border-zinc-300 p-3 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                  <p className="mt-2 text-xs text-zinc-500">
                    Block document (JSON). Dynamic blocks expand on the server;
                    postTitle/postContent bind to the current post or page.
                  </p>
                </>
              )}

              {detail.revisions.length > 0 ? (
                <div className="mt-5">
                  <h3 className="text-sm font-semibold">Revision history</h3>
                  <ul className="mt-2 space-y-1 text-sm">
                    {detail.revisions.map((revision) => (
                      <li key={revision.id} className="flex items-center justify-between">
                        <span>{new Date(revision.createdAt).toLocaleString()}</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => restore(revision.id)}
                          className="text-indigo-600 hover:underline"
                        >
                          Restore
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
