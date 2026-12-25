# @openpress/theme-sdk

TypeScript types for an OpenPress `theme.json`. Use it while authoring a `runtime-v1` token theme, a `template-v1` HTML theme, or a `react-v1` theme. `renderThemeTemplate` escapes `{{values}}`, allowlist-sanitizes the markup, and does not run code. OpenPress still installs themes from a zip upload.

`react-v1` themes are trusted admin code, not sandboxed themes: they install, build and run only when the operator enables code themes (`OPENPRESS_CODE_THEMES`, off by default in production). Dependencies are declared in `theme.json` with pinned versions and installed from a generated `package.json` with install scripts disabled; do not include `package.json` or a lockfile in the theme zip.

```bash
npm install -D @openpress/theme-sdk
```

Prereleases use the `next` dist-tag.

```ts
import { defineTheme } from '@openpress/theme-sdk';

export default defineTheme({
  id: 'sunset',
  name: 'Sunset',
  version: '1.0.0',
  engine: 'runtime-v1',
  tokens: { accent: '#ea580c', font: 'sans', layout: 'cards' },
});
```

Token and engine names match `docs/themes.md` in the OpenPress repository.
