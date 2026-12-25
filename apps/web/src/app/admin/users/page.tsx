'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { normalizePage } from '@/lib/paginated';
import { Button, Input, Select } from '@/components/ui';
import { Notice, Screen, SortableHeader } from '@/components/admin/screen';
import { useScreenPrefs } from '@/components/admin/user-prefs';
import { sanitizePerPage, sanitizeSort, type SortState } from '@/lib/admin-prefs';
import { RoleSelect } from '@/components/admin/role-select';

const ROLES = [
  { value: '', label: 'All' },
  { value: 'ADMIN', label: 'Administrator' },
  { value: 'EDITOR', label: 'Editor' },
  { value: 'AUTHOR', label: 'Author' },
  { value: 'CONTRIBUTOR', label: 'Contributor' },
  { value: 'SUBSCRIBER', label: 'Subscriber' },
];


export default function UsersPage() {
  const [screenPrefs, setScreenPrefs] = useScreenPrefs('users');
  const pageSize = sanitizePerPage(screenPrefs.perPage, 50);
  const sort = sanitizeSort(screenPrefs.sort, { orderby: 'name', order: 'asc' });
  const [users, setUsers] = useState<User[]>([]);
  const [role, setRole] = useState('');
  const [search, setSearch] = useState('');
  const [capability, setCapability] = useState('');
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  // Expected API shape is the shared Paginated<User>
  // ({items,total,page,perPage,totalPages}, plus an optional per-role
  // `counts` map); a bare array from an older API is handled by
  // filtering/paging client-side instead. Without `counts`, server paging
  // only knows the loaded filter's count and the rest show '—'.
  const [serverTotal, setServerTotal] = useState<number | null>(null);
  const [serverTotalPages, setServerTotalPages] = useState(1);
  const [roleCounts, setRoleCounts] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkRole, setBulkRole] = useState('SUBSCRIBER');
  const [reassignTo, setReassignTo] = useState('');
  const [notice, setNotice] = useState('');
  const requestId = useRef(0);

  const load = useCallback(
    (signal?: AbortSignal, keepError = '') => {
      const params = new URLSearchParams({
        page: String(page),
        perPage: String(pageSize),
        orderby: sort.orderby,
        order: sort.order,
      });
      if (search.trim()) params.set('search', search.trim());
      if (capability) params.set('capability', capability);
      if (role) params.set('role', role);
      const id = ++requestId.current;
      api<unknown>(`/users?${params.toString()}`, { signal })
        .then((data) => {
          if (id !== requestId.current) return;
          const result = normalizePage<User>(data, pageSize);
          setUsers(result.items);
          setServerTotal(result.serverPaged ? result.total : null);
          setServerTotalPages(result.totalPages);
          setRoleCounts((current) => {
            // The API may attach per-role counts to the paginated
            // response; when present they fill every filter at once.
            if (result.counts) {
              const next = { ...current };
              for (const item of ROLES) {
                const count =
                  result.counts[item.value] ??
                  (item.value === ''
                    ? (result.counts.total ?? result.counts.all)
                    : undefined);
                if (count !== undefined) next[item.value] = count;
              }
              return next;
            }
            // Server-paged, or a bare array already filtered by role: only
            // this filter's count is known (others stay '—'). An
            // unfiltered bare array gives every role count.
            if (result.serverPaged || role) return { ...current, [role]: result.total };
            return Object.fromEntries(
              ROLES.map((item) => [
                item.value,
                item.value
                  ? result.items.filter((user) => user.role === item.value).length
                  : result.items.length,
              ]),
            );
          });
          setError(keepError);
        })
        .catch((err) => {
          if (signal?.aborted || id !== requestId.current) return;
          console.error('Could not load users', err);
          setUsers([]);
          setServerTotal(null);
          setError(err instanceof Error ? err.message : 'Could not load users');
        });
    },
    [search, capability, role, page, pageSize, sort.orderby, sort.order],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => load(controller.signal), 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  async function changeRole(id: string, nextRole: string) {
    setError('');
    try {
      await api(`/users/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: nextRole }),
      });
      load();
    } catch (err) {
      load(undefined, err instanceof Error ? err.message : 'Could not change the role');
    }
  }

  async function remove(user: User) {
    const owns = (user._count?.contents ?? 0) > 0;
    if (owns && !reassignTo) {
      setError(
        `${user.name} owns content. Choose who receives it in "Reassign content to" below, then delete again.`,
      );
      return;
    }
    if (
      !confirm(
        owns
          ? `Delete ${user.name} and reassign their content to the selected user?`
          : `Delete ${user.name}?`,
      )
    ) {
      return;
    }
    setError('');
    try {
      const query = owns && reassignTo ? `?reassignTo=${encodeURIComponent(reassignTo)}` : '';
      await api(`/users/${encodeURIComponent(user.id)}${query}`, { method: 'DELETE' });
      setNotice(`Deleted ${user.name}.`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the user');
    }
  }

  async function applyBulk(action: 'role' | 'delete') {
    if (!selected.length) return;
    if (action === 'delete' && !confirm(`Delete ${selected.length} user(s)?`)) return;
    setError('');
    setNotice('');
    try {
      const result = await api<{ succeeded: number; total: number; results: { ok: boolean; error?: string }[] }>(
        '/users/bulk',
        {
          method: 'POST',
          body: JSON.stringify({
            ids: selected,
            action,
            role: action === 'role' ? bulkRole : undefined,
            reassignTo: action === 'delete' && reassignTo ? reassignTo : undefined,
          }),
        },
      );
      const failed = result.results.filter((row) => !row.ok);
      setNotice(
        `${result.succeeded} of ${result.total} user(s) updated.` +
          (failed.length ? ` Failed: ${failed.map((row) => row.error).join('; ')}` : ''),
      );
      setSelected([]);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk action failed');
    }
  }

  const filtered = users.filter((user) => !role || user.role === role);
  const totalItems = serverTotal ?? filtered.length;
  const totalPages =
    serverTotal !== null
      ? serverTotalPages
      : Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visible =
    serverTotal !== null
      ? filtered
      : filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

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
      title="Users"
      action={{ href: '/admin/users/new', label: 'Add User' }}
      helpTabs={{
        overview:
          'Search users, filter by role or capability, and click a column heading to sort. Change a role inline, or select several users to change roles or delete them in bulk. Deleting a user who owns content requires choosing who receives it first. Your sort and page size are saved to your account.',
        shortcuts: [
          { keys: 'Tab', action: 'Move through search, filters, and row actions' },
          { keys: 'Space', action: 'Select or deselect the focused user checkbox' },
          { keys: 'Enter', action: 'Activate the focused column sort or button' },
        ],
        links: [
          { href: '/admin/users/new', label: 'Add User' },
          { href: '/admin/users/roles', label: 'Roles' },
          { href: '/admin/profile', label: 'Your Profile' },
        ],
      }}
      options={
        <div className="op-screen-options">
          <div>
            <label htmlFor="op-users-per-page">Number of items per page</label>{' '}
            <select
              id="op-users-per-page"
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
      {error ? (
        <Notice kind="error" onDismiss={() => setError('')}>
          {error}
        </Notice>
      ) : null}
      {notice ? (
        <Notice kind="success" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      ) : null}
      <div className="op-tablenav">
        <Input
          aria-label="Search users"
          placeholder="Search users"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <Select
          aria-label="Filter by capability"
          value={capability}
          onChange={(e) => {
            setCapability(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All capabilities</option>
          <option value="edit_posts">edit_posts</option>
          <option value="publish_posts">publish_posts</option>
          <option value="manage_options">manage_options</option>
          <option value="list_users">list_users</option>
        </Select>
        <span className="op-displaying">
          {totalItems} item{totalItems === 1 ? '' : 's'}
        </span>
        {pager}
      </div>
      <ul className="op-subsubsub">
        {ROLES.map((item) => {
          const count = roleCounts[item.value];
          return (
            <li key={item.value || 'all'}>
              <button
                type="button"
                className={role === item.value ? 'is-current' : undefined}
                onClick={() => {
                  setRole(item.value);
                  setPage(1);
                }}
              >
                {item.label} <span className="op-status">({count ?? '—'})</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="op-tablenav">
        <span className="op-bulk">
          <Select aria-label="Bulk role" value={bulkRole} onChange={(e) => setBulkRole(e.target.value)}>
            {ROLES.filter((item) => item.value).map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </Select>
          <Button type="button" variant="secondary" disabled={!selected.length} onClick={() => applyBulk('role')}>
            Change role
          </Button>
          <Button type="button" variant="secondary" disabled={!selected.length} onClick={() => applyBulk('delete')}>
            Delete selected
          </Button>
        </span>
        <label className="flex items-center gap-2 text-[13px]">
          Reassign content to
          <Select aria-label="Reassign content to" value={reassignTo} onChange={(e) => setReassignTo(e.target.value)}>
            <option value="">— nobody (block delete) —</option>
            {users.map((user) => (
              <option key={user.id} value={user.id}>
                {user.name} ({user.email})
              </option>
            ))}
          </Select>
        </label>
        <span className="op-displaying">{selected.length} selected</span>
      </div>
      <table className="op-list">
        <thead>
          <tr>
            <th className="op-cb">
              <input
                type="checkbox"
                aria-label="Select all users on this page"
                checked={visible.length > 0 && visible.every((user) => selected.includes(user.id))}
                onChange={(e) => setSelected(e.target.checked ? visible.map((user) => user.id) : [])}
              />
            </th>
            <SortableHeader label="Name" field="name" sort={sort} onSort={applySort} />
            <SortableHeader label="Email" field="email" sort={sort} onSort={applySort} />
            <SortableHeader label="Role" field="role" sort={sort} onSort={applySort} />
            <SortableHeader label="Posts" field="posts" sort={sort} onSort={applySort} firstOrder="desc" />
          </tr>
        </thead>
        <tbody>
          {visible.map((user) => (
            <tr key={user.id}>
              <td className="op-cb">
                <input
                  type="checkbox"
                  aria-label={`Select ${user.name}`}
                  checked={selected.includes(user.id)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked
                        ? [...selected, user.id]
                        : selected.filter((id) => id !== user.id),
                    )
                  }
                />
              </td>
              <td>
                <span className="op-row-title">{user.displayName || user.name}</span>
                <div className="op-row-actions">
                  <button type="button" className="is-delete" onClick={() => remove(user)}>
                    Delete
                  </button>
                </div>
              </td>
              <td>{user.email}</td>
              <td>
                <RoleSelect
                  value={user.role}
                  label={`Role for ${user.name}`}
                  onChange={(next) => changeRole(user.id, next)}
                />
              </td>
              <td>{user._count?.contents ?? 0}</td>
            </tr>
          ))}
          {visible.length === 0 ? (
            <tr>
              <td colSpan={5}>{error ? 'Users could not be loaded.' : 'No users found.'}</td>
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
    </Screen>
  );
}
