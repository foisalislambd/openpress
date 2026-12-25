'use client';

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ADMIN_LOCALES, isRtlLocale, normalizeLocale, translateAdmin } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { useUiPrefs } from '@/components/admin/user-prefs';

/**
 * Admin i18n runtime (P10). Locale resolution: per-user pref
 * (`ui_prefs.locale`) -> site language -> en. Strings come from the
 * builtin shared catalog immediately, then the API catalog endpoint
 * (builtin + plugin/theme languages/*.json + DB strings) merges over it.
 * Coverage: shell/nav, dashboard, settings labels, P10 screens; other
 * screens fall back to their English source until keyed.
 */

const LABEL_KEYS: Record<string, string> = {
  Dashboard: 'nav.dashboard', Home: 'nav.home', Updates: 'nav.updates',
  Posts: 'nav.posts', 'All Posts': 'nav.allPosts', 'Add Post': 'nav.addPost',
  Categories: 'nav.categories', Tags: 'nav.tags', 'Post Types': 'nav.postTypes',
  Taxonomies: 'nav.taxonomies', 'Field Groups': 'nav.fieldGroups', Patterns: 'nav.patterns',
  Media: 'nav.media', Library: 'nav.library', 'Add Media File': 'nav.addMedia',
  Pages: 'nav.pages', 'All Pages': 'nav.allPages', 'Add Page': 'nav.addPage',
  Comments: 'nav.comments', 'All Comments': 'nav.allComments',
  Appearance: 'nav.appearance', Themes: 'nav.themes', Customize: 'nav.customize',
  'Site editor': 'nav.siteEditor', 'Global styles': 'nav.globalStyles', Widgets: 'nav.widgets',
  Menus: 'nav.menus', Plugins: 'nav.plugins', Users: 'nav.users', Profile: 'nav.profile',
  Tools: 'nav.tools', Settings: 'nav.settings', General: 'nav.general', Writing: 'nav.writing',
  Reading: 'nav.reading', Discussion: 'nav.discussion', Permalinks: 'nav.permalinks',
  Privacy: 'nav.privacy', Email: 'nav.email', Recovery: 'nav.recovery',
  'Site Health': 'nav.siteHealth', Backup: 'nav.backup', Import: 'nav.import', Export: 'nav.export',
  'Log Out': 'nav.logOut', 'View site': 'nav.viewSite', Search: 'nav.search',
};

interface I18nState {
  locale: string;
  dir: 'ltr' | 'rtl';
  /** Translate a catalog key, e.g. t('nav.posts'). */
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Translate a known English shell label; unknown labels pass through. */
  tLabel: (label: string) => string;
  setLocale: (locale: string) => void;
}

const I18nContext = createContext<I18nState>({
  locale: 'en',
  dir: 'ltr',
  t: (key) => translateAdmin('en', key),
  tLabel: (label) => label,
  setLocale: () => undefined,
});

export function useI18n() {
  return useContext(I18nContext);
}

export { ADMIN_LOCALES };

export function I18nProvider({
  siteLanguage,
  children,
}: {
  siteLanguage?: string;
  children: ReactNode;
}) {
  const [prefs, updatePrefs] = useUiPrefs();
  const locale = normalizeLocale(prefs.locale || siteLanguage || 'en');
  const [extra, setExtra] = useState<Record<string, string> | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ locale: string; messages: Record<string, string> }>(
      `/i18n/admin-catalog?locale=${encodeURIComponent(locale)}`,
    )
      .then((data) => {
        if (!cancelled) setExtra(data.messages);
      })
      .catch(() => {
        if (!cancelled) setExtra(null);
      });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = isRtlLocale(locale) ? 'rtl' : 'ltr';
  }, [locale]);

  const value = useMemo<I18nState>(
    () => ({
      locale,
      dir: isRtlLocale(locale) ? 'rtl' : 'ltr',
      t: (key, vars) => translateAdmin(locale, key, extra, vars),
      tLabel: (label) => {
        const key = LABEL_KEYS[label];
        return key ? translateAdmin(locale, key, extra) : label;
      },
      setLocale: (next) => updatePrefs({ locale: normalizeLocale(next) }),
    }),
    [locale, extra, updatePrefs],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
