import React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import vm from 'node:vm';
import type { ThemeDefinition } from '@openpress/shared';
import { codeThemesEnabled, themeSourceError } from './code-theme-policy';

// Loader for uploaded full-code React themes ("react-v1" engine).
// The API bundles the theme's JSX source into a single CommonJS file;
// here we evaluate it server-side, providing React from the host app.
// The vm context and the source denylist (code-theme-policy.ts) are
// defense-in-depth only, NOT a sandbox: theme code runs in this process
// and can reach the host runtime through React itself. That is why the
// loader is off unless OPENPRESS_CODE_THEMES=1 in every environment and
// an enabled code theme must be treated as trusted admin code.

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

const cache = new Map<string, ThemeDefinition>();
const CACHE_LIMIT = 8;

function requireShim(name: string) {
  if (name === 'react') return React;
  if (name === 'react/jsx-runtime') return JsxRuntime;
  throw new Error(
    `Theme tried to require "${name}". Only "react" is available to themes.`,
  );
}

export async function loadCodeTheme(
  id: string,
  version: string,
  updatedAt: number,
): Promise<ThemeDefinition | null> {
  // Gate before the cache too: disabling the flag must stop serving a
  // previously loaded code theme, not just stop loading new ones.
  if (!codeThemesEnabled()) return null;

  const cacheKey = `${id}@${version}:${updatedAt}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached;
  }

  try {
    const res = await fetch(`${API_URL}/api/themes/installed/${encodeURIComponent(id)}/bundle.js`, {
      // No data cache: the in-process cache is keyed by version+updatedAt,
      // so a cached fetch could pair a new key with the old bundle.
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const source = await res.text();
    if (themeSourceError(source)) {
      console.error(`Theme "${id}" was rejected by the code-theme policy`);
      return null;
    }

    const themeModule = { exports: {} as Record<string, unknown> };
    const sandbox = vm.createContext(
      {
        module: themeModule,
        exports: themeModule.exports,
        require: requireShim,
        console: { log() {}, info() {}, warn() {}, error() {} },
      },
      { codeGeneration: { strings: false, wasm: false } },
    );
    vm.runInContext(`"use strict";\n${source}`, sandbox, {
      timeout: 1000,
      filename: `openpress-theme-${id}.js`,
    });

    const exported =
      (themeModule.exports.default as Partial<ThemeDefinition>) ??
      (themeModule.exports as Partial<ThemeDefinition>);

    if (
      !exported?.Layout ||
      !exported.Home ||
      !exported.Post ||
      !exported.Page ||
      !exported.Archive
    ) {
      console.error(
        `Theme "${id}" must export Layout, Home, Post, Page and Archive components`,
      );
      return null;
    }

    const theme: ThemeDefinition = {
      manifest: {
        id,
        name: exported.manifest?.name ?? id,
        description: exported.manifest?.description ?? '',
        author: exported.manifest?.author ?? '',
        version,
      },
      Layout: exported.Layout,
      Home: exported.Home,
      Post: exported.Post,
      Page: exported.Page,
      Archive: exported.Archive,
    };
    // Bound the cache: evict oldest entries (Map keeps insertion order) and
    // drop superseded versions of the same theme so updates cannot leak.
    for (const key of [...cache.keys()]) {
      if (key.startsWith(`${id}@`) && key !== cacheKey) cache.delete(key);
    }
    cache.set(cacheKey, theme);
    while (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return theme;
  } catch (err) {
    console.error(`Failed to load code theme "${id}":`, err);
    return null;
  }
}
