'use client';

import { useEffect } from 'react';

/**
 * Registers the public-site service worker (offline fallback + static asset
 * cache). Production only: a dev service worker serves stale chunks and
 * makes HMR debugging miserable. The worker itself never caches /admin or
 * /api (see public/sw.js).
 */
export function PwaRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return;
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
      console.error('Service worker registration failed.', err);
    });
  }, []);
  return null;
}
