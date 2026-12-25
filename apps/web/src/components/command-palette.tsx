'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, clearTokens } from '@/lib/client-api';
import { commandMatches } from './gutenberg/editor-helpers';

interface Command {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  run: () => void;
}

/** Static admin screens (mirrors the admin menu routes). */
const SCREENS: { label: string; href: string; keywords?: string }[] = [
  { label: 'Dashboard', href: '/admin', keywords: 'home' },
  { label: 'Updates', href: '/admin/updates' },
  { label: 'All Posts', href: '/admin/posts', keywords: 'articles blog' },
  { label: 'Categories', href: '/admin/posts/categories', keywords: 'taxonomy' },
  { label: 'Tags', href: '/admin/posts/tags', keywords: 'taxonomy' },
  { label: 'Post Types', href: '/admin/posts/types' },
  { label: 'Taxonomies', href: '/admin/posts/taxonomies' },
  { label: 'Field Groups', href: '/admin/posts/fields' },
  { label: 'Patterns', href: '/admin/posts/patterns', keywords: 'reusable blocks' },
  { label: 'Media Library', href: '/admin/media', keywords: 'images uploads files' },
  { label: 'Add Media File', href: '/admin/media/new', keywords: 'upload' },
  { label: 'All Pages', href: '/admin/pages' },
  { label: 'Comments', href: '/admin/comments' },
  { label: 'Themes', href: '/admin/themes', keywords: 'appearance' },
  { label: 'Customize', href: '/admin/appearance/customize', keywords: 'appearance customizer' },
  { label: 'Widgets', href: '/admin/appearance/widgets', keywords: 'appearance' },
  { label: 'Menus', href: '/admin/appearance/menus', keywords: 'appearance navigation' },
  { label: 'Theme File Editor', href: '/admin/appearance/theme-editor', keywords: 'appearance code' },
  { label: 'Installed Plugins', href: '/admin/plugins', keywords: 'extensions' },
  { label: 'Add Plugin', href: '/admin/plugins/new', keywords: 'extensions install' },
  { label: 'Plugin File Editor', href: '/admin/plugins/editor', keywords: 'extensions code' },
  { label: 'All Users', href: '/admin/users', keywords: 'people accounts' },
  { label: 'Add User', href: '/admin/users/new', keywords: 'people accounts' },
  { label: 'Roles', href: '/admin/users/roles', keywords: 'users permissions capabilities' },
  { label: 'Profile', href: '/admin/profile', keywords: 'account password' },
  { label: 'Tools', href: '/admin/tools' },
  { label: 'Import', href: '/admin/tools/import', keywords: 'tools' },
  { label: 'Export', href: '/admin/tools/export', keywords: 'tools backup download' },
  { label: 'Webhooks', href: '/admin/tools/webhooks', keywords: 'tools' },
  { label: 'Assistant', href: '/admin/tools/assistant', keywords: 'tools ai' },
  { label: 'Scheduled Events', href: '/admin/tools/cron', keywords: 'tools cron' },
  { label: 'Hooks', href: '/admin/tools/hooks', keywords: 'tools actions filters' },
  { label: 'Site Health', href: '/admin/tools/site-health', keywords: 'tools status' },
  { label: 'Backup & Maintenance', href: '/admin/tools/backup', keywords: 'tools restore' },
  { label: 'Sites', href: '/admin/sites', keywords: 'network multisite' },
  { label: 'Network', href: '/admin/network', keywords: 'multisite' },
  { label: 'General Settings', href: '/admin/settings', keywords: 'options title' },
  { label: 'Writing Settings', href: '/admin/settings/writing', keywords: 'options' },
  { label: 'Reading Settings', href: '/admin/settings/reading', keywords: 'options homepage' },
  { label: 'Discussion Settings', href: '/admin/settings/discussion', keywords: 'options comments' },
  { label: 'Media Settings', href: '/admin/settings/media', keywords: 'options images sizes' },
  { label: 'Permalink Settings', href: '/admin/settings/permalinks', keywords: 'options urls slugs' },
  { label: 'SEO Settings', href: '/admin/settings/seo', keywords: 'options search' },
  { label: 'Language Settings', href: '/admin/settings/languages', keywords: 'options locale i18n' },
  { label: 'Privacy Settings', href: '/admin/settings/privacy', keywords: 'options policy' },
];

interface ContentHit {
  id: string;
  title: string;
  type: string;
  status?: string;
}

/**
 * Ctrl/Cmd+K command palette for the admin (including the block editor,
 * which lives under /admin): jump to screens, search posts/pages through
 * the content list API (`GET /content?search=…`), and run quick actions.
 */
