import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Offline',
  robots: { index: false, follow: false },
};

// Service-worker offline fallback. Deliberately outside the (site) group
// and free of settings/theme fetches and external assets, so the precached
// copy renders even when the network and API are down. Inline styles keep
// it readable if the CSS chunk was never cached.
export default function OfflinePage() {
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '12px',
        padding: '24px',
        textAlign: 'center',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/openpress-icon-192.png" alt="" width={72} height={72} />
      <h1 style={{ fontSize: '28px', fontWeight: 800, margin: 0 }}>You are offline</h1>
      <p style={{ color: '#71717a', margin: 0, maxWidth: '420px' }}>
        This page could not be loaded without a connection. Pages you have
        already visited may still be available.
      </p>
      {/* Plain anchor on purpose: a full navigation retries the network,
          unlike client-side routing which needs JS chunks that may not be
          cached. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a href="/" style={{ color: '#4f46e5', fontWeight: 600 }}>
        Try the home page
      </a>
    </main>
  );
}
