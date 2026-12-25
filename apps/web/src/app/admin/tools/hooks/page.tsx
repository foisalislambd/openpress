'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/client-api';
import { Notice, Screen } from '@/components/admin/screen';

type Listener = { pluginId: string; kind: string; priority: number };
type HookRow = { name: string; kind: 'action' | 'filter'; summary: string; listeners: Listener[] };
type PluginHealth = {
  id: string;
  name: string;
  version: string;
  loaded: boolean;
  sandbox: boolean;
  error: string | null;
  registrations: { kind: string; hook: string; priority: number }[];
};

export default function HooksPage() {
  const [hooks, setHooks] = useState<HookRow[]>([]);
  const [plugins, setPlugins] = useState<PluginHealth[]>([]);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => {
    api<{ hooks: HookRow[]; plugins: PluginHealth[] }>('/plugins/hooks')
      .then((data) => {
        setHooks(data.hooks ?? []);
        setPlugins(data.plugins ?? []);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load hooks'));
  }, []);

  const needle = query.trim().toLowerCase();
  const visible = hooks.filter((hook) => {
    if (!needle) return true;
    return [hook.name, hook.kind, hook.summary, ...hook.listeners.map((item) => item.pluginId)].join(' ').toLowerCase().includes(needle);
  });

  return (
    <Screen title="Hooks" help="Core actions and filters, which active plugins listen on each hook, and sandbox health for those plugins.">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <h2 className="mb-2">Plugin sandboxes</h2>
      <table className="op-list mb-6">
        <thead>
          <tr>
            <th>Plugin</th>
            <th>Sandbox</th>
            <th>Listeners</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {plugins.length === 0 ? (
            <tr>
              <td colSpan={4}>No active plugins.</td>
            </tr>
          ) : (
            plugins.map((plugin) => (
              <tr key={plugin.id}>
                <td>
                  <span className="op-row-title">{plugin.name}</span>
                  <div className="op-status">{plugin.id}{plugin.version ? ` · ${plugin.version}` : ''}</div>
                </td>
                <td>{plugin.sandbox ? 'Isolated process' : '—'}</td>
                <td>{plugin.registrations.length}</td>
                <td>{plugin.error ? plugin.error : plugin.loaded ? 'Running' : 'Not loaded'}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      <h2 className="mb-2">Actions and filters</h2>
      <p className="mb-2">
        <input
          aria-label="Search hooks"
          className="border border-[#8c8f94] px-2 py-1"
          placeholder="Search hooks"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </p>
      <table className="op-list">
        <thead>
          <tr>
            <th>Hook</th>
            <th>Type</th>
            <th>When</th>
            <th>Active plugins</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((hook) => (
            <tr key={`${hook.kind}-${hook.name}`}>
              <td>
                <span className="op-row-title">{hook.name}</span>
              </td>
              <td>{hook.kind}</td>
              <td>{hook.summary}</td>
              <td>
                {hook.listeners.length
                  ? hook.listeners.map((item) => `${item.pluginId} (${item.priority})`).join(', ')
                  : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Screen>
  );
}
