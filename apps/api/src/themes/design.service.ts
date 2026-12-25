import { Injectable } from '@nestjs/common';
import { SettingsService } from '../settings/settings.service';
import { InstalledThemesService } from '../extensions/themes.service';
import {
  designCss,
  designFromTokens,
  mergeThemeDesign,
  resolveDesign,
  sanitizeGlobalStyles,
  type GlobalStyles,
  type StyleVariation,
  type ThemeDesign,
} from './design';
import { FontsService, fontFaceCss, type FontRow } from './fonts.service';

export interface ResolvedDesign {
  themeId: string;
  design: ThemeDesign;
  variation: StyleVariation | null;
  variations: StyleVariation[];
  globalStyles: GlobalStyles;
  /** Theme design before variation/overrides, for client-side preview resolution. */
  themeDesign: ThemeDesign;
  fonts: (FontRow & { url: string })[];
  /** @font-face + design variables/element/block rules, ready for <style>. */
  css: string;
}

/**
 * Resolves the effective design system for the active theme:
 * legacy tokens -> theme `design` -> selected style variation ->
 * owner global-styles overrides. Uploaded fonts join typography presets
 * so the editor/customizer can assign them like theme families.
 */
@Injectable()
export class DesignService {
  constructor(
    private settings: SettingsService,
    private themes: InstalledThemesService,
    private fonts: FontsService,
  ) {}

  async resolved(): Promise<ResolvedDesign> {
    const all = await this.settings.getAll();
    const themeId = typeof all.activeTheme === 'string' ? all.activeTheme : 'default';
    let themeDesign: ThemeDesign = {};
    let variations: unknown = [];
    let tokens: Record<string, string> | undefined;
    if (themeId !== 'default') {
      try {
        const manifest = this.themes.resolved(themeId) as unknown as Record<string, unknown>;
        themeDesign = (manifest.design as ThemeDesign) ?? {};
        variations = manifest.variations ?? [];
        tokens = manifest.tokens as Record<string, string> | undefined;
      } catch {
        // Broken/missing theme: fall back to tokens-only design below.
      }
    }
    const base = mergeThemeDesign(designFromTokens(tokens), themeDesign);
    const { design, variation, variations: cleanVariations } = resolveDesign(
      base,
      variations,
      all.globalStyles,
    );
    const fonts = await this.fonts.list();
    if (fonts.length) {
      const families = new Map(
        (design.typography?.fontFamilies ?? []).map((family) => [family.slug, family]),
      );
      for (const font of fonts) {
        if (!families.has(font.slug)) {
          families.set(font.slug, {
            slug: font.slug,
            name: font.family,
            stack: `"${font.family.replace(/["\\]/g, '')}", sans-serif`,
          });
        }
      }
      design.typography = {
        ...(design.typography ?? {}),
        fontFamilies: [...families.values()],
      };
    }
    // Style-variation legacy tokens (runtime-v1 themes): surface them as
    // variables + body colors so a variation visibly restyles token themes.
    const variationTokens = variation?.tokens ?? {};
    const tokenCss = Object.entries(variationTokens)
      .filter(([key, value]) => /^[a-zA-Z]{1,30}$/.test(key) && /^[#a-zA-Z0-9(),.\s%/-]{1,64}$/.test(value))
      .map(([key, value]) => `--op-token-${key.replace(/([A-Z])/g, '-$1').toLowerCase()}: ${value}`)
      .join('; ');
    const css = [
      fontFaceCss(fonts, (font) => `/api/fonts/${font.id}/file`),
      designCss(design),
      tokenCss ? `:root { ${tokenCss}; }` : '',
      variationTokens.background ? `body, .op-site { background: ${variationTokens.background}; }` : '',
      variationTokens.text ? `body, .op-site { color: ${variationTokens.text}; }` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return {
      themeId,
      design,
      variation,
      variations: cleanVariations,
      globalStyles: sanitizeGlobalStyles(all.globalStyles),
      themeDesign: base,
      fonts,
      css,
    };
  }
}
