import type { Metadata, Viewport } from 'next';
import './globals.css';
import { getDesign, getSettings } from '@/lib/api';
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
        ...(typeof settings.siteIcon === 'string' && settings.siteIcon
          ? [{ url: settings.siteIcon }]
          : []),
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

/** PWA/browser-chrome colour from the customizer accent (manifest.ts matches). */
export async function generateViewport(): Promise<Viewport> {
  const settings = await getSettings();
  const mods = (settings.themeMods ?? {}) as { accent?: string };
  return { themeColor: sanitizeThemeColor(mods.accent) ?? '#4f46e5' };
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [settings, design] = await Promise.all([getSettings(), getDesign()]);
  const locale = String(settings.siteLanguage ?? 'en');
  const mods = (settings.themeMods ?? {}) as { accent?: string; background?: string; font?: string };
  const accent = sanitizeThemeColor(mods.accent);
  const background = sanitizeThemeColor(mods.background);
  const font = sanitizeThemeFont(mods.font);
  const backgroundImage =
    typeof settings.backgroundImage === 'string' && /^\/(?!\/)|^https?:\/\//.test(settings.backgroundImage)
      ? settings.backgroundImage.replace(/["'()\\\s]/g, '')
      : '';
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
  // Design system first (variables, elements, block defaults, @font-face
  // for uploaded fonts); customizer mods below still win over it.
  const designCss = design?.css
    ? design.css.replaceAll('url("/api/fonts/', `url("${apiUrl}/api/fonts/`)
    : '';
  const css = [
    designCss,
    accent ? `:root { --op-accent: ${accent}; }` : '',
    background ? `:root { --op-background: ${background}; } body, .op-site { background: ${background}; }` : '',
    backgroundImage
      ? `body, .op-site { background-image: url("${backgroundImage}"); background-size: cover; background-attachment: fixed; }`
      : '',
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
