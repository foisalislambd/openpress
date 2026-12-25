'use client';

import Link from 'next/link';
import { FormEvent, Fragment, useEffect, useState } from 'react';
import type { Content, ContentStatus, Paginated, User } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { Notice, Screen, SortableHeader } from '@/components/admin/screen';
import { useScreenPrefs } from '@/components/admin/user-prefs';
import { sanitizePerPage, sanitizeSort, type SortState } from '@/lib/admin-prefs';
import { Button, Input, Label, Select } from '@/components/ui';

const VIEWS = [
  { id: 'all', label: 'All' },
  { id: 'mine', label: 'Mine' },
  { id: 'published', label: 'Published' },
  { id: 'sticky', label: 'Sticky' },
  { id: 'drafts', label: 'Drafts' },
  { id: 'pending', label: 'Pending' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'private', label: 'Private' },
  { id: 'trash', label: 'Trash' },
] as const;

type ViewId = (typeof VIEWS)[number]['id'];

interface TableMeta {
  views: Record<ViewId, number>;
  months: { value: string; label: string; count: number }[];
  categories: { slug: string; name: string; count: number }[];
}

type Columns = {
  author: boolean;
  categories: boolean;
  tags: boolean;
  comments: boolean;
  status: boolean;
  date: boolean;
};

const DEFAULT_COLUMNS: Columns = {
  author: true,
  categories: true,
  tags: true,
  comments: true,
  status: true,
  date: true,
};

const DEFAULT_SORT: SortState = { orderby: 'date', order: 'desc' };

const POST_FORMATS = [
  'standard',
  'aside',
  'gallery',
  'link',
  'image',
  'quote',
  'status',
  'video',
  'audio',
  'chat',
] as const;

type AuthorOption = { id: string; name: string; role: string };

type ListNotice = {
  message: string;
  undo?: () => Promise<void>;
};

/**
 * Page hierarchy display: children directly under their parent, siblings
 * in menu order, depth for indentation. Rows whose parent is not on this
 * page of results stay at the top level.
 */
