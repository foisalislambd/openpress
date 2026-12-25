import { Injectable, Optional } from '@nestjs/common';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { SettingsService } from '../settings/settings.service';
import { InstalledThemesService } from '../extensions/themes.service';
import {
  designCss,
  designFromTokens,
  mergeThemeDesign,
  resolveDesign,
  sanitizeGlobalStyles,
  sanitizeThemeDesign,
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
  private readonly hooks: HooksService;

  constructor(
    private settings: SettingsService,
    private themes: InstalledThemesService,
    private fonts: FontsService,
    @Optional() hooks?: HooksService,
  ) {
    this.hooks = hooks ?? NOOP_HOOKS;
  }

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
    // after_setup_theme equivalent: the active theme is set up for this
    // render. Emitted here (active-theme resolution), not from the sync
    // manifest read, so admin/preview reads of inactive themes stay quiet.
    await this.hooks.doAction('theme.setup', { themeId });
    // wp_theme_json_data_theme / wp_theme_json_data_user equivalents.
    // Filter results are re-sanitized with the design allowlists before
    // they can reach CSS; a non-object result falls back to core data.
    const rawBase = sanitizeThemeDesign(mergeThemeDesign(designFromTokens(tokens), themeDesign));
    const filteredBase = await this.hooks.applyFilters('design.theme_data', rawBase, { themeId });
    const base =
      filteredBase && typeof filteredBase === 'object' && !Array.isArray(filteredBase)
        ? sanitizeThemeDesign(filteredBase)
        : rawBase;
    const rawGlobalStyles = sanitizeGlobalStyles(all.globalStyles);
    const filteredGlobalStyles = await this.hooks.applyFilters(
      'design.user_data',
      rawGlobalStyles,
      { themeId },
    );
    const globalStyles =
      filteredGlobalStyles &&
      typeof filteredGlobalStyles === 'object' &&
      !Array.isArray(filteredGlobalStyles)
        ? sanitizeGlobalStyles(filteredGlobalStyles)
        : rawGlobalStyles;
    const { design, variation, variations: cleanVariations } = resolveDesign(
      base,
      variations,
      globalStyles,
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
      globalStyles,
      themeDesign: base,
      fonts,
      css,
    };
  }
}
