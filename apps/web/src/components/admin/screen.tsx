'use client';

import Link from 'next/link';
import { FormEvent, KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import type { SiteSettings } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { ariaSort, nextSort, type SortOrder, type SortState } from '@/lib/admin-prefs';
import { Button } from '@/components/ui';

export interface HelpTabs {
  overview?: React.ReactNode;
  shortcuts?: { keys: string; action: string }[];
  links?: { href: string; label: string }[];
}

export function Screen({
  title,
  action,
  help,
  helpTabs,
  options,
  children,
}: {
  title: string;
  action?: { href: string; label: string };
  /** Plain overview text; shown as the Overview tab. */
  help?: string;
  helpTabs?: HelpTabs;
  options?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [helpOpen, setHelpOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const tabs: { id: string; label: string; content: React.ReactNode }[] = [];
  const overview = helpTabs?.overview ?? help;
  if (overview) tabs.push({ id: 'overview', label: 'Overview', content: <p>{overview}</p> });
  if (helpTabs?.shortcuts?.length) {
    tabs.push({
      id: 'shortcuts',
      label: 'Shortcuts',
      content: (
        <table className="op-help-shortcuts">
          <tbody>
            {helpTabs.shortcuts.map((shortcut) => (
              <tr key={`${shortcut.keys}-${shortcut.action}`}>
                <th scope="row">
                  <kbd>{shortcut.keys}</kbd>
                </th>
                <td>{shortcut.action}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ),
    });
  }
  if (helpTabs?.links?.length) {
    tabs.push({
      id: 'links',
      label: 'Links',
      content: (
        <ul className="op-help-links">
          {helpTabs.links.map((link) => (
            <li key={`${link.href}-${link.label}`}>
              <Link href={link.href}>{link.label}</Link>
            </li>
          ))}
        </ul>
      ),
    });
  }
  return (
    <div>
      {tabs.length || options ? (
        <div className="op-screen-meta">
          {options ? (
            <button
              type="button"
              aria-expanded={optionsOpen}
              onClick={() => {
                setOptionsOpen((value) => !value);
                setHelpOpen(false);
              }}
            >
              Screen Options
            </button>
          ) : null}
          {tabs.length ? (
            <button
              type="button"
              aria-expanded={helpOpen}
              onClick={() => {
                setHelpOpen((value) => !value);
                setOptionsOpen(false);
              }}
            >
              Help
            </button>
          ) : null}
        </div>
      ) : null}
      {optionsOpen && options ? <div className="op-screen-panel">{options}</div> : null}
      {helpOpen && tabs.length ? <HelpPanel tabs={tabs} /> : null}
      <h1>
        {title}
        {action ? (
          <Link className="op-title-action" href={action.href}>
            {action.label}
          </Link>
        ) : null}
      </h1>
      <hr className="op-header-end" />
      {children}
    </div>
  );
}

function HelpPanel({
  tabs,
}: {
  tabs: { id: string; label: string; content: React.ReactNode }[];
}) {
  const [active, setActive] = useState(tabs[0].id);
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];

  function onKeyDown(event: KeyboardEvent, index: number) {
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    setActive(tabs[next].id);
    tabRefs.current[next]?.focus();
  }

  return (
    <div className="op-screen-panel op-help-panel">
      <div role="tablist" aria-label="Help" className="op-help-tabs">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            type="button"
            role="tab"
            id={`${baseId}-tab-${tab.id}`}
            aria-selected={tab.id === current.id}
            aria-controls={`${baseId}-panel-${tab.id}`}
            tabIndex={tab.id === current.id ? 0 : -1}
            className={tab.id === current.id ? 'is-current' : undefined}
            onClick={() => setActive(tab.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${baseId}-panel-${current.id}`}
        aria-labelledby={`${baseId}-tab-${current.id}`}
        tabIndex={0}
      >
        {current.content}
      </div>
    </div>
  );
}

/**
 * Dismissible admin notice. `action` adds an inline button (e.g. Undo);
 * clicking it runs the callback and dismisses unless it throws/rejects.
 * Errors announce assertively, everything else politely.
 */
export function Notice({
  kind = 'info',
  dismissible = true,
  action,
  onDismiss,
  children,
}: {
  kind?: 'success' | 'error' | 'warning' | 'info';
  dismissible?: boolean;
  action?: { label: string; onClick: () => void | Promise<void> };
  onDismiss?: () => void;
  children: React.ReactNode;
}) {
  const [dismissedFor, setDismissedFor] = useState<React.ReactNode>(null);
  const [busy, setBusy] = useState(false);
  // A new message (string children changed) re-shows a dismissed notice.
  if (dismissedFor !== null && dismissedFor === children) return null;

  function dismiss() {
    setDismissedFor(children);
    onDismiss?.();
  }

  async function runAction() {
    if (!action || busy) return;
    setBusy(true);
    try {
      await action.onClick();
      // Hide this message only; onDismiss is for the dismiss button, and
      // the action may already have replaced the notice with a new one.
      setDismissedFor(children);
    } catch {
      // The caller surfaces the failure (usually by replacing this notice);
      // keep this one visible so Undo can be retried.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`op-notice is-${kind}`}
      role={kind === 'error' ? 'alert' : 'status'}
      aria-live={kind === 'error' ? 'assertive' : 'polite'}
    >
      <p>
        {children}
        {action ? (
          <>
            {' '}
            <button type="button" className="op-notice-action" disabled={busy} onClick={runAction}>
              {action.label}
            </button>
          </>
        ) : null}
      </p>
      {dismissible ? (
        <button
          type="button"
          className="op-notice-dismiss"
          aria-label="Dismiss this notice"
          onClick={dismiss}
        >
          <span aria-hidden>×</span>
        </button>
      ) : null}
    </div>
  );
}

/** Sortable list-table column header: button + aria-sort on the th. */
export function SortableHeader({
  label,
  field,
  sort,
  onSort,
  firstOrder = 'asc',
  className,
}: {
  label: string;
  field: string;
  sort: SortState;
  onSort: (sort: SortState) => void;
  firstOrder?: SortOrder;
  className?: string;
}) {
  const active = sort.orderby === field;
  return (
    <th className={className} aria-sort={ariaSort(sort, field)} scope="col">
      <button
        type="button"
        className="op-sort-button"
        aria-label={`Sort by ${label}${active ? `, currently ${sort.order === 'asc' ? 'ascending' : 'descending'}` : ''}`}
        onClick={() => onSort(nextSort(sort, field, firstOrder))}
      >
        {label}
        <span aria-hidden className="op-sort-arrow">
          {active ? (sort.order === 'asc' ? '↑' : '↓') : '↕'}
        </span>
      </button>
    </th>
  );
}
export function useSiteSettings() {
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    // Prefer the authenticated read so private keys (admin email, 2FA
    // policy) show their stored values; fall back to the public read.
    api<SiteSettings>('/settings/admin')
      .catch(() => api<SiteSettings>('/settings'))
      .then(setSettings)
      .catch((err) => {
        console.error('Could not load site settings', err);
        setError(err instanceof Error ? err.message : 'Could not load site settings');
      });
  }, []);

  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (!settings) return;
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const updated = await api<SiteSettings>('/settings', {
        method: 'PUT',
        body: JSON.stringify(settings),
      });
      setSettings(updated);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  return { settings, setSettings, save, saving, saved, error };
}

export function SettingsForm({
  title,
  children,
}: {
  title: string;
  children: (settings: SiteSettings, set: (patch: Partial<SiteSettings>) => void) => React.ReactNode;
}) {
  const { settings, setSettings, save, saving, saved, error } = useSiteSettings();
  if (!settings) {
    return (
      <Screen title={title}>
        {error ? <Notice kind="error">{error}</Notice> : <p>Loading…</p>}
      </Screen>
    );
  }
  return (
    <Screen title={title}>
      <form onSubmit={save}>
        {error ? <Notice kind="error">{error}</Notice> : null}
        {saved ? <Notice kind="success">Settings saved.</Notice> : null}
        <table className="op-form">
          <tbody>
            {children(settings, (patch) => setSettings({ ...settings, ...patch }))}
          </tbody>
        </table>
        <p>
          <Button type="submit" disabled={saving}>
            {saving ? 'Saving…' : 'Save Changes'}
          </Button>
        </p>
      </form>
    </Screen>
  );
}