export function pageTreeRows(items: Content[]): { item: Content; depth: number }[] {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string, Content[]>();
  for (const item of items) {
    const parent = item.parentId && ids.has(item.parentId) ? item.parentId : '';
    children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  const out: { item: Content; depth: number }[] = [];
  const walk = (parent: string, depth: number) => {
    if (depth > 10) return;
    const siblings = [...(children.get(parent) ?? [])].sort(
      (a, b) => (a.menuOrder ?? 0) - (b.menuOrder ?? 0) || a.title.localeCompare(b.title),
    );
    for (const item of siblings) {
      out.push({ item, depth });
      walk(item.id, depth + 1);
    }
  };
  walk('', 0);
  return out.length === items.length ? out : items.map((item) => ({ item, depth: 0 }));
}

export function ContentList({ type }: { type: 'POST' | 'PAGE' }) {
  const noun = type === 'POST' ? 'post' : 'page';
  const [items, setItems] = useState<Content[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [screenPrefs, setScreenPrefs] = useScreenPrefs(type === 'POST' ? 'posts' : 'pages');
  const perPage = sanitizePerPage(screenPrefs.perPage, 20);
  const sort = sanitizeSort(screenPrefs.sort, DEFAULT_SORT);
  const columns: Columns = { ...DEFAULT_COLUMNS, ...screenPrefs.columns };
  const [perPageDraft, setPerPageDraft] = useState<string | null>(null);
  const [view, setView] = useState<ViewId>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [month, setMonth] = useState('');
  const [monthDraft, setMonthDraft] = useState('');
  const [category, setCategory] = useState('');
  const [categoryDraft, setCategoryDraft] = useState('');
  const [meta, setMeta] = useState<TableMeta | null>(null);
  const [me, setMe] = useState<User | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [bulk, setBulk] = useState('');
  const [bulkStatus, setBulkStatus] = useState<ContentStatus>('DRAFT');
  const [authors, setAuthors] = useState<AuthorOption[]>([]);
  const [bulkAuthor, setBulkAuthor] = useState('');
  const [bulkFormat, setBulkFormat] = useState('');
  const [format, setFormat] = useState('');
  const [formatDraft, setFormatDraft] = useState('');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [quick, setQuick] = useState<Content | null>(null);
  const [quickTitle, setQuickTitle] = useState('');
  const [quickSlug, setQuickSlug] = useState('');
  const [quickStatus, setQuickStatus] = useState<ContentStatus>('DRAFT');
  const [quickSticky, setQuickSticky] = useState(false);
  const [quickAuthor, setQuickAuthor] = useState('');
  const [quickFormat, setQuickFormat] = useState('standard');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<ListNotice | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    api<User>('/auth/me')
      .then(setMe)
      .catch((err) => {
        console.error('Could not load your account', err);
        setError(err instanceof Error ? err.message : 'Could not load your account');
      });
  }, []);

  useEffect(() => {
    api<AuthorOption[]>(`/content/authors?type=${encodeURIComponent(type)}`)
      .then(setAuthors)
      .catch(() => setAuthors([]));
  }, [type]);

  function refreshMeta() {
    api<TableMeta>(`/content/table?type=${encodeURIComponent(type)}`)
      .then(setMeta)
      .catch((err) => {
        console.error('Could not load list counts', err);
        setError(err instanceof Error ? err.message : 'Could not load list counts');
      });
  }

  useEffect(() => {
    refreshMeta();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);

  useEffect(() => {
    if (view === 'mine' && !me) return;
    const params = new URLSearchParams({
      type,
      page: String(page),
      perPage: String(perPage),
      orderby: sort.orderby,
      order: sort.order,
    });
    if (query) params.set('search', query);
    if (month) params.set('month', month);
    if (type === 'POST' && category) params.set('category', category);
    if (type === 'POST' && format) params.set('format', format);
    const extra = viewParams(view, me?.id);
    for (const [key, value] of Object.entries(extra)) params.set(key, value);
    api<Paginated<Content>>(`/content?${params}`)
      .then((result) => {
        setItems(result.items);
        setTotal(result.total);
        setSelected([]);
        setBulkOpen(false);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load content'));
  }, [type, view, query, page, perPage, month, category, format, me, tick, sort.orderby, sort.order]);

  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const allChecked = items.length > 0 && selected.length === items.length;
  const showCategories = type === 'POST' && columns.categories;
  const showTags = type === 'POST' && columns.tags;

  function toggle(id: string) {
    setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  }

  async function runBulk(action: string) {
    if (!selected.length || !action) return;
    setError('');
    setNotice(null);
    try {
      if (action === 'edit') {
        setBulkOpen(true);
        return;
      }
      if (action === 'delete') {
        if (!window.confirm(`Delete ${selected.length} ${noun}${selected.length === 1 ? '' : 's'} permanently?`)) return;
        await Promise.all(selected.map((id) => api(`/content/${encodeURIComponent(id)}`, { method: 'DELETE' })));
        setNotice({ message: `${selected.length} ${noun}${selected.length === 1 ? '' : 's'} permanently deleted.` });
      } else if (action === 'restore') {
        const ids = [...selected];
        await Promise.all(
          ids.map((id) =>
            api(`/content/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'DRAFT' }) }),
          ),
        );
        setNotice({
          message: `${ids.length} ${noun}${ids.length === 1 ? '' : 's'} restored from the Trash.`,
          undo: () => restoreStatuses(ids.map((id) => ({ id, status: 'TRASHED' as ContentStatus }))),
        });
      } else {
        const previous = items
          .filter((item) => selected.includes(item.id))
          .map((item) => ({ id: item.id, status: item.status }));
        await Promise.all(
          previous.map(({ id }) =>
            api(`/content/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'TRASHED' }) }),
          ),
        );
        setNotice({
          message: `${previous.length} ${noun}${previous.length === 1 ? '' : 's'} moved to the Trash.`,
          undo: () => restoreStatuses(previous),
        });
      }
      setPage(1);
      setTick((value) => value + 1);
      refreshMeta();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk action failed');
    }
  }

  async function applyBulkEdit(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      await Promise.all(
        selected.map((id) =>
          api(`/content/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              status: bulkStatus,
              ...(bulkAuthor ? { authorId: bulkAuthor } : {}),
              ...(type === 'POST' && bulkFormat ? { format: bulkFormat } : {}),
            }),
          }),
        ),
      );
      setNotice({ message: `${selected.length} ${noun}${selected.length === 1 ? '' : 's'} updated.` });
      setBulkOpen(false);
      refreshMeta();
      setPage(1);
      setTick((value) => value + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk edit failed');
    }
  }

  async function emptyTrash() {
    if (!window.confirm(`Delete all ${noun}s in the Trash permanently?`)) return;
    setError('');
    try {
      const result = await api<{ deleted: number }>(`/content/empty-trash`, {
        method: 'POST',
        body: JSON.stringify({ type }),
      });
      setNotice({ message: `${result.deleted} ${noun}${result.deleted === 1 ? '' : 's'} permanently deleted.` });
      refreshMeta();
      setPage(1);
      setTick((value) => value + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not empty the Trash');
    }
  }

  function openQuick(item: Content) {
    setQuick(item);
    setQuickTitle(item.title);
    setQuickSlug(item.slug);
    setQuickStatus(item.status);
    setQuickSticky(Boolean(item.sticky));
    setQuickAuthor(item.authorId ?? '');
    setQuickFormat((item as { format?: string }).format ?? 'standard');
  }

  async function saveQuick(event: FormEvent) {
    event.preventDefault();
    if (!quick) return;
    setError('');
    try {
      await api(`/content/${encodeURIComponent(quick.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: quickTitle,
          slug: quickSlug,
          status: quickStatus,
          ...(type === 'POST' ? { sticky: quickSticky, format: quickFormat } : {}),
          ...(authors.length && quickAuthor && quickAuthor !== quick.authorId
            ? { authorId: quickAuthor }
            : {}),
        }),
      });
      setNotice({ message: 'Updated.' });
      setQuick(null);
      refreshMeta();
      setTick((value) => value + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Quick edit failed');
    }
  }

  /** Undo helper: put rows back to the status they had before trash/restore. */
  async function restoreStatuses(previous: { id: string; status: ContentStatus }[]) {
    await Promise.all(
      previous.map(({ id, status }) =>
        api(`/content/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status }),
        }),
      ),
    );
    setNotice({
      message: `${previous.length} ${noun}${previous.length === 1 ? '' : 's'} restored.`,
    });
    refreshMeta();
    setTick((value) => value + 1);
  }

  function finishRow(message: string, undo?: () => Promise<void>) {
    setError('');
    setNotice({ message, undo });
    refreshMeta();
    setPage(1);
    setTick((value) => value + 1);
  }

  function failRow(err: unknown) {
    setNotice(null);
    setError(err instanceof Error ? err.message : 'Could not update the row');
  }

  function saveScreen(event: FormEvent) {
    event.preventDefault();
    const next = sanitizePerPage(Number(perPageDraft ?? perPage) || 20, 20);
    setScreenPrefs({ columns, perPage: next, sort });
    setPerPageDraft(null);
    setPage(1);
  }

  function toggleColumn(key: keyof Columns, checked: boolean) {
    setScreenPrefs({ columns: { ...columns, [key]: checked } });
  }

  function applySort(next: SortState) {
    setScreenPrefs({ sort: next });
    setPage(1);
  }

  function applyFilters() {
    setMonth(monthDraft);
    setCategory(categoryDraft);
    setFormat(formatDraft);
    setPage(1);
  }

  const visibleViews = VIEWS.filter((item) => {
    if (item.id === 'sticky' && type !== 'POST') return false;
    if (item.id === 'all') return true;
    if (item.id === 'mine' && meta && meta.views.mine === meta.views.all) return false;
    return (meta?.views[item.id] ?? 0) > 0;
  });

  const toolbar = (position: 'top' | 'bottom') => (
    <div className="op-tablenav">
      <div className="op-filters">
        <select aria-label="Bulk actions" value={bulk} onChange={(event) => setBulk(event.target.value)}>
          <option value="">Bulk actions</option>
          {view === 'trash' ? (
            <>
              <option value="restore">Restore</option>
              <option value="delete">Delete permanently</option>
            </>
          ) : (
            <>
              <option value="edit">Bulk edit</option>
              <option value="trash">Move to Trash</option>
            </>
          )}
        </select>
        <Button variant="secondary" onClick={() => runBulk(bulk)}>
          Apply
        </Button>
        {position === 'top' && view !== 'trash' ? (
          <>
            <select aria-label="All dates" value={monthDraft} onChange={(event) => setMonthDraft(event.target.value)}>
              <option value="">All dates</option>
              {(meta?.months ?? []).map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label} ({item.count})
                </option>
              ))}
            </select>
            {type === 'POST' ? (
              <select
                aria-label="All categories"
                value={categoryDraft}
                onChange={(event) => setCategoryDraft(event.target.value)}
              >
                <option value="">All categories</option>
                {(meta?.categories ?? []).map((item) => (
                  <option key={item.slug} value={item.slug}>
                    {item.name} ({item.count})
                  </option>
                ))}
              </select>
            ) : null}
            {type === 'POST' ? (
              <select
                aria-label="All formats"
                value={formatDraft}
                onChange={(event) => setFormatDraft(event.target.value)}
              >
                <option value="">All formats</option>
                {POST_FORMATS.map((item) => (
                  <option key={item} value={item}>
                    {item.charAt(0).toUpperCase() + item.slice(1)}
                  </option>
                ))}
              </select>
            ) : null}
            <Button variant="secondary" onClick={applyFilters}>
              Filter
            </Button>
          </>
        ) : null}
        {position === 'top' && view === 'trash' && total > 0 ? (
          <Button variant="secondary" onClick={emptyTrash}>
            Empty Trash
          </Button>
        ) : null}
      </div>
      <div className="op-filters">
        {position === 'top' ? (
          <form
            className="op-search"
            onSubmit={(event) => {
              event.preventDefault();
              setPage(1);
              setQuery(search);
            }}
          >
            <input
              aria-label={`Search ${noun}s`}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <Button variant="secondary" type="submit">
              Search {noun}s
            </Button>
          </form>
        ) : null}
        <span className="op-displaying">
          {total} item{total === 1 ? '' : 's'}
        </span>
        {totalPages > 1 ? (
          <span className="op-paging">
            <button type="button" aria-label="Previous page" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>
              ‹
            </button>
            <span>
              {page} of {totalPages}
            </span>
            <button type="button" aria-label="Next page" disabled={page >= totalPages} onClick={() => setPage((value) => value + 1)}>
              ›
            </button>
          </span>
        ) : null}
      </div>
    </div>
  );

  return (
    <Screen
      title={type === 'POST' ? 'Posts' : 'Pages'}
      action={{ href: `/admin/${noun}s/new`, label: `Add ${noun === 'post' ? 'Post' : 'Page'}` }}
      helpTabs={{
        overview: `Filter ${noun}s by date${type === 'POST' ? ', category,' : ''} and author, or search by title. Quick Edit changes the title, slug, and status without leaving the list. Trash is separate from All, and trashing shows an Undo notice. Click a column heading to sort; Screen Options chooses columns and how many rows to show. Your columns, sort, and page size are saved to your account.`,
        shortcuts: [
          { keys: 'Tab', action: 'Move through filters, row actions, and pagination' },
          { keys: 'Space', action: 'Select or deselect the focused row checkbox' },
          { keys: 'Enter', action: 'Open the focused title or activate a column sort' },
        ],
        links: [
          { href: `/admin/${noun}s/new`, label: `Add ${noun === 'post' ? 'Post' : 'Page'}` },
          ...(type === 'POST'
            ? [
                { href: '/admin/posts/categories', label: 'Categories' },
                { href: '/admin/posts/tags', label: 'Tags' },
              ]
            : []),
          { href: '/admin/media', label: 'Media Library' },
        ],
      }}
      options={
        <form className="op-screen-options" onSubmit={saveScreen}>
          <fieldset>
            <legend>Columns</legend>
            <label>
              <input
                type="checkbox"
                checked={columns.author}
                onChange={(event) => toggleColumn('author', event.target.checked)}
              />
              Author
            </label>
            {type === 'POST' ? (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={columns.categories}
                    onChange={(event) => toggleColumn('categories', event.target.checked)}
                  />
                  Categories
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={columns.tags}
                    onChange={(event) => toggleColumn('tags', event.target.checked)}
                  />
                  Tags
                </label>
              </>
            ) : null}
            <label>
              <input
                type="checkbox"
                checked={columns.comments}
                onChange={(event) => toggleColumn('comments', event.target.checked)}
              />
              Comments
            </label>
            <label>
              <input
                type="checkbox"
                checked={columns.status}
                onChange={(event) => toggleColumn('status', event.target.checked)}
              />
              Status
            </label>
            <label>
              <input
                type="checkbox"
                checked={columns.date}
                onChange={(event) => toggleColumn('date', event.target.checked)}
              />
              Date
            </label>
          </fieldset>
          <div>
            <Label htmlFor="op-per-page">Number of items per page</Label>
            <Input
              id="op-per-page"
              value={perPageDraft ?? String(perPage)}
              onChange={(event) => setPerPageDraft(event.target.value)}
            />
          </div>
          <Button type="submit">Apply</Button>
        </form>
      }
    >
      {notice ? (
        <Notice
          kind="success"
          onDismiss={() => setNotice(null)}
          action={
            notice.undo
              ? {
                  label: 'Undo',
                  onClick: async () => {
                    try {
                      await notice.undo?.();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Undo failed');
                      throw err;
                    }
                  },
                }
              : undefined
          }
        >
          {notice.message}
        </Notice>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <ul className="op-subsubsub">
        {visibleViews.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className={view === item.id ? 'is-current' : undefined}
              onClick={() => {
                setView(item.id);
                setPage(1);
                setQuick(null);
                setBulk('');
              }}
            >
              {item.label} <span className="count">({meta?.views[item.id] ?? '…'})</span>
            </button>
          </li>
        ))}
      </ul>
      {toolbar('top')}
      {bulkOpen ? (
        <form className="op-inline-edit" onSubmit={applyBulkEdit}>
          <div>
            <Label htmlFor="op-bulk-status">Status</Label>
            <select
              id="op-bulk-status"
              value={bulkStatus}
              onChange={(event) => setBulkStatus(event.target.value as ContentStatus)}
            >
              <option value="PUBLISHED">Published</option>
              <option value="DRAFT">Draft</option>
              <option value="PENDING">Pending</option>
              <option value="SCHEDULED">Scheduled</option>
            </select>
          </div>
          {authors.length ? (
            <div>
              <Label htmlFor="op-bulk-author">Author</Label>
              <select
                id="op-bulk-author"
                value={bulkAuthor}
                onChange={(event) => setBulkAuthor(event.target.value)}
              >
                <option value="">— No change —</option>
                {authors.map((author) => (
                  <option key={author.id} value={author.id}>
                    {author.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {type === 'POST' ? (
            <div>
              <Label htmlFor="op-bulk-format">Format</Label>
              <select
                id="op-bulk-format"
                value={bulkFormat}
                onChange={(event) => setBulkFormat(event.target.value)}
              >
                <option value="">— No change —</option>
                {POST_FORMATS.map((item) => (
                  <option key={item} value={item}>
                    {item.charAt(0).toUpperCase() + item.slice(1)}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="op-inline-actions">
            <Button type="submit">Update</Button>
            <Button variant="secondary" onClick={() => setBulkOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <table className="op-list">
        <thead>
          <tr>
            <td className="op-check">
              <input
                type="checkbox"
                aria-label={`Select all ${noun}s`}
                checked={allChecked}
                onChange={() => setSelected(allChecked ? [] : items.map((item) => item.id))}
              />
            </td>
            <SortableHeader label="Title" field="title" sort={sort} onSort={applySort} />
            {columns.author ? (
              <SortableHeader label="Author" field="author" sort={sort} onSort={applySort} />
            ) : null}
            {showCategories ? <th>Categories</th> : null}
            {showTags ? <th>Tags</th> : null}
            {columns.comments ? <th className="op-col-comments">Comments</th> : null}
            {columns.status ? (
              <SortableHeader label="Status" field="status" sort={sort} onSort={applySort} />
            ) : null}
            {columns.date ? (
              <SortableHeader label="Date" field="date" sort={sort} onSort={applySort} firstOrder="desc" />
            ) : null}
          </tr>
        </thead>
        <tbody>
          {(type === 'PAGE' && !query ? pageTreeRows(items) : items.map((item) => ({ item, depth: 0 }))).map(({ item, depth }) => (
            <Fragment key={item.id}>
              <tr>
                <th className="op-check" scope="row">
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.title}`}
                    checked={selected.includes(item.id)}
                    onChange={() => toggle(item.id)}
                  />
                </th>
                <td>
                  <strong>
                    <Link href={`/admin/${noun}s/${encodeURIComponent(item.id)}`}>
                      {depth > 0 ? <span aria-hidden>{'— '.repeat(depth)}</span> : null}
                      {item.title}
                    </Link>
                  </strong>
                  {item.sticky ? <span> — Sticky</span> : null}
                  {item.status !== 'PUBLISHED' ? (
                    <span className="op-status"> — {labelStatus(item.status)}</span>
                  ) : null}
                  {item.visibility === 'PRIVATE' ? <span className="op-status"> — Private</span> : null}
                  <div className="op-row-actions">
                    {view !== 'trash' ? (
                      <>
                        <Link href={`/admin/${noun}s/${encodeURIComponent(item.id)}`}>Edit</Link>
                        <button type="button" onClick={() => openQuick(item)}>
                          Quick Edit
                        </button>
                        <button
                          type="button"
                          className="is-delete"
                          onClick={() => {
                            void api(`/content/${encodeURIComponent(item.id)}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ status: 'TRASHED' }),
                            })
                              .then(() =>
                                finishRow(`1 ${noun} moved to the Trash.`, () =>
                                  restoreStatuses([{ id: item.id, status: item.status }]),
                                ),
                              )
                              .catch(failRow);
                          }}
                        >
                          Trash
                        </button>
                        {item.status === 'PUBLISHED' ? (
                          <Link href={item.permalink ?? `/${encodeURIComponent(item.slug)}`}>View</Link>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            void api(`/content/${encodeURIComponent(item.id)}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ status: 'DRAFT' }),
                            })
                              .then(() =>
                                finishRow(`1 ${noun} restored from the Trash.`, () =>
                                  restoreStatuses([{ id: item.id, status: 'TRASHED' }]),
                                ),
                              )
                              .catch(failRow);
                          }}
                        >
                          Restore
                        </button>
                        <button
                          type="button"
                          className="is-delete"
                          onClick={() => {
                            if (!window.confirm(`Delete “${item.title}” permanently?`)) return;
                            void api(`/content/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
                              .then(() => finishRow(`1 ${noun} permanently deleted.`))
                              .catch(failRow);
                          }}
                        >
                          Delete Permanently
                        </button>
                      </>
                    )}
                  </div>
                </td>
                {columns.author ? <td>{item.author?.name ?? '—'}</td> : null}
                {showCategories ? <td>{item.categories?.map((c) => c.name).join(', ') || '—'}</td> : null}
                {showTags ? <td>{item.tags?.map((t) => t.name).join(', ') || '—'}</td> : null}
                {columns.comments ? <td className="op-col-comments">{item._count?.comments ?? 0}</td> : null}
                {columns.status ? <td>{labelStatus(item.status)}</td> : null}
                {columns.date ? (
                  <td>
                    {dateVerb(item)}
                    <br />
                    {formatWhen(item.status === 'PUBLISHED' && item.publishedAt ? item.publishedAt : item.updatedAt)}
                  </td>
                ) : null}
              </tr>
              {quick?.id === item.id ? (
                <tr className="is-inline">
                  <td colSpan={1 + columnCount(columns, type)}>
                    <form className="op-inline-edit" onSubmit={saveQuick}>
                      <div>
                        <Label htmlFor="op-quick-title">Title</Label>
                        <Input id="op-quick-title" value={quickTitle} onChange={(event) => setQuickTitle(event.target.value)} />
                      </div>
                      <div>
                        <Label htmlFor="op-quick-slug">Slug</Label>
                        <Input id="op-quick-slug" value={quickSlug} onChange={(event) => setQuickSlug(event.target.value)} />
                      </div>
                      <div>
                        <Label htmlFor="op-quick-status">Status</Label>
                        <Select
                          id="op-quick-status"
                          value={quickStatus}
                          onChange={(event) => setQuickStatus(event.target.value as ContentStatus)}
                        >
                          <option value="PUBLISHED">Published</option>
                          <option value="DRAFT">Draft</option>
                          <option value="PENDING">Pending Review</option>
                          <option value="SCHEDULED">Scheduled</option>
                        </Select>
                      </div>
                      {authors.length ? (
                        <div>
                          <Label htmlFor="op-quick-author">Author</Label>
                          <Select
                            id="op-quick-author"
                            value={quickAuthor}
                            onChange={(event) => setQuickAuthor(event.target.value)}
                          >
                            {authors.map((author) => (
                              <option key={author.id} value={author.id}>
                                {author.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                      ) : null}
                      {type === 'POST' ? (
                        <div>
                          <Label htmlFor="op-quick-format">Format</Label>
                          <Select
                            id="op-quick-format"
                            value={quickFormat}
                            onChange={(event) => setQuickFormat(event.target.value)}
                          >
                            {POST_FORMATS.map((item) => (
                              <option key={item} value={item}>
                                {item.charAt(0).toUpperCase() + item.slice(1)}
                              </option>
                            ))}
                          </Select>
                        </div>
                      ) : null}
                      {type === 'POST' ? (
                        <label>
                          <input
                            type="checkbox"
                            checked={quickSticky}
                            onChange={(event) => setQuickSticky(event.target.checked)}
                          />{' '}
                          Stick this post to the front page
                        </label>
                      ) : null}
                      <div className="op-inline-actions">
                        <Button type="submit">Update</Button>
                        <Button variant="secondary" onClick={() => setQuick(null)}>
                          Cancel
                        </Button>
                      </div>
                    </form>
                  </td>
                </tr>
              ) : null}
            </Fragment>
          ))}
          {!items.length ? (
            <tr>
              <td colSpan={1 + columnCount(columns, type)}>No {noun}s found.</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {toolbar('bottom')}
    </Screen>
  );
}

function viewParams(view: ViewId, authorId?: string) {
  if (view === 'mine') return authorId ? { authorId } : {};
  if (view === 'sticky') return { sticky: 'only' };
  if (view === 'published') return { status: 'PUBLISHED', visibility: 'PUBLIC,PASSWORD' };
  if (view === 'drafts') return { status: 'DRAFT' };
  if (view === 'pending') return { status: 'PENDING' };
  if (view === 'scheduled') return { status: 'SCHEDULED' };
  if (view === 'private') return { status: 'PUBLISHED', visibility: 'PRIVATE' };
  if (view === 'trash') return { status: 'TRASHED' };
  return {};
}

function labelStatus(status: ContentStatus) {
  if (status === 'PENDING') return 'Pending';
  if (status === 'SCHEDULED') return 'Scheduled';
  if (status === 'TRASHED') return 'Trash';
  return status.charAt(0) + status.slice(1).toLowerCase();
}

function dateVerb(item: Content) {
  if (item.status === 'PUBLISHED') return 'Published';
  if (item.status === 'SCHEDULED') return 'Scheduled';
  return 'Last Modified';
}

function formatWhen(value?: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  let hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const suffix = hours >= 12 ? 'pm' : 'am';
  hours = hours % 12 || 12;
  return `${y}/${m}/${d} at ${hours}:${minutes} ${suffix}`;
}

function columnCount(columns: Columns, type: 'POST' | 'PAGE') {
  return (
    1 +
    (columns.author ? 1 : 0) +
    (type === 'POST' && columns.categories ? 1 : 0) +
    (type === 'POST' && columns.tags ? 1 : 0) +
    (columns.comments ? 1 : 0) +
    (columns.status ? 1 : 0) +
    (columns.date ? 1 : 0)
  );
}
