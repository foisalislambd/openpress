import type { MetadataRoute } from 'next';
import { sanitizeThemeColor } from '@openpress/shared';
import { getSettings } from '@/lib/api';

// PWA manifest from site settings. Next serves this at
// /manifest.webmanifest and links it from every page automatically.
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const settings = await getSettings();
  const mods = (settings.themeMods ?? {}) as { accent?: string; background?: string };
  const themeColor = sanitizeThemeColor(mods.accent) ?? '#4f46e5';
  const backgroundColor = sanitizeThemeColor(mods.background) ?? '#ffffff';
  const siteIcon =
    typeof settings.siteIcon === 'string' && settings.siteIcon ? settings.siteIcon : null;
  return {
    name: settings.siteTitle,
    short_name: settings.siteTitle.slice(0, 24),
    description: settings.siteDescription || undefined,
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: backgroundColor,
    theme_color: themeColor,
    icons: [
      ...(siteIcon ? [{ src: siteIcon, sizes: 'any' as const, purpose: 'any' as const }] : []),
      { src: '/openpress-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/openpress-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/openpress-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
  };
}
