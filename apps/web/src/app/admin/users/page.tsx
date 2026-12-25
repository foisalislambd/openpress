'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { normalizePage } from '@/lib/paginated';
import { Input, Select } from '@/components/ui';
import { Notice, Screen } from '@/components/admin/screen';
import { RoleSelect } from '@/components/admin/role-select';

const ROLES = [
  { value: '', label: 'All' },
  { value: 'ADMIN', label: 'Administrator' },
  { value: 'EDITOR', label: 'Editor' },
  { value: 'AUTHOR', label: 'Author' },
  { value: 'CONTRIBUTOR', label: 'Contributor' },
  { value: 'SUBSCRIBER', label: 'Subscriber' },
];

const PAGE_SIZE = 50;

export default function UsersPage() {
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
  const requestId = useRef(0);

  const load = useCallback(
    (signal?: AbortSignal, keepError = '') => {
      const params = new URLSearchParams({ page: String(page), perPage: String(PAGE_SIZE) });
      if (search.trim()) params.set('search', search.trim());
      if (capability) params.set('capability', capability);
      if (role) params.set('role', role);
      const id = ++requestId.current;
      api<unknown>(`/users?${params.toString()}`, { signal })
        .then((data) => {
          if (id !== requestId.current) return;
          const result = normalizePage<User>(data, PAGE_SIZE);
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
    [search, capability, role, page],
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

  async function remove(id: string) {
    if (!confirm('Delete this user?')) return;
    setError('');
    try {
      await api(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the user');
    }
  }

  const filtered = users.filter((user) => !role || user.role === role);
  const totalItems = serverTotal ?? filtered.length;
  const totalPages =
    serverTotal !== null
      ? serverTotalPages
      : Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visible =
    serverTotal !== null
      ? filtered
      : filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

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
    <Screen title="Users" action={{ href: '/admin/users/new', label: 'Add User' }}>
      {error ? <Notice kind="error">{error}</Notice> : null}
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
      <table className="op-list">
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>Role</th>
            <th>Posts</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((user) => (
            <tr key={user.id}>
              <td>
                <span className="op-row-title">{user.name}</span>
                <div className="op-row-actions">
                  <button type="button" className="is-delete" onClick={() => remove(user.id)}>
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
              <td colSpan={4}>{error ? 'Users could not be loaded.' : 'No users found.'}</td>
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
