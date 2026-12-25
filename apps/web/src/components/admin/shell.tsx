'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Role, User } from '@openpress/shared';
import { AdminBar, fetchPendingCommentCount } from '@/components/admin/admin-bar';
import { api } from '@/lib/client-api';
import {
  ADMIN_SCHEMES,
  nextThemeMode,
  resolveAdminTheme,
  type AdminScheme,
} from '@/lib/admin-prefs';
import { useUiPrefs } from '@/components/admin/user-prefs';
import { ADMIN_LOCALES, useI18n } from '@/lib/i18n';
import { cn } from '@/components/ui';

type IconName = string;

const EVERYONE: Role[] = ['ADMIN', 'EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'];
const WRITERS: Role[] = ['ADMIN', 'EDITOR', 'AUTHOR', 'CONTRIBUTOR'];
const MEDIA_ROLES: Role[] = ['ADMIN', 'EDITOR', 'AUTHOR'];
const STAFF: Role[] = ['ADMIN', 'EDITOR'];

type MenuLink = {
  href: string;
  label: string;
  roles: Role[];
  /** When set, the capability is the check. The role list is only a fallback before /auth/me returns. */
  cap?: string;
  /** Highlight only this path, not deeper routes. */
  exact?: boolean;
  /** Paths that belong to a sibling item, not this one. */
  exclude?: string[];
  /** Active on this path when the URL has no hash. Used by the default taxonomy view. */
  whenHashEmpty?: boolean;
};

type MenuEntry =
  | { kind: 'separator' }
  | {
      kind: 'item';
      id: string;
      label: string;
      icon: IconName;
      href: string;
  roles: Role[];
  cap?: string;
  children: MenuLink[];
};

