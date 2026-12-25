'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Comment } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { normalizePage } from '@/lib/paginated';
import { Button, Select } from '@/components/ui';
import { Notice, Screen, SortableHeader } from '@/components/admin/screen';
import { useScreenPrefs } from '@/components/admin/user-prefs';
import { sanitizePerPage, sanitizeSort, type SortState } from '@/lib/admin-prefs';
import { invalidatePendingCommentCount } from '@/components/admin/admin-bar';

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'SPAM', label: 'Spam' },
  { value: 'TRASHED', label: 'Trash' },
];


export default function CommentsPage() {
  const [screenPrefs, setScreenPrefs] = useScreenPrefs('comments');
  const pageSize = sanitizePerPage(screenPrefs.perPage, 50);
  const sort = sanitizeSort(screenPrefs.sort, { orderby: 'date', order: 'desc' });
  const [notice, setNotice] = useState<{ message: string; undo?: () => Promise<void> } | null>(
    null,
  );
  const [comments, setComments] = useState<Comment[]>([]);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [bulk, setBulk] = useState('APPROVED');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [editId, setEditId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  // Counts learned from each load. Expected API shape is the shared
  // Paginated<Comment> ({items,total,page,perPage,totalPages}); a bare
  // array from an older API is handled by paging client-side instead.
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [serverTotal, setServerTotal] = useState<number | null>(null);
  const [serverTotalPages, setServerTotalPages] = useState(1);

  const load = useCallback(
    (keepError = '') => {
      const params = new URLSearchParams({
        page: String(page),
        perPage: String(pageSize),
        orderby: sort.orderby,
        order: sort.order,
      });
      if (filter) params.set('status', filter);
      api<unknown>(`/comments?${params.toString()}`)
        .then((data) => {
          const result = normalizePage<Comment>(data, pageSize);
          setComments(result.items);
          setServerTotal(result.serverPaged ? result.total : null);
          setServerTotalPages(result.totalPages);
          setSelected([]);
          setError(keepError);
          setCounts((current) => {
            if (result.serverPaged) return { ...current, [filter]: result.total };
            if (filter) return { ...current, [filter]: result.items.length };
            const next: Record<string, number> = { '': result.items.length };
            for (const item of FILTERS) {
              if (item.value) {
                next[item.value] = result.items.filter(
                  (comment) => comment.status === item.value,
                ).length;
              }
            }
            return next;
          });
        })
        .catch((err) => {
          console.error('Could not load comments', err);
          setComments([]);
          setServerTotal(null);
          setError(err instanceof Error ? err.message : 'Could not load comments');
        });
    },
    [filter, page, pageSize, sort.orderby, sort.order],
  );

  useEffect(load, [load]);

  const totalItems = serverTotal ?? comments.length;
  const totalPages =
    serverTotal !== null
      ? serverTotalPages
      : Math.max(1, Math.ceil(comments.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visible =
    serverTotal !== null
      ? comments
      : comments.slice((safePage - 1) * pageSize, safePage * pageSize);
  const byId = useMemo(
    () => new Map(comments.map((comment) => [comment.id, comment])),
    [comments],
  );

  async function patchStatus(id: string, status: string) {
    await api(`/comments/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  async function setStatus(id: string, status: string, previous?: string) {
    setError('');
    try {
      await patchStatus(id, status);
      invalidatePendingCommentCount();
      if ((status === 'TRASHED' || status === 'SPAM') && previous && previous !== status) {
        setNotice({
          message:
            status === 'TRASHED' ? '1 comment moved to the Trash.' : '1 comment marked as spam.',
          undo: async () => {
            await patchStatus(id, previous);
            invalidatePendingCommentCount();
            setNotice({ message: '1 comment restored.' });
            load();
          },
        });
      }
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the comment');
    }
  }

  async function remove(id: string) {
    if (!confirm('Delete this comment permanently?')) return;
    setError('');
    try {
      await api(`/comments/${encodeURIComponent(id)}`, { method: 'DELETE' });
      invalidatePendingCommentCount();
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the comment');
    }
  }

  async function applyBulk() {
    if (selected.length === 0) return;
    if (bulk === 'DELETE' && !confirm(`Delete ${selected.length} comment(s) permanently?`)) return;
    setError('');
    const previous = comments
      .filter((comment) => selected.includes(comment.id))
      .map((comment) => ({ id: comment.id, status: comment.status }));
    try {
      await Promise.all(
        selected.map((id) =>
          bulk === 'DELETE'
            ? api(`/comments/${encodeURIComponent(id)}`, { method: 'DELETE' })
            : patchStatus(id, bulk),
        ),
      );
      invalidatePendingCommentCount();
      if (bulk === 'TRASHED' || bulk === 'SPAM') {
        setNotice({
          message: `${previous.length} comment${previous.length === 1 ? '' : 's'} ${
            bulk === 'TRASHED' ? 'moved to the Trash' : 'marked as spam'
          }.`,
          undo: async () => {
            await Promise.all(previous.map(({ id, status }) => patchStatus(id, status)));
            invalidatePendingCommentCount();
            setNotice({
              message: `${previous.length} comment${previous.length === 1 ? '' : 's'} restored.`,
            });
            load();
          },
        });
      }
      load();
    } catch (err) {
      load(err instanceof Error ? err.message : 'Bulk action failed');
    }
  }

  function applySort(next: SortState) {
    setScreenPrefs({ sort: next });
    setPage(1);
  }

  const pager =
    totalPages > 1 ? (
      <span className="op-paging">
        <button
          type="button"
          aria-label="Previous page"
          disabled={safePage <= 1}
          onClick={() => setPage(safePage - 1)}
        >
          ‹
        </button>
        <span>
          {safePage} of {totalPages}
        </span>
        <button
          type="button"
          aria-label="Next page"
          disabled={safePage >= totalPages}
          onClick={() => setPage(safePage + 1)}
        >
          ›
        </button>
      </span>
    ) : null;

  return (
    <Screen
      title="Comments"
      helpTabs={{
        overview:
          'Approve comments before they show on the site. Spam and trash stay out of the public list, and moving a comment there shows an Undo notice. Click a column heading to sort. Your sort and page size are saved to your account.',
        shortcuts: [
          { keys: 'Tab', action: 'Move through filters, row actions, and pagination' },
          { keys: 'Space', action: 'Select or deselect the focused comment checkbox' },
          { keys: 'Enter', action: 'Activate the focused column sort or row action' },
        ],
        links: [
          { href: '/admin/settings/discussion', label: 'Discussion Settings' },
          { href: '/admin/posts', label: 'Posts' },
        ],
      }}
      options={
        <div className="op-screen-options">
          <div>
            <label htmlFor="op-comments-per-page">Number of items per page</label>{' '}
            <select
              id="op-comments-per-page"
              value={pageSize}
              onChange={(event) => {
                setScreenPrefs({ perPage: Number(event.target.value) });
                setPage(1);
              }}
            >
              {[20, 50, 100].map((count) => (
                <option key={count} value={count}>
                  {count}
                </option>
              ))}
            </select>
          </div>
        </div>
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
      {error ? (
        <Notice kind="error" onDismiss={() => setError('')}>
          {error}
        </Notice>
      ) : null}
      <ul className="op-subsubsub">
        {FILTERS.map((item) => (
          <li key={item.value || 'all'}>
            <button
              type="button"
              className={filter === item.value ? 'is-current' : undefined}
              onClick={() => {
                setFilter(item.value);
                setPage(1);
              }}
            >
              {item.label}{' '}
              <span className="op-status">({counts[item.value] ?? '—'})</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="op-tablenav">
        <div className="op-bulk">
          <Select
            aria-label="Bulk actions"
            value={bulk}
            onChange={(e) => setBulk(e.target.value)}
          >
            <option value="APPROVED">Approve</option>
            <option value="PENDING">Unapprove</option>
            <option value="SPAM">Mark as spam</option>
            <option value="TRASHED">Move to Trash</option>
            <option value="DELETE">Delete permanently</option>
          </Select>
          <Button type="button" variant="secondary" disabled={selected.length === 0} onClick={applyBulk}>
            Apply
          </Button>
        </div>
        <span className="op-displaying">
          {totalItems} item{totalItems === 1 ? '' : 's'}
        </span>
        {pager}
      </div>
      <table className="op-list">
        <thead>
          <tr>
            <th className="op-cb">
              <input
                type="checkbox"
                aria-label="Select all comments on this page"
                checked={visible.length > 0 && visible.every((comment) => selected.includes(comment.id))}
                onChange={(e) => setSelected(e.target.checked ? visible.map((comment) => comment.id) : [])}
              />
            </th>
            <SortableHeader label="Author" field="author" sort={sort} onSort={applySort} />
            <th>Comment</th>
            <SortableHeader label="In response to" field="content" sort={sort} onSort={applySort} />
            <SortableHeader label="Submitted on" field="date" sort={sort} onSort={applySort} firstOrder="desc" />
          </tr>
        </thead>
        <tbody>
          {visible.map((comment) => {
            const name = comment.author?.name ?? comment.guestName ?? 'Anonymous';
            let depth = 0;
            let parent = comment.parentId ?? null;
            const seen = new Set<string>();
            while (parent) {
              if (seen.has(parent)) break;
              seen.add(parent);
              depth += 1;
              parent = byId.get(parent)?.parentId ?? null;
            }
            return (
              <tr key={comment.id}>
                <td className="op-cb">
                  <input
                    type="checkbox"
                    aria-label={`Select comment by ${name}`}
                    checked={selected.includes(comment.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, comment.id]
                          : selected.filter((id) => id !== comment.id),
                      )
                    }
                  />
                </td>
                <td>
                  <strong>{name}</strong>
                  <div className="op-description">{comment.status.toLowerCase()}</div>
                </td>
                <td style={{ paddingLeft: 8 + depth * 16 }}>
                  {depth > 0 ? <span className="op-description">Reply · </span> : null}
                  {comment.body}
                  <div className="op-row-actions">
                    <button type="button" onClick={() => setReplyTo(comment.id)}>Reply</button>
                    {' | '}
                    <button
                      type="button"
                      onClick={() => {
                        setEditId(comment.id);
                        setEditBody(comment.body);
                      }}
                    >
                      Edit
                    </button>
                    {' | '}
                    {comment.status === 'APPROVED' ? (
                      <button type="button" onClick={() => setStatus(comment.id, 'PENDING')}>
                        Unapprove
                      </button>
                    ) : (
                      <button type="button" onClick={() => setStatus(comment.id, 'APPROVED')}>
                        Approve
                      </button>
                    )}
                    {' | '}
                    {comment.status !== 'SPAM' ? (
                      <>
                        <button type="button" onClick={() => setStatus(comment.id, 'SPAM', comment.status)}>
                          Spam
                        </button>
                        {' | '}
                      </>
                    ) : null}
                    {comment.status !== 'TRASHED' ? (
                      <>
                        <button type="button" onClick={() => setStatus(comment.id, 'TRASHED', comment.status)}>
                          Trash
                        </button>
                        {' | '}
                      </>
                    ) : null}
                    <button type="button" className="is-delete" onClick={() => remove(comment.id)}>
                      Delete permanently
                    </button>
                  </div>
                </td>
                <td>
                  {comment.content?.slug ? (
                    <a
                      href={`/${encodeURIComponent(comment.content.slug)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {comment.content?.title}
                    </a>
                  ) : (
                    comment.content?.title
                  )}
                </td>
                <td>
                  {new Date(comment.createdAt).toLocaleString(undefined, {
                    year: 'numeric',
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  })}
                </td>
              </tr>
            );
          })}
          {visible.length === 0 ? (
            <tr>
              <td colSpan={5}>{error ? 'Comments could not be loaded.' : 'No comments found.'}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <div className="op-tablenav">
        <span className="op-displaying">
          {totalItems} item{totalItems === 1 ? '' : 's'}
        </span>
        {pager}
      </div>
      {editId ? (
        <form
          className="op-postbox mt-4 p-3"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!editBody.trim()) return;
            setError('');
            try {
              await api(`/comments/${encodeURIComponent(editId)}`, {
                method: 'PATCH',
                body: JSON.stringify({ body: editBody.trim() }),
              });
              setEditId(null);
              setEditBody('');
              load();
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Could not edit the comment');
            }
          }}
        >
          <label className="block text-[13px]">
            Edit comment
            <textarea
              className="mt-1 w-full border border-[#8c8f94] p-2"
              rows={3}
              value={editBody}
              onChange={(event) => setEditBody(event.target.value)}
            />
          </label>
          <Button type="submit" className="mt-2">Save comment</Button>{' '}
          <Button type="button" variant="secondary" className="mt-2" onClick={() => setEditId(null)}>
            Cancel
          </Button>
        </form>
      ) : null}
      {replyTo ? (
        <form
          className="op-postbox mt-4 p-3"
          onSubmit={async (event) => {
            event.preventDefault();
            const target = byId.get(replyTo);
            if (!target || !reply.trim()) return;
            setError('');
            try {
              await api(`/comments/${encodeURIComponent(target.id)}/reply`, {
                method: 'POST',
                body: JSON.stringify({ body: reply.trim() }),
              });
              setReply('');
              setReplyTo(null);
              invalidatePendingCommentCount();
              load();
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Could not send the reply');
            }
          }}
        >
          <label className="block text-[13px]">Reply<textarea className="mt-1 w-full border border-[#8c8f94] p-2" rows={3} value={reply} onChange={(event) => setReply(event.target.value)} /></label>
          <Button type="submit" className="mt-2">Send reply</Button>
        </form>
      ) : null}
    </Screen>
  );
}
