'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { api } from '@/lib/client-api';
import {
  DEFAULT_UI_PREFS,
  mergePrefs,
  normalizePrefs,
  parseStoredPrefs,
  type ScreenPrefs,
  type UiPrefs,
} from '@/lib/admin-prefs';

// Per-user admin UI prefs (screen options, dashboard widgets, admin theme).
// Source of truth is the server (GET/PUT /users/me/prefs, a JSON merge into
// user_meta ui_prefs); localStorage is a cache/fallback so the admin keeps
// the user's choices instantly and still works if the endpoint is absent
// (older API) or unreachable. Saves are debounced and sent as merge patches.

const CACHE_KEY = 'op_ui_prefs';
const SAVE_DEBOUNCE_MS = 600;

let snapshot: UiPrefs | null = null;
let loadStarted = false;
let serverUnavailable = false;
let warnedUnavailable = false;
let pendingPatch: Partial<UiPrefs> | null = null;
let saveTimer: number | undefined;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

/** Fold pre-prefs localStorage keys into the prefs shape once. */
function migrateLegacy(prefs: UiPrefs): UiPrefs {
  let next = prefs;
  const legacyList = (key: string, screen: string) => {
    if (next.screens[screen]) return;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw) as ScreenPrefs;
      next = mergePrefs(next, { screens: { [screen]: parsed } });
    } catch {
      // Corrupt legacy value: ignore it, defaults apply.
    }
  };
  legacyList('op-list-POST', 'posts');
  legacyList('op-list-PAGE', 'pages');
  try {
    const widgets = localStorage.getItem('op_dashboard_widgets');
    if (widgets && Object.keys(next.dashboard.widgets).length === 0) {
      const parsed = JSON.parse(widgets) as Record<string, boolean>;
      next = mergePrefs(next, { dashboard: { widgets: parsed } });
    }
    if (
      next.dashboard.welcomeDismissed === undefined &&
      localStorage.getItem('op_welcome_dismissed') === '1'
    ) {
      next = mergePrefs(next, { dashboard: { widgets: {}, welcomeDismissed: true } });
    }
    const mode = localStorage.getItem('op-media-mode');
    if ((mode === 'list' || mode === 'grid') && !next.screens.media?.mode) {
      next = mergePrefs(next, { screens: { media: { mode } } });
    }
  } catch {
    // Storage unavailable (private mode etc.): defaults apply.
  }
  return next;
}

function current(): UiPrefs {
  if (!snapshot) {
    let cached: string | null = null;
    try {
      cached = localStorage.getItem(CACHE_KEY);
    } catch {
      cached = null;
    }
    snapshot = migrateLegacy(parseStoredPrefs(cached));
  }
  return snapshot;
}

function persistLocal() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // Cache is best-effort; the server copy still saves.
  }
}

/** Merge two sparse patches without inventing default values. */
function mergePatch(a: Partial<UiPrefs>, b: Partial<UiPrefs>): Partial<UiPrefs> {
  const merged = mergePrefs(
    {
      theme: a.theme ?? ({} as UiPrefs['theme']),
      screens: a.screens ?? {},
      dashboard: a.dashboard ?? { widgets: {} },
    },
    b,
  );
  return {
    ...(a.theme || b.theme ? { theme: merged.theme } : {}),
    ...(a.screens || b.screens ? { screens: merged.screens } : {}),
    ...(a.dashboard || b.dashboard ? { dashboard: merged.dashboard } : {}),
  };
}

function scheduleSave(patch: Partial<UiPrefs>) {
  pendingPatch = pendingPatch ? mergePatch(pendingPatch, patch) : patch;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    const body = pendingPatch;
    pendingPatch = null;
    if (!body || serverUnavailable) return;
    api('/users/me/prefs', { method: 'PUT', body: JSON.stringify(body) }).catch(
      (err: unknown) => {
        // 404/501 = endpoint not deployed yet: keep localStorage-only mode
        // for this session instead of retrying on every toggle.
        const status = (err as { status?: number })?.status;
        if (status === 404 || status === 501) serverUnavailable = true;
        if (!warnedUnavailable) {
          warnedUnavailable = true;
          console.warn(
            'Could not save UI preferences to the server; keeping them in this browser.',
            err,
          );
        }
      },
    );
  }, SAVE_DEBOUNCE_MS);
}

function loadFromServer() {
  if (loadStarted) return;
  loadStarted = true;
  api<unknown>('/users/me/prefs')
    .then((raw) => {
      const server = normalizePrefs(raw);
      // Local edits made before the fetch landed win over the server copy.
      snapshot = pendingPatch ? mergePrefs(server, pendingPatch) : server;
      persistLocal();
      emit();
    })
    .catch((err: unknown) => {
      const status = (err as { status?: number })?.status;
      if (status === 404 || status === 501) serverUnavailable = true;
      if (!warnedUnavailable) {
        warnedUnavailable = true;
        console.warn(
          'Could not load UI preferences from the server; using this browser copy.',
          err,
        );
      }
    });
}

export function updateUiPrefs(patch: Partial<UiPrefs>) {
  snapshot = mergePrefs(current(), patch);
  persistLocal();
  emit();
  scheduleSave(patch);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  loadFromServer();
  return () => listeners.delete(listener);
}

export function useUiPrefs(): [UiPrefs, (patch: Partial<UiPrefs>) => void] {
  const prefs = useSyncExternalStore(subscribe, current, () => DEFAULT_UI_PREFS);
  const update = useCallback((patch: Partial<UiPrefs>) => updateUiPrefs(patch), []);
  return [prefs, update];
}

/** One screen's options (columns/perPage/sort/…) plus a merge setter. */
export function useScreenPrefs(
  screenId: string,
): [ScreenPrefs, (patch: ScreenPrefs) => void] {
  const [prefs, update] = useUiPrefs();
  const setScreen = useCallback(
    (patch: ScreenPrefs) => update({ screens: { [screenId]: patch } }),
    [screenId, update],
  );
  return [prefs.screens[screenId] ?? {}, setScreen];
}
