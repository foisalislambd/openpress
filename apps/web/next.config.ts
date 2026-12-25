import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const monorepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
let apiOrigin = 'http://localhost:4000';
try {
  apiOrigin = new URL(apiUrl).origin;
} catch {
  // Keep the localhost default; a malformed API URL fails elsewhere first.
}

// Content-Security-Policy notes:
// - script-src keeps 'unsafe-inline': Next's inline bootstrap and plugin
//   chrome head tags need it today (nonce migration is the follow-up). Even
//   so, external script injection, objects, base-tag hijack and form-action
//   hijack are blocked.
// - frame-src allows the API origin (sandboxed plugin app/block-editor
//   frames), same-origin (customizer preview) and the two embed providers
//   the block renderer allowlists (YouTube nocookie, Vimeo player).
// - img/media allow https: because post content legitimately hotlinks
//   external media; data:/blob: cover uploads preview and inline images.
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' ${apiOrigin}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: https: ${apiOrigin}`,
  `media-src 'self' blob: https: ${apiOrigin}`,
  `font-src 'self' data: ${apiOrigin}`,
  `connect-src 'self' ${apiOrigin}`,
  `frame-src 'self' ${apiOrigin} https://www.youtube-nocookie.com https://player.vimeo.com`,
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

// HSTS is only meaningful (and only honoured) over HTTPS; enable it when the
// deployment declares an HTTPS site/API URL or opts in explicitly, so plain
// HTTP local/staging installs are not pinned to HTTPS they cannot serve.
const hstsEnabled =
  process.env.OPENPRESS_HSTS === '1' ||
  (process.env.NEXT_PUBLIC_SITE_URL ?? '').startsWith('https://') ||
  apiUrl.startsWith('https://');

const nextConfig: NextConfig = {
  turbopack: { root: monorepoRoot },
  outputFileTracingRoot: monorepoRoot,
  transpilePackages: ['@openpress/shared', '@openpress/theme-default'],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          { key: 'Content-Security-Policy', value: contentSecurityPolicy },
          ...(hstsEnabled
            ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
            : []),
        ],
      },
    ];
  },
  async rewrites() {
    const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
    return [
      { source: '/uploads/:path*', destination: `${api}/uploads/:path*` },
      { source: '/feed', destination: `${api}/api/feed` },
      { source: '/feed/:path*', destination: `${api}/api/feed/:path*` },
      { source: '/sitemap.xml', destination: `${api}/api/sitemap.xml` },
      { source: '/sitemaps/:path*', destination: `${api}/api/sitemaps/:path*` },
      { source: '/oembed', destination: `${api}/api/oembed` },
    ];
  },
};

export default nextConfig;
