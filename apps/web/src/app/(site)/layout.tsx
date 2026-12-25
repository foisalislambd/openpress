import { FrontAdminBar } from '@/components/admin/admin-bar';
import { getPluginChrome, getPublicPages, getSettings } from '@/lib/api';
import { resolveThemeFor } from '@/lib/themes';
import { jsonForScript } from '@/lib/safe-html';
import { speculationRules } from './archive-helpers';
import { PwaRegister } from './pwa-register';
import { CookieConsent } from '@/components/cookie-consent';

export default async function SiteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [settings, pages, pluginChrome] = await Promise.all([
    getSettings(),
    getPublicPages(),
    getPluginChrome(),
  ]);
  const theme = await resolveThemeFor(settings);
  const { Layout } = theme;
  return (
    <>
      {/* Public pages only (this layout wraps the (site) group, never
          /admin): prefetch same-origin links, excluding admin/API/logout. */}
      <script
        type="speculationrules"
        dangerouslySetInnerHTML={{ __html: jsonForScript(speculationRules()) }}
      />
      <PwaRegister />
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-indigo-700 focus:shadow focus:outline focus:outline-2 focus:outline-indigo-600 dark:focus:bg-zinc-900 dark:focus:text-indigo-300"
      >
        Skip to content
      </a>
      <FrontAdminBar />
      {/* .op-site wrapper: customizer background/font rules target it, and
          code themes are not required to render it themselves. */}
      <div className="op-site">
      <Layout settings={{ ...settings, pluginChrome }} pages={pages.items}>
        {/* Theme layouts render their own <main> without an id, so the skip
            link targets this wrapper around the page content, which lands
            inside every theme's main area. */}
        <div id="main-content" tabIndex={-1} className="outline-none">
          {children}
        </div>
      </Layout>
      </div>
      {settings.cookieConsentEnabled === true ? (
        <CookieConsent text={String(settings.cookieConsentText ?? '')} />
      ) : null}
    </>
  );
}
