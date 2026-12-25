import type { Metadata } from 'next';
import './globals.css';
import { getSettings } from '@/lib/api';
import { safeCss } from '@/lib/safe-html';
import { CustomizerPreviewListener } from '@/components/customizer-preview';
import { sanitizeThemeColor, sanitizeThemeFont, themeFontStack } from '@openpress/shared';

function isRtl(locale: string) {
  const base = locale.toLowerCase().split('-')[0];
  return base === 'ar' || base === 'he' || base === 'fa' || base === 'ur';
}

/** Absolute site origin for metadataBase, from settings or env, if valid. */
function siteOrigin(settings: Awaited<ReturnType<typeof getSettings>>): URL | undefined {
  const candidates = [
    settings.siteUrl,
    settings.homeUrl,
    process.env.NEXT_PUBLIC_SITE_URL,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const url = new URL(candidate.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') return url;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

export async function generateMetadata(): Promise<Metadata> {
  const settings = await getSettings();
  const metadataBase = siteOrigin(settings);
  return {
    // Resolves relative canonical/OG URLs emitted by public pages. No root
    // canonical here: it would be inherited by pages that set none.
    ...(metadataBase ? { metadataBase } : {}),
    title: { default: settings.siteTitle, template: `%s | ${settings.siteTitle}` },
    description: settings.siteDescription,
    openGraph: {
      siteName: settings.siteTitle,
      type: 'website',
      locale: String(settings.siteLanguage ?? 'en').replace('-', '_'),
    },
    icons: {
      icon: [
        { url: '/favicon.ico', sizes: 'any' },
        { url: '/favicon-16.png', type: 'image/png', sizes: '16x16' },
        { url: '/favicon.png', type: 'image/png', sizes: '32x32' },
        { url: '/icon.png', type: 'image/png', sizes: '192x192' },
        { url: '/openpress-icon-512.png', type: 'image/png', sizes: '512x512' },
        { url: '/openpress-icon.svg', type: 'image/svg+xml' },
      ],
      apple: [{ url: '/apple-touch-icon.png', sizes: '180x180' }],
    },
    alternates: { types: { 'application/rss+xml': '/feed' } },
  };
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const settings = await getSettings();
  const locale = String(settings.siteLanguage ?? 'en');
  const mods = (settings.themeMods ?? {}) as { accent?: string; background?: string; font?: string };
  const accent = sanitizeThemeColor(mods.accent);
  const background = sanitizeThemeColor(mods.background);
  const font = sanitizeThemeFont(mods.font);
  const css = [
    accent ? `:root { --op-accent: ${accent}; }` : '',
    background ? `:root { --op-background: ${background}; } body, .op-site { background: ${background}; }` : '',
    font ? `:root { --op-font: ${themeFontStack(font)}; } body, .op-site { font-family: ${themeFontStack(font)}; }` : '',
    safeCss(settings.additionalCss),
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <html lang={locale} dir={isRtl(locale) ? 'rtl' : 'ltr'}>
      <head>{css ? <style id="op-site-theme" dangerouslySetInnerHTML={{ __html: css }} /> : null}</head>
      <body className="antialiased">
        <CustomizerPreviewListener />
        {children}
      </body>
    </html>
  );
}
