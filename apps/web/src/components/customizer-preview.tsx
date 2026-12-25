'use client';

import { useEffect } from 'react';
import { safeCss } from '@/lib/safe-html';
import {
  designCss,
  sanitizeThemeColor,
  sanitizeThemeFont,
  themeFontStack,
  type ThemeDesign,
} from '@openpress/shared';

export const CUSTOMIZER_PREVIEW = 'openpress-customizer-preview';

export type CustomizerPreviewMessage = {
  type: typeof CUSTOMIZER_PREVIEW;
  accent?: string;
  background?: string;
  font?: string;
  additionalCss?: string;
  siteTitle?: string;
  siteDescription?: string;
  /** Resolved design (theme + variation + overrides) for live preview. */
  design?: ThemeDesign;
  /** Prebuilt @font-face rules for uploaded fonts. */
  fontFaceCss?: string;
};

function applyPreview(data: CustomizerPreviewMessage) {
  const accent = sanitizeThemeColor(data.accent);
  const background = sanitizeThemeColor(data.background);
  const font = sanitizeThemeFont(data.font);
  const css = [
    // Only well-formed @font-face rules may ride the preview message.
    typeof data.fontFaceCss === 'string'
      ? data.fontFaceCss
          .slice(0, 20000)
          .split('\n')
          .filter((rule) => /^@font-face \{[^}<>]*\}$/.test(rule.trim()))
          .join('\n')
      : '',
    data.design ? designCss(data.design) : '',
    accent ? `:root { --op-accent: ${accent}; }` : '',
    background ? `:root { --op-background: ${background}; } body, .op-site { background: ${background}; }` : '',
    font ? `:root { --op-font: ${themeFontStack(font)}; } body, .op-site { font-family: ${themeFontStack(font)}; }` : '',
    safeCss(data.additionalCss),
  ]
    .filter(Boolean)
    .join('\n');
  let tag = document.getElementById('op-customizer-preview');
  if (!tag) {
    tag = document.createElement('style');
    tag.id = 'op-customizer-preview';
  }
  tag.textContent = css;
  document.head.appendChild(tag);
  if (typeof data.siteTitle === 'string' && data.siteTitle.trim()) {
    document.title = data.siteTitle;
    document.querySelectorAll('[data-op-site-title]').forEach((node) => {
      node.textContent = data.siteTitle ?? '';
    });
  }
  if (typeof data.siteDescription === 'string') {
    document.querySelectorAll('[data-op-site-tagline]').forEach((node) => {
      node.textContent = data.siteDescription ?? '';
    });
  }
}

export function CustomizerPreviewListener() {
  useEffect(() => {
    if (window.parent === window) return;
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      const data = event.data as CustomizerPreviewMessage | undefined;
      if (!data || data.type !== CUSTOMIZER_PREVIEW) return;
      applyPreview(data);
    }
    window.addEventListener('message', onMessage);
    window.parent.postMessage({ type: 'openpress-customizer-ready' }, window.location.origin);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  return null;
}
