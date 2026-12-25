// Pure per-user admin UI preference logic (no React, no DOM): theme
// resolution, list sort state, and sanitising/merging the ui_prefs JSON
// stored server-side via GET/PUT /users/me/prefs. Kept dependency-free so
// apps/web/test can unit-test it directly.

export type AdminThemeMode = 'system' | 'light' | 'dark';
export type AdminScheme = 'modern' | 'ocean' | 'forest' | 'plum';
export type SortOrder = 'asc' | 'desc';

export interface SortState {
  orderby: string;
  order: SortOrder;
}

export interface ScreenPrefs {
  columns?: Record<string, boolean>;
  perPage?: number;
  sort?: SortState;
  [key: string]: unknown;
}

export interface UiPrefs {
  /** Per-user admin language (P10); empty = site language. */
  locale?: string;
  theme: { mode: AdminThemeMode; scheme: AdminScheme };
  screens: Record<string, ScreenPrefs>;
  dashboard: {
    widgets: Record<string, boolean>;
    welcomeDismissed?: boolean;
  };
}

export const ADMIN_SCHEMES: { id: AdminScheme; label: string }[] = [
  { id: 'modern', label: 'Modern' },
  { id: 'ocean', label: 'Ocean' },
  { id: 'forest', label: 'Forest' },
  { id: 'plum', label: 'Plum' },
];

export const DEFAULT_UI_PREFS: UiPrefs = {
  theme: { mode: 'system', scheme: 'modern' },
  screens: {},
  dashboard: { widgets: {} },
};

const MODES: AdminThemeMode[] = ['system', 'light', 'dark'];
const SCHEMES: AdminScheme[] = ['modern', 'ocean', 'forest', 'plum'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Resolve the effective admin colour scheme for a mode + OS preference. */
export function resolveAdminTheme(
  mode: AdminThemeMode,
  prefersDark: boolean,
): 'light' | 'dark' {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return prefersDark ? 'dark' : 'light';
}

/** Cycle system -> light -> dark -> system (shell theme toggle). */
export function nextThemeMode(mode: AdminThemeMode): AdminThemeMode {
  return mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system';
}

/**
 * Clicking the active column flips its direction; clicking a new column
 * sorts by it in that column's natural first direction (dates newest
 * first, text A-Z) unless the caller overrides.
 */
export function nextSort(
  current: SortState,
  field: string,
  firstOrder: SortOrder = 'asc',
): SortState {
  if (current.orderby === field) {
    return { orderby: field, order: current.order === 'asc' ? 'desc' : 'asc' };
  }
  return { orderby: field, order: firstOrder };
}

export function ariaSort(
  current: SortState,
  field: string,
): 'ascending' | 'descending' | undefined {
  if (current.orderby !== field) return undefined;
  return current.order === 'asc' ? 'ascending' : 'descending';
}

export function sanitizeSort(raw: unknown, fallback: SortState): SortState {
  if (!isRecord(raw)) return fallback;
  const orderby = typeof raw.orderby === 'string' && raw.orderby ? raw.orderby : fallback.orderby;
  const order = raw.order === 'asc' || raw.order === 'desc' ? raw.order : fallback.order;
  return { orderby, order };
}

export function sanitizePerPage(raw: unknown, fallback: number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.min(100, Math.floor(value));
}

function sanitizeScreen(raw: unknown): ScreenPrefs {
  if (!isRecord(raw)) return {};
  const screen: ScreenPrefs = { ...raw };
  if (isRecord(raw.columns)) {
    screen.columns = Object.fromEntries(
      Object.entries(raw.columns).filter(([, value]) => typeof value === 'boolean'),
    ) as Record<string, boolean>;
  } else {
    delete screen.columns;
  }
  if (raw.perPage !== undefined) screen.perPage = sanitizePerPage(raw.perPage, 20);
  if (raw.sort !== undefined) {
    screen.sort = sanitizeSort(raw.sort, { orderby: 'date', order: 'desc' });
  }
  return screen;
}

/**
 * Accept whatever the prefs endpoint returns — the bare prefs object, or
 * wrapped as { prefs }, { ui_prefs } or { data } — and return a complete,
 * sanitised UiPrefs. Unknown keys inside screens are preserved so other
 * screens' options survive a round trip.
 */
export function normalizePrefs(raw: unknown): UiPrefs {
  let value = raw;
  if (isRecord(value)) {
    for (const key of ['prefs', 'ui_prefs', 'uiPrefs', 'data']) {
      if (isRecord(value[key])) {
        value = value[key];
        break;
      }
    }
  }
  if (!isRecord(value)) return structuredClone(DEFAULT_UI_PREFS);
  const theme = isRecord(value.theme) ? value.theme : {};
  const dashboard = isRecord(value.dashboard) ? value.dashboard : {};
  const screens: Record<string, ScreenPrefs> = {};
  if (isRecord(value.screens)) {
    for (const [id, screen] of Object.entries(value.screens)) {
      screens[id] = sanitizeScreen(screen);
    }
  }
  return {
    ...(typeof value.locale === 'string' && /^[a-z]{2}(-[a-z0-9]{2,8})?$/i.test(value.locale)
      ? { locale: value.locale.toLowerCase() }
      : {}),
    theme: {
      mode: MODES.includes(theme.mode as AdminThemeMode)
        ? (theme.mode as AdminThemeMode)
        : 'system',
      scheme: SCHEMES.includes(theme.scheme as AdminScheme)
        ? (theme.scheme as AdminScheme)
        : 'modern',
    },
    screens,
    dashboard: {
      widgets: isRecord(dashboard.widgets)
        ? (Object.fromEntries(
            Object.entries(dashboard.widgets).filter(
              ([, shown]) => typeof shown === 'boolean',
            ),
          ) as Record<string, boolean>)
        : {},
      ...(typeof dashboard.welcomeDismissed === 'boolean'
        ? { welcomeDismissed: dashboard.welcomeDismissed }
        : {}),
    },
  };
}

/** Deep-merge a partial patch over prefs (screens merge per screen id). */
export function mergePrefs(base: UiPrefs, patch: Partial<UiPrefs>): UiPrefs {
  const screens = { ...base.screens };
  if (patch.screens) {
    for (const [id, screen] of Object.entries(patch.screens)) {
      screens[id] = {
        ...screens[id],
        ...screen,
        ...(screen.columns
          ? { columns: { ...screens[id]?.columns, ...screen.columns } }
          : {}),
      };
    }
  }
  return {
    ...(patch.locale !== undefined ? { locale: patch.locale } : base.locale ? { locale: base.locale } : {}),
    theme: { ...base.theme, ...patch.theme },
    screens,
    dashboard: {
      ...base.dashboard,
      ...patch.dashboard,
      widgets: { ...base.dashboard.widgets, ...patch.dashboard?.widgets },
    },
  };
}

export function parseStoredPrefs(json: string | null): UiPrefs {
  if (!json) return structuredClone(DEFAULT_UI_PREFS);
  try {
    return normalizePrefs(JSON.parse(json));
  } catch {
    return structuredClone(DEFAULT_UI_PREFS);
  }
}

/** Move the item at `index` one step; returns the same array at the ends. */
export function moveItem<T>(list: T[], index: number, direction: -1 | 1): T[] {
  const target = index + direction;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) {
    return list;
  }
  const next = [...list];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return next;
}
