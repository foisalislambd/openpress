import type { ThemeDefinition } from '@openpress/shared';
import defaultTheme from '@openpress/theme-default';
import { buildRuntimeTheme, RuntimeThemeManifest } from './runtime-theme';
import { loadCodeTheme } from './code-theme';
import { buildTemplateTheme } from './template-theme';
import {
  applyTemplateOverrides,
  fetchTemplateOverrides,
  previewThemeId,
} from './site-editor-theme';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

// Built-in theme registry: only default ships in the repo.
// All other themes are uploaded via Admin → Themes (zip).
const builtInThemes: Record<string, ThemeDefinition> = {
  [defaultTheme.manifest.id]: defaultTheme,
};

export async function resolveTheme(id: string): Promise<ThemeDefinition> {
  if (builtInThemes[id]) {
    return applyTemplateOverrides(builtInThemes[id], await fetchTemplateOverrides(id));
  }
  try {
    const res = await fetch(`${API_URL}/api/themes/installed/${encodeURIComponent(id)}`, {
      // No data cache: theme activation/update must take effect on the
      // next load (settings already point at the new theme by then).
      cache: 'no-store',
    });
    if (res.ok) {
      const manifest = (await res.json()) as Omit<
        RuntimeThemeManifest,
        'engine'
      > & {
        engine: 'runtime-v1' | 'react-v1' | 'template-v1';
        templates?: string[];
        updatedAt: number;
      };
      if (manifest.engine === 'template-v1') {
        // Override HTML is served by the template endpoint itself.
        return buildTemplateTheme(manifest);
      }
      if (manifest.engine === 'react-v1') {
        const theme = await loadCodeTheme(
          manifest.id,
          manifest.version,
          manifest.updatedAt,
        );
        if (theme) {
          return applyTemplateOverrides(theme, await fetchTemplateOverrides(manifest.id));
        }
      } else {
        return applyTemplateOverrides(
          buildRuntimeTheme(manifest as RuntimeThemeManifest),
          await fetchTemplateOverrides(manifest.id),
        );
      }
    }
  } catch (err) {
    console.error(`Failed to resolve theme "${id}"; using the default theme.`, err);
  }
  return defaultTheme;
}

export function listBuiltInThemes() {
  return Object.values(builtInThemes).map((t) => ({
    ...t.manifest,
    builtIn: true,
  }));
}

/**
 * Theme for a public render: an admin's verified ?theme= preview wins
 * over the active theme; everyone else gets the active theme. The
 * preview header is set by middleware only after the API confirms the
 * session may edit themes, so visitors cannot preview inactive themes.
 */
export async function resolveThemeFor(settings: { activeTheme: string }): Promise<ThemeDefinition> {
  const preview = await previewThemeId();
  return resolveTheme(preview || settings.activeTheme);
}
