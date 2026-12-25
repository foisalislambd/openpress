'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { Media } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { Button } from '@/components/ui';
import { Notice, Screen, SortableHeader } from '@/components/admin/screen';
import { useScreenPrefs } from '@/components/admin/user-prefs';
import { sanitizePerPage, sanitizeSort, type SortState } from '@/lib/admin-prefs';
import { clampCrop, cropFromDrag, cropWithAspect } from '@/components/gutenberg/editor-helpers';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

type ViewId = 'all' | 'mine' | 'image' | 'audio' | 'video' | 'document' | 'other' | 'trash';

interface MediaList {
  items: Media[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
  views: Record<ViewId, number>;
  months: { value: string; label: string; count: number }[];
  mimeTypes: { mimeType: string; count: number }[];
}

const VIEWS: { id: ViewId; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'mine', label: 'Mine' },
  { id: 'image', label: 'Images' },
  { id: 'audio', label: 'Audio' },
  { id: 'video', label: 'Video' },
  { id: 'document', label: 'Documents' },
  { id: 'other', label: 'Other' },
  { id: 'trash', label: 'Trash' },
];

function absolute(url: string) {
  return url.startsWith('http') ? url : `${API_URL}${url}`;
}

function previewOf(item: Media) {
  if (item.mimeType.startsWith('image/')) return absolute(item.url);
  const thumb = item.sizes?.thumbnail?.url;
  return thumb ? absolute(thumb) : '';
}