export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [hitState, setHitState] = useState<{ query: string; hits: ContentHit[] }>({ query: '', hits: [] });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((value) => !value);
        setQuery('');
        setActive(0);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // Debounced content search; screens/actions filter locally.
  useEffect(() => {
    const needle = query.trim();
    if (!open || needle.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api<{ items?: ContentHit[] }>(`/content?search=${encodeURIComponent(needle)}&perPage=8`)
        .then((data) => {
          if (!cancelled) setHitState({ query: needle, hits: Array.isArray(data.items) ? data.items : [] });
        })
        .catch((err: unknown) => {
          console.error('Command palette content search failed', err);
          if (!cancelled) setHitState({ query: needle, hits: [] });
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  const commands = useMemo<Command[]>(() => {
    const go = (href: string) => () => router.push(href);
    const actions: Command[] = [
      { id: 'action:new-post', label: 'New post', hint: 'Action', keywords: 'add create write article', run: go('/admin/posts/new') },
      { id: 'action:new-page', label: 'New page', hint: 'Action', keywords: 'add create', run: go('/admin/pages/new') },
      { id: 'action:media', label: 'Upload media', hint: 'Action', keywords: 'add image file', run: go('/admin/media/new') },
      { id: 'action:settings', label: 'Settings', hint: 'Action', keywords: 'options general', run: go('/admin/settings') },
      {
        id: 'action:view-site',
        label: 'View site',
        hint: 'Action',
        keywords: 'visit homepage frontend open',
        run: () => window.open('/', '_blank', 'noopener'),
      },
      {
        id: 'action:logout',
        label: 'Log out',
        hint: 'Action',
        keywords: 'sign out exit',
        run: () => {
          void clearTokens().then(() => router.replace('/admin/login'));
        },
      },
    ];
    const screens: Command[] = SCREENS.map((screen) => ({
      id: `screen:${screen.href}`,
      label: screen.label,
      hint: 'Screen',
      keywords: screen.keywords ?? '',
      run: go(screen.href),
    }));
    const hits = hitState.query === query.trim() ? hitState.hits : [];
    const content: Command[] = hits.map((hit) => ({
      id: `content:${hit.id}`,
      label: hit.title || '(no title)',
      hint: hit.type === 'PAGE' ? 'Page' : 'Post',
      keywords: '',
      run: go(hit.type === 'PAGE' ? `/admin/pages/${hit.id}` : `/admin/posts/${hit.id}`),
    }));
    const local = [...actions, ...screens].filter((command) => commandMatches(command.label, command.keywords, query));
    // Content hits already matched server-side; keep them after local matches.
    return [...local, ...content].slice(0, 30);
  }, [hitState, query, router]);

  const activeIndex = Math.min(active, Math.max(0, commands.length - 1));

  if (!open) return null;

  function choose(command: Command | undefined) {
    if (!command) return;
    setOpen(false);
    command.run();
  }

  return (
    <div
      className="op-cmdk-backdrop"
      onClick={() => setOpen(false)}
      style={{
        position: 'fixed', inset: 0, zIndex: 100000, background: 'rgba(0,0,0,.45)',
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: '12vh',
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(event) => event.stopPropagation()}
        style={{
          width: 'min(560px, calc(100vw - 32px))', background: '#fff', color: '#1d2327',
          border: '1px solid #c3c4c7', borderRadius: 6, boxShadow: '0 12px 40px rgba(0,0,0,.3)', overflow: 'hidden',
        }}
      >
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="op-cmdk-list"
          aria-activedescendant={commands[activeIndex] ? `op-cmdk-${activeIndex}` : undefined}
          aria-label="Search screens, posts and actions"
          placeholder="Search screens, posts, pages, actions…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setOpen(false);
            } else if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActive((value) => Math.min(value + 1, commands.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((value) => Math.max(value - 1, 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              choose(commands[activeIndex]);
            }
          }}
          style={{ width: '100%', padding: '12px 14px', border: 0, borderBottom: '1px solid #dcdcde', fontSize: 15, outline: 'none' }}
        />
        <ul
          id="op-cmdk-list"
          ref={listRef}
          role="listbox"
          aria-label="Commands"
          style={{ listStyle: 'none', margin: 0, padding: 6, maxHeight: '50vh', overflowY: 'auto' }}
        >
          {commands.map((command, index) => (
            <li
              key={command.id}
              id={`op-cmdk-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(command)}
              style={{
                display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 10px',
                borderRadius: 4, cursor: 'pointer', fontSize: 14,
                background: index === activeIndex ? '#2271b1' : 'transparent',
                color: index === activeIndex ? '#fff' : '#1d2327',
              }}
            >
              <span>{command.label}</span>
              <span style={{ opacity: 0.75, fontSize: 12 }}>{command.hint}</span>
            </li>
          ))}
          {commands.length === 0 ? (
            <li style={{ padding: '8px 10px', fontSize: 14, color: '#646970' }}>No matches.</li>
          ) : null}
        </ul>
      </div>
    </div>
  );
}