/** Same groups and order as wp-admin/menu.php. */
const MENU: MenuEntry[] = [
  {
    kind: 'item',
    id: 'dashboard',
    label: 'Dashboard',
    icon: 'dashboard',
    href: '/admin',
    roles: EVERYONE,
    children: [
      { href: '/admin', label: 'Home', roles: EVERYONE, exact: true },
      { href: '/admin/updates', label: 'Updates', roles: ['ADMIN'], exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'posts',
    label: 'Posts',
    icon: 'posts',
    href: '/admin/posts',
    roles: WRITERS,
    children: [
      {
        href: '/admin/posts',
        label: 'All Posts',
        roles: WRITERS,
        exclude: ['/admin/posts/new', '/admin/posts/categories', '/admin/posts/tags', '/admin/posts/types', '/admin/posts/taxonomies', '/admin/posts/fields', '/admin/posts/patterns'],
      },
      { href: '/admin/posts/new', label: 'Add Post', roles: WRITERS, exact: true },
      { href: '/admin/posts/categories', label: 'Categories', roles: MEDIA_ROLES },
      { href: '/admin/posts/tags', label: 'Tags', roles: MEDIA_ROLES },
      { href: '/admin/posts/types', label: 'Post Types', roles: STAFF, exact: true },
      { href: '/admin/posts/taxonomies', label: 'Taxonomies', roles: STAFF, exact: true },
      { href: '/admin/posts/fields', label: 'Field Groups', roles: STAFF, exact: true },
      { href: '/admin/posts/patterns', label: 'Patterns', roles: STAFF, exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'media',
    label: 'Media',
    icon: 'media',
    href: '/admin/media',
    roles: MEDIA_ROLES,
    children: [
      { href: '/admin/media', label: 'Library', roles: MEDIA_ROLES, exclude: ['/admin/media/new'] },
      { href: '/admin/media/new', label: 'Add Media File', roles: MEDIA_ROLES, exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'pages',
    label: 'Pages',
    icon: 'pages',
    href: '/admin/pages',
    roles: STAFF,
    children: [
      { href: '/admin/pages', label: 'All Pages', roles: STAFF, exclude: ['/admin/pages/new'] },
      { href: '/admin/pages/new', label: 'Add Page', roles: STAFF, exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'comments',
    label: 'Comments',
    icon: 'comments',
    href: '/admin/comments',
    roles: STAFF,
    children: [{ href: '/admin/comments', label: 'All Comments', roles: STAFF }],
  },
  { kind: 'separator' },
  {
    kind: 'item',
    id: 'appearance',
    label: 'Appearance',
    icon: 'appearance',
    href: '/admin/themes',
    roles: ['ADMIN'],
    children: [
      { href: '/admin/themes', label: 'Themes', roles: ['ADMIN'], exact: true },
      { href: '/admin/appearance/customize', label: 'Customize', roles: ['ADMIN'], exact: true },
      { href: '/admin/appearance/site-editor', label: 'Site editor', roles: ['ADMIN'], exact: true },
      { href: '/admin/appearance/global-styles', label: 'Global styles', roles: ['ADMIN'], exact: true },
      { href: '/admin/appearance/widgets', label: 'Widgets', roles: ['ADMIN'], exact: true },
      { href: '/admin/appearance/menus', label: 'Menus', roles: ['ADMIN'], exact: true },
      { href: '/admin/appearance/theme-editor', label: 'Theme File Editor', roles: ['ADMIN'], exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'plugins',
    label: 'Plugins',
    icon: 'plugins',
    href: '/admin/plugins',
    roles: ['ADMIN'],
    children: [
      { href: '/admin/plugins', label: 'Installed Plugins', roles: ['ADMIN'], exact: true },
      { href: '/admin/plugins/new', label: 'Add Plugin', roles: ['ADMIN'], exact: true },
      { href: '/admin/plugins/editor', label: 'Plugin File Editor', roles: ['ADMIN'], exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'users',
    label: 'Users',
    icon: 'users',
    href: '/admin/users',
    roles: ['ADMIN'],
    children: [
      { href: '/admin/users', label: 'All Users', roles: ['ADMIN'], exact: true },
      { href: '/admin/users/new', label: 'Add User', roles: ['ADMIN'], exact: true },
      { href: '/admin/users/roles', label: 'Roles', roles: ['ADMIN'], exact: true },
      { href: '/admin/profile', label: 'Profile', roles: ['ADMIN'], exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'profile',
    label: 'Profile',
    icon: 'users',
    href: '/admin/profile',
    roles: ['EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'],
    children: [{ href: '/admin/profile', label: 'Profile', roles: ['EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'], exact: true }],
  },
  {
    kind: 'item',
    id: 'tools',
    label: 'Tools',
    icon: 'tools',
    href: '/admin/tools',
    roles: STAFF,
    children: [
      { href: '/admin/tools', label: 'Available Tools', roles: STAFF, exact: true },
      { href: '/admin/tools/import', label: 'Import', roles: STAFF, exact: true },
      { href: '/admin/tools/webhooks', label: 'Webhooks', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/assistant', label: 'Assistant', roles: STAFF, exact: true },
      { href: '/admin/tools/export', label: 'Export', roles: STAFF, exact: true },
      { href: '/admin/tools/cron', label: 'Scheduled Events', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/hooks', label: 'Hooks', roles: ['ADMIN'], exact: true },
      { href: '/admin/sites', label: 'Sites', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/site-health', label: 'Site Health', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/backup', label: 'Backup & Maintenance', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/export-personal-data', label: 'Export Personal Data', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/erase-personal-data', label: 'Erase Personal Data', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/privacy', label: 'Privacy', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/email', label: 'Email', roles: ['ADMIN'], exact: true },
      { href: '/admin/tools/recovery', label: 'Recovery', roles: ['ADMIN'], exact: true },
    ],
  },
  {
    kind: 'item',
    id: 'network',
    label: 'Network',
    icon: 'dashboard',
    href: '/admin/network',
    roles: ['ADMIN'],
    cap: 'manage_network',
    children: [
      { href: '/admin/network', label: 'Sites', roles: ['ADMIN'], cap: 'manage_network', exact: true },
      { href: '/admin/network#settings', label: 'Settings', roles: ['ADMIN'], cap: 'manage_network' },
      { href: '/admin/network#users', label: 'Users', roles: ['ADMIN'], cap: 'manage_network' },
    ],
  },
  {
    kind: 'item',
    id: 'settings',
    label: 'Settings',
    icon: 'settings',
    href: '/admin/settings',
    roles: ['ADMIN'],
    children: [
      { href: '/admin/settings', label: 'General', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/writing', label: 'Writing', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/reading', label: 'Reading', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/discussion', label: 'Discussion', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/media', label: 'Media', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/permalinks', label: 'Permalinks', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/seo', label: 'SEO', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/languages', label: 'Languages', roles: ['ADMIN'], exact: true },
      { href: '/admin/settings/privacy', label: 'Privacy', roles: ['ADMIN'], exact: true },
    ],
  },
];

function readFold() {
  return localStorage.getItem('op_menu_folded') === '1';
}

function subscribeFold(onStoreChange: () => void) {
  window.addEventListener('op-fold', onStoreChange);
  return () => window.removeEventListener('op-fold', onStoreChange);
}

function readNarrow() {
  return window.matchMedia('(max-width: 767px)').matches;
}

function subscribeNarrow(onStoreChange: () => void) {
  const media = window.matchMedia('(max-width: 767px)');
  media.addEventListener('change', onStoreChange);
  return () => media.removeEventListener('change', onStoreChange);
}

function readPrefersDark() {
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function subscribePrefersDark(onStoreChange: () => void) {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', onStoreChange);
  return () => media.removeEventListener('change', onStoreChange);
}

function Icon({ name }: { name: string }) {
  const glyph =
    {
      dashboard: 'dashboard',
      posts: 'admin-post',
      media: 'admin-media',
      pages: 'admin-page',
      comments: 'admin-comments',
      appearance: 'admin-appearance',
      plugins: 'admin-plugins',
      users: 'admin-users',
      settings: 'admin-settings',
      tools: 'admin-tools',
      collapse: 'arrow-left-alt2',
      plus: 'plus',
      external: 'external',
      update: 'update',
    }[name] ?? name;
  return <span className={`dashicons dashicons-${glyph}`} aria-hidden />;
}

function pathOf(href: string) {
  return href.split('#')[0];
}

function hashOf(href: string) {
  return href.split('#')[1] ?? '';
}

function linkActive(pathname: string, hash: string, link: MenuLink) {
  const path = pathOf(link.href);
  const fragment = hashOf(link.href);
  if (link.exclude?.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return false;
  }
  const onPath = pathname === path || (!link.exact && pathname.startsWith(`${path}/`));
  if (!onPath) return false;
  if (fragment) {
    if (hash === fragment) return true;
    return hash === '' && link.whenHashEmpty === true;
  }
  // A hash on this exact path belongs to a sibling item (Library vs Add Media).
  if (hash && pathname === path) return false;
  return true;
}

function allowed(user: User, roles: string[], cap?: string) {
  if (cap) {
    if (user.capabilities?.includes(cap)) return true;
    if (!user.capabilities && user.role === 'ADMIN' && cap === 'manage_network') return true;
    return false;
  }
  if (roles.includes(user.role)) return true;
  const builtin = ['ADMIN', 'EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'];
  if (builtin.includes(user.role)) return false;
  const caps = new Set(user.capabilities ?? []);
  if (roles.length >= 5) return caps.has('read');
  if (roles.includes('CONTRIBUTOR') && caps.has('edit_posts')) return true;
  if (roles.includes('AUTHOR') && !roles.includes('CONTRIBUTOR') && caps.has('upload_files')) return true;
  if (roles.includes('EDITOR') && !roles.includes('AUTHOR') && (caps.has('edit_pages') || caps.has('moderate_comments'))) return true;
  if (roles.length === 1 && roles[0] === 'ADMIN') {
    return caps.has('manage_options') || caps.has('activate_plugins') || caps.has('list_users') || caps.has('edit_theme_options');
  }
  return false;
}

function visibleMenu(user: User): MenuEntry[] {
  return MENU.flatMap((entry): MenuEntry[] => {
    if (entry.kind === 'separator') return [entry];
    if (!allowed(user, entry.roles, entry.kind === 'item' ? entry.cap : undefined)) return [];
    return [
      {
        ...entry,
        children: entry.children.filter((child) => allowed(user, child.roles, child.cap)),
      },
    ];
  }).filter((entry, index, list) => {
    if (entry.kind !== 'separator') return true;
    const prev = list[index - 1];
    const next = list[index + 1];
    return Boolean(prev && prev.kind !== 'separator' && next && next.kind !== 'separator');
  });
}

export function AdminShell({
  user,
  children,
}: {
  user: User;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [hash, setHash] = useState('');
  const folded = useSyncExternalStore(subscribeFold, readFold, () => false);
  const narrow = useSyncExternalStore(subscribeNarrow, readNarrow, () => false);
  const prefersDark = useSyncExternalStore(subscribePrefersDark, readPrefersDark, () => false);
  const [prefs, updatePrefs] = useUiPrefs();
  const { locale, setLocale, t } = useI18n();
  const adminTheme = resolveAdminTheme(prefs.theme.mode, prefersDark);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [pending, setPending] = useState<number | null>(null);
  const [pendingError, setPendingError] = useState(false);
  const [version, setVersion] = useState('');
  const [pluginPages, setPluginPages] = useState<{ pluginId: string; slug: string; menuTitle: string }[]>([]);
  const [pluginNotices, setPluginNotices] = useState<{ type: string; message: string }[]>([]);
  const routeKey = `${pathname}#${hash}`;
  const [seenRoute, setSeenRoute] = useState(routeKey);
  if (seenRoute !== routeKey) {
    setSeenRoute(routeKey);
    setMobileOpen(false);
  }

  useEffect(() => {
    const read = () => setHash(window.location.hash.replace('#', ''));
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, [pathname]);

  useEffect(() => {
    if (user.role === 'ADMIN' || user.role === 'EDITOR') {
      fetchPendingCommentCount()
        .then((count) => {
          setPending(count);
          setPendingError(false);
        })
        .catch((err) => {
          console.error('Could not load the pending comment count', err);
          setPending(null);
          setPendingError(true);
        });
    }
    if (user.role === 'ADMIN' || user.capabilities?.includes('activate_plugins')) {
      api<{ menus: { pluginId: string; slug: string; menuTitle: string }[]; notices?: { type: string; message: string }[] }>('/plugins/registry')
        .then((registry) => {
          setPluginPages(registry.menus);
          setPluginNotices(registry.notices ?? []);
        })
        .catch((err) => {
          console.error('Could not load the plugin registry', err);
          setPluginPages([]);
        });
    }
  }, [pathname, user.role, user.capabilities]);

  useEffect(() => {
    api<{ version?: string }>('/health')
      .then((health) => setVersion(health.version ?? ''))
      .catch((err) => console.error('Could not load the OpenPress version', err));
  }, []);

  const menu = visibleMenu(user).map((entry) => {
    if (entry.kind !== 'item' || entry.id !== 'plugins' || pluginPages.length === 0) return entry;
    return {
      ...entry,
      children: [
        ...entry.children,
        ...pluginPages.map((page) => ({
          href: `/admin/plugin/${encodeURIComponent(page.pluginId)}/${encodeURIComponent(page.slug)}`,
          label: page.menuTitle,
          roles: ['ADMIN'] as Role[],
          exact: true,
        })),
      ],
    };
  });
  function selectHash(next: string) {
    setHash(next);
    // Same-page hash links do not always emit hashchange. Taxonomy and media
    // listen for this so Categories, Tags, and Add Media scroll into place.
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('op-admin-hash', { detail: next }));
    }, 0);
  }

  function toggleFold() {
    localStorage.setItem('op_menu_folded', folded ? '0' : '1');
    window.dispatchEvent(new Event('op-fold'));
  }

  return (
    <div
      className="op-admin min-h-screen"
      data-admin-theme={adminTheme}
      data-admin-scheme={prefs.theme.scheme}
    >
      <AdminBar
        user={user}
        context="admin"
        menuOpen={mobileOpen}
        onToggleMenu={() => setMobileOpen((open) => !open)}
      />

      {mobileOpen ? (
        <button
          type="button"
          aria-label="Close menu"
          className="fixed inset-0 top-8 z-20 bg-black/40 md:hidden"
          onClick={() => setMobileOpen(false)}
        />
      ) : null}

      <aside
        className={cn(
          'op-admin-menu fixed bottom-0 left-0 top-8 z-30 flex w-40 flex-col text-white transition-[width,transform] duration-150',
          folded ? 'md:w-9' : 'md:w-40',
          mobileOpen ? 'max-md:translate-x-0' : 'max-md:-translate-x-full',
        )}
      >
        <nav className="op-menu min-h-0 flex-1 overflow-y-auto overflow-x-hidden" aria-label="Main">
          <ul>
            {menu.map((entry, index) =>
              entry.kind === 'separator' ? (
                <li key={`sep-${index}`} className="my-1 border-t border-white/10" role="separator" />
              ) : (
                <MenuBranch
                  key={entry.id}
                  entry={entry}
                  pathname={pathname}
                  hash={hash}
                  iconOnly={folded && !narrow}
                  inlineSubmenus={narrow || !folded}
                  allowFly={!narrow}
                  pending={pending}
                  pendingError={pendingError}
                  onHash={selectHash}
                />
              ),
            )}
          </ul>
        </nav>
        <div className={cn('op-theme-controls', folded && !narrow && 'is-folded')}>
          <button
            type="button"
            aria-label={`Admin theme: ${prefs.theme.mode}. Activate to switch to ${nextThemeMode(prefs.theme.mode)}.`}
            title="Admin theme (system / light / dark)"
            onClick={() =>
              updatePrefs({ theme: { ...prefs.theme, mode: nextThemeMode(prefs.theme.mode) } })
            }
          >
            {folded && !narrow
              ? adminTheme === 'dark'
                ? '☾'
                : '☀'
              : `Theme: ${prefs.theme.mode[0].toUpperCase()}${prefs.theme.mode.slice(1)}`}
          </button>
          {folded && !narrow ? null : (
            <select
              aria-label="Admin colour scheme"
              value={prefs.theme.scheme}
              onChange={(event) =>
                updatePrefs({
                  theme: { ...prefs.theme, scheme: event.target.value as AdminScheme },
                })
              }
            >
              {ADMIN_SCHEMES.map((scheme) => (
                <option key={scheme.id} value={scheme.id}>
                  {scheme.label}
                </option>
              ))}
            </select>
          )}
        </div>
        <button
          type="button"
          onClick={toggleFold}
          className="hidden h-9 items-center border-t border-white/10 text-left text-[13px] text-[#bcbcbc] hover:bg-[#3858e9] hover:text-white md:flex"
        >
          <span className={cn('grid w-9 shrink-0 place-items-center', !folded && '[&_svg]:rotate-0', folded && '[&_svg]:rotate-180')}>
            <Icon name="collapse" />
          </span>
          <span className={cn(folded && 'sr-only')}>{folded ? 'Expand menu' : 'Collapse menu'}</span>
        </button>
      </aside>

      <div className={cn('flex min-h-screen flex-col pt-8', folded ? 'md:pl-9' : 'md:pl-40')}>
        <div className="op-screen flex-1 px-5 py-2">
          {pluginNotices.map((notice) => (
            <p key={`${notice.type}-${notice.message}`} className="op-notice" role="status">
              {notice.message}
            </p>
          ))}
          {children}
        </div>
        <footer className="mt-8 flex items-center justify-between px-5 py-4 text-[13px] opacity-80">
          <span>Thank you for creating with OpenPress.</span>
          <label className="flex items-center gap-2">
            {t('common.language')}
            <select
              aria-label={t('common.language')}
              value={locale}
              onChange={(e) => setLocale(e.target.value)}
              className="rounded border border-[#c3c4c7] bg-transparent px-1 py-0.5 text-[13px]"
            >
              {ADMIN_LOCALES.map((item) => (
                <option key={item.code} value={item.code}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <span>{version ? `Version ${version}` : 'OpenPress'}</span>
        </footer>
      </div>
    </div>
  );
}

function MenuBranch({
  entry,
  pathname,
  hash,
  iconOnly,
  inlineSubmenus,
  allowFly,
  pending,
  pendingError,
  onHash,
}: {
  entry: Extract<MenuEntry, { kind: 'item' }>;
  pathname: string;
  hash: string;
  iconOnly: boolean;
  inlineSubmenus: boolean;
  allowFly: boolean;
  pending: number | null;
  pendingError: boolean;
  onHash: (hash: string) => void;
}) {
  const { tLabel } = useI18n();
  const rowRef = useRef<HTMLLIElement>(null);
  const [fly, setFly] = useState<{ top: number; left: number } | null>(null);
  const sectionOn = entry.children.some((child) => linkActive(pathname, hash, child));
  const inline = inlineSubmenus && sectionOn;

  function openFly() {
    if (inline || !allowFly) return;
    const rect = rowRef.current?.getBoundingClientRect();
    if (!rect) return;
    setFly({ top: rect.top, left: rect.right - 1 });
  }

  return (
    <li ref={rowRef} className="relative" onMouseEnter={openFly} onMouseLeave={() => setFly(null)}>
      <Link
        href={entry.href}
        title={iconOnly ? tLabel(entry.label) : undefined}
        onClick={() => onHash(hashOf(entry.href))}
        className={cn(
          'flex h-[34px] items-center text-[13px] text-white no-underline hover:bg-[#3858e9] hover:text-white',
          sectionOn && 'is-current bg-[#3858e9]',
        )}
      >
        <span className="grid w-9 shrink-0 place-items-center">
          <Icon name={entry.icon} />
        </span>
        <span className={cn('min-w-0 flex-1 truncate pr-2', iconOnly && 'sr-only')}>
          {tLabel(entry.label)}
        </span>
        {entry.id === 'comments' && (pendingError || (pending !== null && pending > 0)) ? (
          <span
            title={pendingError ? 'Comments in moderation: unknown' : undefined}
            className={cn(
              'mr-2 rounded-full bg-[#d63638] px-1.5 text-[10px] leading-4 text-white',
              iconOnly && 'absolute right-0.5 top-0.5 mr-0 px-1',
            )}
          >
            {pendingError ? '—' : pending}
          </span>
        ) : null}
      </Link>
      {inline ? (
        <Submenu entry={entry} pathname={pathname} hash={hash} onHash={onHash} />
      ) : fly ? (
        <div className="op-submenu fixed z-50 min-w-40 py-1 shadow-lg" style={{ top: fly.top, left: fly.left }}>
          <Link href={entry.href} className="block px-3 py-1.5 text-[13px] font-semibold text-white no-underline">
            {tLabel(entry.label)}
          </Link>
          <Submenu entry={entry} pathname={pathname} hash={hash} onHash={onHash} />
        </div>
      ) : null}
    </li>
  );
}

function Submenu({
  entry,
  pathname,
  hash,
  onHash,
}: {
  entry: Extract<MenuEntry, { kind: 'item' }>;
  pathname: string;
  hash: string;
  onHash: (hash: string) => void;
}) {
  const { tLabel } = useI18n();
  return (
    <ul className="op-submenu py-1">
      {entry.children.map((child) => {
        const on = linkActive(pathname, hash, child);
        return (
          <li key={child.href}>
            <Link
              href={child.href}
              onClick={() => onHash(hashOf(child.href))}
              className={cn(
                'block text-[13px] no-underline',
                on ? 'is-current text-white' : 'text-[#bcbcbc] hover:text-[#7b90ff]',
              )}
            >
              {tLabel(child.label)}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