export default function MediaPage() {
  const [screenPrefs, setScreenPrefs] = useScreenPrefs('media');
  const mode = screenPrefs.mode === 'list' ? 'list' : 'grid';
  const sort = sanitizeSort(screenPrefs.sort, { orderby: 'date', order: 'desc' });
  const [data, setData] = useState<MediaList | null>(null);
  const [selectedItem, setSelectedItem] = useState<Media | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [view, setView] = useState<ViewId>('all');
  const [mime, setMime] = useState('');
  const [month, setMonth] = useState('');
  const [monthDraft, setMonthDraft] = useState('');
  const [mimeDraft, setMimeDraft] = useState('');
  const [search, setSearch] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [page, setPage] = useState(1);
  const perPage = sanitizePerPage(screenPrefs.perPage, 20);
  const [bulk, setBulk] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [alt, setAlt] = useState('');
  const [caption, setCaption] = useState('');
  const [crop, setCrop] = useState({ x: '0', y: '0', width: '', height: '' });
  const [cropAspect, setCropAspect] = useState(0);
  const cropDrag = useRef<{ fx: number; fy: number } | null>(null);
  const [tick, setTick] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    const params = new URLSearchParams({
      page: String(page),
      perPage: String(perPage),
      orderby: sort.orderby,
      order: sort.order,
    });
    if (view === 'mine') params.set('author', 'me');
    if (view === 'trash') params.set('status', 'trash');
    const mimeQuery = mime || (['image', 'audio', 'video', 'document', 'other'].includes(view) ? view : '');
    if (mimeQuery) params.set('mime', mimeQuery);
    if (month) params.set('month', month);
    if (search) params.set('search', search);
    void tick;
    api<MediaList>(`/media?${params}`)
      .then((next) => {
        setData(next);
        setError('');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load media'));
  }, [page, perPage, view, mime, month, search, tick, sort.orderby, sort.order]);

  useEffect(load, [load]);

  useEffect(() => {
    function focusUpload() {
      if (window.location.hash !== '#upload') return;
      document.getElementById('upload')?.scrollIntoView({ block: 'center' });
    }
    function onAdminHash(event: Event) {
      if ((event as CustomEvent<string>).detail === 'upload') {
        document.getElementById('upload')?.scrollIntoView({ block: 'center' });
      }
    }
    focusUpload();
    window.addEventListener('hashchange', focusUpload);
    window.addEventListener('op-admin-hash', onAdminHash);
    return () => {
      window.removeEventListener('hashchange', focusUpload);
      window.removeEventListener('op-admin-hash', onAdminHash);
    };
  }, []);

  const items = data?.items ?? [];
  const totalPages = data?.totalPages ?? 1;
  const allChecked = items.length > 0 && items.every((item) => checked.includes(item.id));

  function setMode(next: 'list' | 'grid') {
    setScreenPrefs({ mode: next });
  }

  function applySort(next: SortState) {
    setScreenPrefs({ sort: next });
    setPage(1);
  }

  function choose(item: Media) {
    setSelectedItem(item);
    setAlt(item.alt ?? '');
    setCaption(item.caption ?? '');
    setCrop({ x: '0', y: '0', width: String(item.width ?? ''), height: String(item.height ?? '') });
  }

  function toggle(id: string) {
    setChecked((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  }

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    setError('');
    try {
      for (const file of Array.from(files)) {
        const fd = new FormData();
        fd.append('file', file);
        await api('/media/upload', { method: 'POST', body: fd });
      }
      setNotice(files.length === 1 ? 'File uploaded.' : `${files.length} files uploaded.`);
      setPage(1);
      setTick((value) => value + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function bulkAction(ids: string[], path: string, done: (count: number) => string, failure: string) {
    if (!ids.length) {
      setError('Select at least one file first.');
      return;
    }
    setError('');
    try {
      const result = await api<{ removed: string[] }>(path, {
        method: 'POST',
        body: JSON.stringify({ ids }),
      });
      setChecked((current) => current.filter((id) => !result.removed.includes(id)));
      setSelectedItem((current) => (current && result.removed.includes(current.id) ? null : current));
      setNotice(done(result.removed.length));
      setTick((value) => value + 1);
    } catch (err) {
      setNotice('');
      setError(err instanceof Error ? err.message : failure);
    }
  }

  /** Move to trash (soft delete); files stay until permanent delete. */
  async function remove(ids: string[]) {
    await bulkAction(
      ids,
      '/media/bulk-delete',
      (count) => (count === 1 ? 'File moved to trash.' : `${count} files moved to trash.`),
      'Could not move to trash',
    );
  }

  async function restore(ids: string[]) {
    await bulkAction(
      ids,
      '/media/bulk-restore',
      (count) => (count === 1 ? 'File restored.' : `${count} files restored.`),
      'Could not restore',
    );
  }

  async function removePermanent(ids: string[]) {
    if (!ids.length) {
      setError('Select at least one file first.');
      return;
    }
    if (!confirm(ids.length === 1 ? 'Delete this file permanently? This cannot be undone.' : `Delete ${ids.length} files permanently? This cannot be undone.`)) return;
    await bulkAction(
      ids,
      '/media/bulk-delete-permanent',
      (count) => (count === 1 ? 'File deleted permanently.' : `${count} files deleted permanently.`),
      'Could not delete permanently',
    );
  }

  async function restoreOriginal(item: Media) {
    setError('');
    try {
      const updated = await api<Media>(`/media/${encodeURIComponent(item.id)}/restore-original`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSelectedItem(updated);
      setCrop({ x: '0', y: '0', width: String(updated.width ?? ''), height: String(updated.height ?? '') });
      setNotice('Original image restored.');
      setTick((value) => value + 1);
    } catch (err) {
      setNotice('');
      setError(err instanceof Error ? err.message : 'Could not restore the original');
    }
  }

  function applyFilters(event?: FormEvent) {
    event?.preventDefault();
    setMonth(monthDraft);
    setMime(mimeDraft);
    setSearch(searchDraft.trim());
    setPage(1);
  }

  function openView(next: ViewId) {
    setView(next);
    setMime('');
    setMimeDraft('');
    setPage(1);
    setChecked([]);
  }

  const pager = (
    <div className="op-media-pager">
      <span>
        {data?.total ?? 0} item{(data?.total ?? 0) === 1 ? '' : 's'}
      </span>
      <button
        type="button"
        aria-label="Previous page"
        disabled={page <= 1}
        onClick={() => setPage((value) => value - 1)}
      >
        ‹
      </button>
      <span>
        {page} of {totalPages}
      </span>
      <button
        type="button"
        aria-label="Next page"
        disabled={page >= totalPages}
        onClick={() => setPage((value) => value + 1)}
      >
        ›
      </button>
      <label>
        <span className="sr-only">Items per page</span>
        <select
          aria-label="Items per page"
          value={perPage}
          onChange={(event) => {
            setScreenPrefs({ perPage: Number(event.target.value) });
            setPage(1);
          }}
        >
          {[20, 40, 60, 100].map((count) => (
            <option key={count} value={count}>
              {count}
            </option>
          ))}
        </select>
      </label>
    </div>
  );

  const filters = (
    <form className="op-filters" onSubmit={applyFilters}>
      <select aria-label="Bulk actions" value={bulk} onChange={(event) => setBulk(event.target.value)}>
        <option value="">Bulk actions</option>
        {view === 'trash' ? (
          <>
            <option value="restore">Restore</option>
            <option value="delete-permanent">Delete permanently</option>
          </>
        ) : (
          <option value="delete">Move to trash</option>
        )}
      </select>
      <Button
        variant="secondary"
        type="button"
        onClick={() => {
          if (bulk === 'delete') void remove(checked);
          if (bulk === 'restore') void restore(checked);
          if (bulk === 'delete-permanent') void removePermanent(checked);
          setBulk('');
        }}
      >
        Apply
      </Button>
      <select aria-label="All dates" value={monthDraft} onChange={(event) => setMonthDraft(event.target.value)}>
        <option value="">All dates</option>
        {(data?.months ?? []).map((item) => (
          <option key={item.value} value={item.value}>
            {item.label} ({item.count})
          </option>
        ))}
      </select>
      <select aria-label="All media types" value={mimeDraft} onChange={(event) => setMimeDraft(event.target.value)}>
        <option value="">All media types</option>
        {(data?.mimeTypes ?? []).map((item) => (
          <option key={item.mimeType} value={item.mimeType}>
            {item.mimeType} ({item.count})
          </option>
        ))}
      </select>
      <Button variant="secondary" type="submit">
        Filter
      </Button>
      <input
        aria-label="Search media"
        value={searchDraft}
        onChange={(event) => setSearchDraft(event.target.value)}
        placeholder="Search media"
      />
    </form>
  );

  return (
    <Screen
      title="Media Library"
      action={{ href: '/admin/media/new', label: 'Add New Media File' }}
      helpTabs={{
        overview:
          'Switch between list and grid. Filter by month or file type, then page through the library. In list view, click a column heading to sort. Delete moves a file to the Trash; permanent deletion (from Trash) removes the file and cannot be undone. Edited images keep a pre-edit original you can restore from the attachment details. Your view, sort, and page size are saved to your account.',
        shortcuts: [
          { keys: 'Tab', action: 'Move through filters, files, and pagination' },
          { keys: 'Space', action: 'Select or deselect the focused file checkbox' },
          { keys: 'Enter', action: 'Open the focused file or activate a column sort' },
        ],
        links: [
          { href: '/admin/media/new', label: 'Add New Media File' },
          { href: '/admin/settings/media', label: 'Media Settings' },
          { href: '/admin/posts', label: 'Posts' },
        ],
      }}
      options={
        <div className="op-screen-options">
          <div>
            <label htmlFor="op-media-per-page">Number of items per page</label>{' '}
            <select
              id="op-media-per-page"
              value={perPage}
              onChange={(event) => {
                setScreenPrefs({ perPage: Number(event.target.value) });
                setPage(1);
              }}
            >
              {[20, 40, 60, 100].map((count) => (
                <option key={count} value={count}>
                  {count}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="op-media-mode-select">View</label>{' '}
            <select
              id="op-media-mode-select"
              value={mode}
              onChange={(event) => setMode(event.target.value as 'list' | 'grid')}
            >
              <option value="grid">Grid</option>
              <option value="list">List</option>
            </select>
          </div>
        </div>
      }
    >
      <input
        ref={fileRef}
        id="upload"
        type="file"
        multiple
        aria-label="Upload media files"
        accept="image/*,video/*,audio/*,application/pdf"
        className="hidden"
        onChange={(event) => upload(event.target.files)}
      />
      {notice ? (
        <Notice kind="success" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      ) : null}
      {error ? (
        <Notice kind="error" onDismiss={() => setError('')}>
          {error}
        </Notice>
      ) : null}
      <ul className="op-subsubsub">
        {VIEWS.filter((item) => item.id === 'all' || item.id === 'mine' || view === item.id || (data?.views[item.id] ?? 0) > 0).map((item) => (
          <li key={item.id}>
            <button type="button" className={view === item.id && !mime ? 'is-current' : undefined} onClick={() => openView(item.id)}>
              {item.label} <span className="count">({data?.views[item.id] ?? '…'})</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="op-tablenav">
        <div className="flex flex-wrap items-center gap-2">
          {filters}
          <Button disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? 'Uploading…' : 'Upload'}
          </Button>
        </div>
        <div className="op-media-mode">
          <button
            type="button"
            aria-pressed={mode === 'list'}
            className={mode === 'list' ? 'is-current' : undefined}
            onClick={() => setMode('list')}
          >
            List
          </button>
          <button
            type="button"
            aria-pressed={mode === 'grid'}
            className={mode === 'grid' ? 'is-current' : undefined}
            onClick={() => setMode('grid')}
          >
            Grid
          </button>
          {pager}
        </div>
      </div>
      {mode === 'list' ? (
        <table className="op-list">
          <thead>
            <tr>
              <td className="op-check">
                <input
                  type="checkbox"
                  aria-label="Select all media"
                  checked={allChecked}
                  onChange={() => setChecked(allChecked ? [] : items.map((item) => item.id))}
                />
              </td>
              <SortableHeader label="File" field="title" sort={sort} onSort={applySort} />
              <SortableHeader label="Author" field="author" sort={sort} onSort={applySort} />
              <SortableHeader label="Type" field="type" sort={sort} onSort={applySort} />
              <SortableHeader label="Date" field="date" sort={sort} onSort={applySort} firstOrder="desc" />
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <th className="op-check" scope="row">
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.filename}`}
                    checked={checked.includes(item.id)}
                    onChange={() => toggle(item.id)}
                  />
                </th>
                <td>
                  <div className="op-media-file">
                    {previewOf(item) ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={previewOf(item)} alt="" />
                    ) : (
                      <span className="dashicons dashicons-media-default" aria-hidden />
                    )}
                    <div>
                      <button type="button" className="op-row-title" onClick={() => choose(item)}>
                        {item.alt || item.filename}
                      </button>
                      <div className="op-row-actions">
                        <Link href={`/admin/media/${encodeURIComponent(item.id)}`}>Edit</Link>
                        <a href={absolute(item.url)} target="_blank" rel="noreferrer">
                          View
                        </a>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(absolute(item.url));
                              setError('');
                              setNotice('URL copied.');
                            } catch (err) {
                              console.error('Failed to copy media URL', err);
                              setNotice('');
                              setError('Could not copy the URL.');
                            }
                          }}
                        >
                          Copy URL
                        </button>
                        {view === 'trash' ? (
                          <>
                            <button type="button" onClick={() => restore([item.id])}>
                              Restore
                            </button>
                            <button type="button" className="is-delete" onClick={() => removePermanent([item.id])}>
                              Delete permanently
                            </button>
                          </>
                        ) : (
                          <button type="button" className="is-delete" onClick={() => remove([item.id])}>
                            Move to trash
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </td>
                <td>{item.uploader?.name ?? '—'}</td>
                <td>{item.mimeType}</td>
                <td>{new Date(item.createdAt).toLocaleString()}</td>
              </tr>
            ))}
            {items.length === 0 ? (
              <tr>
                <td colSpan={5}>{error ? 'Media could not be loaded.' : 'No media files found.'}</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
          <div className="op-media-grid">
            {items.length === 0 ? (
              <p className="op-description">{error ? 'Media could not be loaded.' : 'No media files found.'}</p>
            ) : null}
            {items.map((item) => (
              <div
                key={item.id}
                className="op-media-tile"
                style={selectedItem?.id === item.id ? { outline: '2px solid #3858e9' } : undefined}
                onClick={() => choose(item)}
              >
                <input
                  className="op-media-check"
                  type="checkbox"
                  aria-label={`Select ${item.filename}`}
                  checked={checked.includes(item.id)}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() => toggle(item.id)}
                />
                {previewOf(item) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={previewOf(item)} alt={item.alt ?? item.filename} />
                ) : (
                  <div className="flex aspect-square items-center justify-center bg-[#f6f7f7] p-2 text-center text-[11px]">
                    <span className="dashicons dashicons-media-default" aria-hidden />
                    {item.filename}
                  </div>
                )}
                <div className="op-media-actions">
                  <Link href={`/admin/media/${encodeURIComponent(item.id)}`} onClick={(event) => event.stopPropagation()}>
                    Edit
                  </Link>
                  {view === 'trash' ? (
                    <>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void restore([item.id]);
                        }}
                      >
                        Restore
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void removePermanent([item.id]);
                        }}
                      >
                        Delete permanently
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        void remove([item.id]);
                      }}
                    >
                      Trash
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <aside className="op-postbox">
            <h2 className="px-3 py-2">Attachment details</h2>
            <div className="space-y-2 p-3 text-[13px]">
              {selectedItem ? (
                <>
                  <p className="break-all font-semibold">{selectedItem.filename}</p>
                  <p className="op-description">{selectedItem.mimeType}</p>
                  {selectedItem.width && selectedItem.height ? (
                    <p>
                      {selectedItem.width} × {selectedItem.height}
                    </p>
                  ) : null}
                  <label className="block">
                    Alternative text
                    <input className="mt-1 w-full border border-[#8c8f94] px-2 py-1" value={alt} onChange={(event) => setAlt(event.target.value)} />
                  </label>
                  <label className="block">
                    Caption
                    <input
                      className="mt-1 w-full border border-[#8c8f94] px-2 py-1"
                      value={caption}
                      onChange={(event) => setCaption(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={async () => {
                      setError('');
                      try {
                        const updated = await api<Media>(`/media/${encodeURIComponent(selectedItem.id)}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ alt, caption }),
                        });
                        setSelectedItem(updated);
                        setNotice('Attachment details saved.');
                        setTick((value) => value + 1);
                      } catch (err) {
                        console.error('Failed to save attachment details', err);
                        setNotice('');
                        setError(err instanceof Error ? err.message : 'Could not save attachment details');
                      }
                    }}
                  >
                    Save details
                  </button>
                  {selectedItem.mimeType.startsWith('image/') && selectedItem.mimeType !== 'image/svg+xml' ? (
                    <div className="space-y-1 border-t border-[#dcdcde] pt-2">
                      <p>Crop</p>
                      {selectedItem.width && selectedItem.height ? (
                        <>
                          <div className="flex flex-wrap gap-1" role="group" aria-label="Crop aspect ratio">
                            {[
                              { label: 'Free', value: 0 },
                              { label: '1:1', value: 1 },
                              { label: '16:9', value: 16 / 9 },
                              { label: '4:3', value: 4 / 3 },
                            ].map((preset) => (
                              <button
                                key={preset.label}
                                type="button"
                                aria-pressed={cropAspect === preset.value}
                                className={`border px-2 py-0.5 ${cropAspect === preset.value ? 'border-[#2271b1] bg-[#2271b1] text-white' : 'border-[#8c8f94]'}`}
                                onClick={() => {
                                  setCropAspect(preset.value);
                                  const next = cropWithAspect(
                                    { x: Number(crop.x) || 0, y: Number(crop.y) || 0, width: Number(crop.width) || selectedItem.width!, height: Number(crop.height) || selectedItem.height! },
                                    selectedItem.width!,
                                    selectedItem.height!,
                                    preset.value,
                                  );
                                  setCrop({ x: String(next.x), y: String(next.y), width: String(next.width), height: String(next.height) });
                                }}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                          <div
                            className="relative select-none overflow-hidden border border-[#dcdcde] bg-[#f6f7f7]"
                            style={{ touchAction: 'none', cursor: 'crosshair' }}
                            aria-label="Drag to select the crop area"
                            onPointerDown={(event) => {
                              const rect = event.currentTarget.getBoundingClientRect();
                              cropDrag.current = {
                                fx: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
                                fy: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
                              };
                              event.currentTarget.setPointerCapture(event.pointerId);
                            }}
                            onPointerMove={(event) => {
                              if (!cropDrag.current || !selectedItem.width || !selectedItem.height) return;
                              const rect = event.currentTarget.getBoundingClientRect();
                              const end = {
                                fx: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
                                fy: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
                              };
                              const next = cropFromDrag(cropDrag.current, end, selectedItem.width, selectedItem.height, cropAspect);
                              setCrop({ x: String(next.x), y: String(next.y), width: String(next.width), height: String(next.height) });
                            }}
                            onPointerUp={() => {
                              cropDrag.current = null;
                            }}
                            onPointerCancel={() => {
                              cropDrag.current = null;
                            }}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={absolute(selectedItem.url)} alt="" draggable={false} className="block w-full" />
                            <div
                              aria-hidden="true"
                              style={{
                                position: 'absolute',
                                left: `${((Number(crop.x) || 0) / selectedItem.width) * 100}%`,
                                top: `${((Number(crop.y) || 0) / selectedItem.height) * 100}%`,
                                width: `${((Number(crop.width) || 0) / selectedItem.width) * 100}%`,
                                height: `${((Number(crop.height) || 0) / selectedItem.height) * 100}%`,
                                border: '2px solid #2271b1',
                                background: 'rgba(34,113,177,.15)',
                                boxSizing: 'border-box',
                                pointerEvents: 'none',
                              }}
                            />
                          </div>
                          <p className="op-description">Drag on the image to select the crop area, or type exact pixels below.</p>
                        </>
                      ) : null}
                      <div className="grid grid-cols-2 gap-1">
                        {(['x', 'y', 'width', 'height'] as const).map((key) => (
                          <input
                            key={key}
                            aria-label={`Crop ${key}`}
                            className="border border-[#8c8f94] px-1 py-0.5"
                            value={crop[key]}
                            onChange={(event) => setCrop({ ...crop, [key]: event.target.value })}
                          />
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          const rawValues = {
                            x: Number(crop.x),
                            y: Number(crop.y),
                            width: Number(crop.width),
                            height: Number(crop.height),
                          };
                          const values =
                            selectedItem.width && selectedItem.height && Object.values(rawValues).every((value) => Number.isFinite(value))
                              ? clampCrop(rawValues, selectedItem.width, selectedItem.height)
                              : rawValues;
                          if (
                            !Object.values(values).every((value) => Number.isFinite(value)) ||
                            values.x < 0 ||
                            values.y < 0 ||
                            values.width <= 0 ||
                            values.height <= 0
                          ) {
                            setNotice('');
                            setError('Crop needs x/y of 0 or more and a positive width and height.');
                            return;
                          }
                          setError('');
                          try {
                            const updated = await api<Media>(`/media/${encodeURIComponent(selectedItem.id)}/crop`, {
                              method: 'POST',
                              body: JSON.stringify(values),
                            });
                            setSelectedItem(updated);
                            setCrop({ x: '0', y: '0', width: String(updated.width ?? ''), height: String(updated.height ?? '') });
                            setNotice('Crop applied.');
                            setTick((value) => value + 1);
                          } catch (err) {
                            console.error('Failed to crop media', err);
                            setNotice('');
                            setError(err instanceof Error ? err.message : 'Could not crop this file');
                          }
                        }}
                      >
                        Apply crop
                      </button>
                      <p className="op-description">The pre-edit original is kept; use Restore original to swap it back.</p>
                    </div>
                  ) : null}
                  {selectedItem.hasOriginal && view !== 'trash' ? (
                    <p>
                      <button type="button" onClick={() => restoreOriginal(selectedItem)}>
                        Restore original
                      </button>
                    </p>
                  ) : null}
                  {selectedItem.exif ? (
                    <div className="space-y-1 border-t border-[#dcdcde] pt-2">
                      <p>EXIF (admin only)</p>
                      <dl className="space-y-0.5">
                        {(
                          [
                            ['Camera', [selectedItem.exif.make, selectedItem.exif.model].filter(Boolean).join(' ')],
                            ['Taken', selectedItem.exif.dateTimeOriginal ?? selectedItem.exif.dateTime],
                            ['Exposure', selectedItem.exif.exposureTime],
                            ['Aperture', selectedItem.exif.fNumber ? `f/${selectedItem.exif.fNumber}` : undefined],
                            ['ISO', selectedItem.exif.iso],
                            ['Focal length', selectedItem.exif.focalLengthMm ? `${selectedItem.exif.focalLengthMm}mm` : undefined],
                            ['Software', selectedItem.exif.software],
                            ['GPS in file', selectedItem.exif.gpsPresent ? 'Yes (coordinates never stored or shown)' : undefined],
                          ] as [string, string | number | undefined][]
                        )
                          .filter(([, value]) => value !== undefined && value !== '')
                          .map(([label, value]) => (
                            <div key={label} className="flex justify-between gap-2">
                              <dt className="text-[#646970]">{label}</dt>
                              <dd className="text-right">{value}</dd>
                            </div>
                          ))}
                      </dl>
                    </div>
                  ) : null}
                  <p>
                    <a href={`/attachment/${encodeURIComponent(selectedItem.slug || selectedItem.id)}`} target="_blank" rel="noreferrer">
                      View attachment page
                    </a>
                  </p>
                  {view === 'trash' ? (
                    <p className="flex gap-3">
                      <button type="button" onClick={() => restore([selectedItem.id])}>
                        Restore
                      </button>
                      <button type="button" className="text-[#b32d2e]" onClick={() => removePermanent([selectedItem.id])}>
                        Delete permanently
                      </button>
                    </p>
                  ) : (
                    <p>
                      <button type="button" className="text-[#b32d2e]" onClick={() => remove([selectedItem.id])}>
                        Move to trash
                      </button>
                    </p>
                  )}
                </>
              ) : (
                <p className="op-description">Select a file to see its details.</p>
              )}
            </div>
          </aside>
        </div>
      )}
      <div className="op-tablenav">{pager}</div>
    </Screen>
  );
}
