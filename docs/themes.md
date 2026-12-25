# Themes — developer guide

OpenPress has **three theme engines**. All are installed as **zip uploads**
from **Admin → Appearance → Themes** (except the built-in default theme in
git), reviewed before install (stage → review → commit), and activated per
site. There is no PHP and WordPress themes are not supported — this is
OpenPress's own theme system.

| Engine | Best for | You provide | Code runs? |
|--------|----------|-------------|------------|
| `runtime-v1` | Quick re-skin: colors, fonts, layout style | `theme.json` tokens + optional `style.css` | No |
| `template-v1` | Full custom layouts, safe on production | `theme.json` + HTML templates | No — escaped values, allowlist-sanitized HTML |
| `react-v1` | Trusted custom React UI | `theme.json` + JSX/TSX + CSS | **Yes** — server-side; requires `OPENPRESS_CODE_THEMES=1` |

Rule of thumb: start with `runtime-v1` for a color/font change,
`template-v1` for a real design (this is what most themes should be), and
`react-v1` only when you need interactive components and you trust the
theme author with server code.

## Quickstart

Scaffold, validate, and pack with the CLI (also published as
`create-openpress`):

```bash
node packages/create-openpress/bin/create-openpress.mjs theme my-theme ./my-theme
node packages/create-openpress/bin/create-openpress.mjs theme my-child ./my-child --parent my-theme
node packages/create-openpress/bin/create-openpress.mjs validate ./my-theme
node packages/create-openpress/bin/create-openpress.mjs pack ./my-theme --out ./my-theme.zip
```

Then upload the zip in **Admin → Appearance → Themes → Upload**, review the
staged manifest/signature screen, and install. Preview an inactive theme
without activating it by visiting the site as an admin with
`?theme=<id>` appended (requires `edit_theme_options`/`manage_options`;
anonymous visitors always see the active theme).

Minimal `runtime-v1` theme — two files:

```
sunset/
  theme.json
  style.css        # optional
```

```json
{
  "id": "sunset", "name": "Sunset", "version": "1.0.0",
  "engine": "runtime-v1",
  "tokens": { "background": "#fff7ed", "text": "#431407",
              "accent": "#ea580c", "font": "sans", "layout": "cards" }
}
```

Minimal `template-v1` theme:

```
harbor/
  theme.json
  style.css
  templates/layout.html   # wraps every page, {{yield}} = page body
  templates/index.html    # home / post list
  templates/single.html   # one post
  templates/page.html     # one page
  templates/archive.html  # category/tag/author/date archives
  parts/header.html
```

Minimal `react-v1` theme:

```
magazine/
  theme.json        # "engine": "react-v1", "entry": "index.jsx"
  index.jsx         # default-exports { Layout, Home, Post, Page, Archive }
  style.css         # optional
```

Worked examples in this repo: `examples/themes/harbor` (template-v1 with
design system + variation) and `examples/themes/harbor-child` (child
theme). TypeScript authors: `npm install -D @openpress/theme-sdk` and use
`defineTheme({...})` for manifest typing.

## Storage

| Type | Path | In git? |
|------|------|---------|
| Built-in default | `packages/themes/default/` | Yes |
| Uploaded themes | `apps/api/themes-store/<id>/` | No |
| Site-editor overrides | database (`template_overrides`) | No |

## The manifest: `theme.json` — every field

Unknown keys are rejected at install. Limits are enforced by
`validateThemeManifest` in `apps/api/src/extensions/themes.service.ts`.

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | string | yes | `^[a-z0-9][a-z0-9-_]{0,40}$`; reserved ids (`default`, `admin`, `api`, …) rejected |
| `name` | string ≤80 | yes | Display name |
| `version` | semver | yes | e.g. `1.0.0`; used by update checks |
| `description` | string ≤500 | no | |
| `author` | string ≤80 | no | |
| `engine` | `runtime-v1` \| `template-v1` \| `react-v1` | yes | |
| `tokens` | object | runtime-v1: yes | See token reference below; validated colors/sizes |
| `entry` | path | react-v1 only | Relative `.js/.jsx/.ts/.tsx/.mjs` path, no `..` |
| `dependencies` | `{name: version}` | react-v1 only | ≤20 pinned registry packages (`1.2.3`, `^1.2.3`, `~1.2.3`); no `file:`/`git:`/`latest`; `react`/`react-dom` are host-provided and must not be declared; installed only when `THEME_INSTALL_DEPS=true`, scripts disabled, from a generated `package.json` — never put `package.json`/lockfiles in the zip |
| `parent` | theme id | no | Child theme; parent must be installed; a theme cannot be its own parent |
| `templates` | string[] ≤50 | no | Template names provided, lowercase `^[a-z0-9][a-z0-9-]{0,60}$`, unique |
| `templateParts` | string[] ≤50 | no | Part names in `parts/` |
| `menuLocations` | `{id,label}[]` ≤12 | no | Shown in Admin → Menus |
| `widgetAreas` | string[] ≤12 | no | Area ids shown in Admin → Widgets |
| `settings` | array ≤40 | no | Customizer fields, see below |
| `patterns` | array ≤40 | no | `{name, title, blocks}` block patterns |
| `styles` | array ≤40 | no | `{block, name, label}` block styles |
| `design` | object | no | Design system, see below |
| `variations` | array ≤12 | no | Style variations, see below |

### Customizer settings (`settings`)

Each entry is an `AdminField` — the same contract plugin settings use —
`{key, type?, label?, default?, options?, min?, max?, step?, placeholder?,
help?}`. Keys are unique and match `^[a-zA-Z][a-zA-Z0-9_-]{0,40}$`; at most
40 settings. `type` is one of `text` (default), `textarea`, `select`,
`checkbox`, `number`, `url`, `email`, `color`, `media`, `code`, plus legacy
`string`/`boolean` (render as text/checkbox). `select` takes `options`
(strings, or `{value, label}` pairs); `number` takes `min`/`max`/`step`.
Unknown keys or types are rejected at install. Values are coerced and saved
as theme mods (strings capped at 5000 chars), printed in templates as
`{{mods.<key>}}` (escaped).

```json
"settings": [
  { "key": "tagline", "type": "text", "label": "Tagline", "default": "Notes from the harbor" },
  { "key": "show-sidebar", "type": "checkbox", "label": "Show sidebar", "default": true },
  { "key": "layout", "type": "select", "label": "Layout", "default": "cards",
    "options": [{ "value": "cards", "label": "Cards" }, { "value": "list", "label": "List" }] },
  { "key": "accent", "type": "color", "label": "Accent", "default": "#0f766e" }
]
```

Owners edit these in **Admin → Appearance → Customize** with live preview;
changesets can be scheduled. Site identity (logo, icon, header/background
image) and accent/background/font overrides also live in the customizer
and win over theme tokens.

### Patterns and block styles

`patterns` appear in the editor inserter while the theme is active;
`name` is namespaced (`harbor/intro`), `blocks` is BlockNode JSON (same
shape the editor saves). `styles` adds a named style to a block type; the
editor offers it and the public page gets class `is-style-<name>` — style
it in `style.css`.

## runtime-v1 (token theme)

Simple themes defined by design tokens. OpenPress renders layout and blocks using a shared runtime.

### Zip structure

```
my-theme/
  theme.json
  style.css          # optional extra CSS
```

### theme.json example

```json
{
  "id": "sunset",
  "name": "Sunset",
  "version": "1.0.0",
  "description": "Warm orange theme",
  "author": "Your Name",
  "engine": "runtime-v1",
  "tokens": {
    "background": "#fff7ed",
    "surface": "#ffedd5",
    "text": "#431407",
    "muted": "#9a3412",
    "accent": "#ea580c",
    "accentText": "#ffffff",
    "headerBackground": "#7c2d12",
    "headerText": "#ffedd5",
    "font": "sans",
    "radius": "1rem",
    "layout": "cards",
    "maxWidth": "60rem"
  }
}
```

### Token reference

| Token | Values | Purpose |
|-------|--------|---------|
| `font` | `sans`, `serif`, `mono` | Body font stack |
| `layout` | `cards`, `list` | Homepage/archive layout |
| Other keys | CSS colors / sizes | Background, text, accent, header |

---

## Design system (global styles)

Any engine may declare a `design` section and `variations` in theme.json.
This is OpenPress's own design-system format (not WordPress theme.json):
values are allowlist-sanitized, then served as CSS variables and element /
per-block rules on every public page, and as presets in the editor
inspector. Resolution order: legacy `tokens` -> theme `design` -> the
owner's chosen style variation -> owner overrides from
**Appearance -> Global styles** -> customizer accent/background/font.

```json
"design": {
  "palette": [{ "slug": "accent", "name": "Accent", "value": "#0f6e8c" }],
  "typography": {
    "fontFamilies": [{ "slug": "serif", "name": "Serif", "stack": "Georgia, serif" }],
    "fontSizes": [{ "slug": "large", "name": "Large", "value": "1.5rem" }],
    "fontWeights": [{ "slug": "bold", "name": "Bold", "value": "700" }],
    "lineHeights": [{ "slug": "relaxed", "name": "Relaxed", "value": "1.7" }],
    "bodyFont": "serif",
    "headingFont": "serif"
  },
  "spacing": [{ "slug": "medium", "name": "Medium", "value": "1rem" }],
  "layout": { "contentWidth": "46rem", "wideWidth": "72rem" },
  "elements": {
    "h1": { "fontSize": "2.25rem" },
    "link": { "textColor": "#0f6e8c" },
    "button": { "backgroundColor": "#0f6e8c", "textColor": "#ffffff" }
  },
  "blocks": { "paragraph": { "lineHeight": "1.7" } }
},
"variations": [{
  "id": "midnight",
  "name": "Midnight",
  "design": { "elements": { "body": { "backgroundColor": "#0b1220", "textColor": "#e2e8f0" } } },
  "tokens": { "background": "#0b1220", "text": "#e2e8f0" }
}]
```

Generated variables: `--op-color-<slug>`, `--op-font-family-<slug>`,
`--op-font-size-<slug>`, `--op-font-weight-<slug>`,
`--op-line-height-<slug>`, `--op-spacing-<slug>`, `--op-layout-content`,
`--op-layout-wide`, plus `--op-font` / `--op-font-heading` for the chosen
body/heading families. Per-block defaults target `.op-block-<type>`.
Child themes layer their design over the parent's; variations merge by id.

**Font library:** owners upload woff2/woff/ttf/otf (max 5 MB, magic-byte
checked) in Appearance -> Global styles. Files are served from
`/api/fonts/<id>/file` with immutable cache headers and generated
`@font-face` rules; uploaded families join the body/heading font lists.
Themes declare family stacks only — font files never load from a stack.

`GET /api/design` returns the resolved design, variations, fonts and the
generated stylesheet for the active theme.

## react-v1 (full-code theme)

Write your own React components — any folder structure, own block renderer, own CSS.

### Zip structure

```
magazine/
  theme.json
  index.jsx              # entry (exports Layout, Home, Post, Page, Archive)
  style.css              # optional
  components/
    Layout.jsx
    PostCard.jsx
    Blocks.jsx
```

### theme.json example

```json
{
  "id": "magazine",
  "name": "Magazine",
  "version": "1.0.0",
  "description": "Bold magazine layout",
  "author": "Your Name",
  "engine": "react-v1",
  "entry": "index.jsx"
}
```

### Required exports (`index.jsx`)

```jsx
import { Layout } from './components/Layout';
// ... Home, Post, Page, Archive

export default {
  manifest: {
    name: 'Magazine',
    description: '...',
    author: '...',
  },
  Layout,   // wraps every page: header, nav, footer
  Home,     // homepage post list
  Post,     // single post + comments
  Page,     // static page
  Archive,  // category/tag archives
};
```

### Props (from `@openpress/shared`)

**Layout** — `{ settings, pages, children }`

- `settings` — site title, description, etc.
- `pages` — published pages for nav links
- `children` — page content

**Home** — `{ settings, posts }`

- `posts` — `{ items, total, page, perPage, totalPages }`

**Post / Page** — `{ settings, content, comments }`

- `content` — title, slug, blocks, author, categories, tags, …
- `comments` — approved comments (Post only)

**Archive** — `{ settings, title, posts }`

### Block content

Post/page body is **BlockNode JSON** (OpenPress's own block document model) in `content.blocks`. You can:

- Use the shared renderer from `@openpress/theme-default` (`BlockRenderer`), or
- Build your own (see sample `Blocks.jsx` in test themes)

### Build process

On upload, the API runs **esbuild** and produces `bundle.js`. Build errors are returned in the upload response — nothing is installed if the build fails.

### Imports

Themes may only `require('react')` and `react/jsx-runtime`. No npm packages inside theme zips.

### Loading custom CSS

```jsx
<link rel="stylesheet" href={`${API_URL}/api/themes/installed/magazine/style.css`} />
```

---

## Built-in default theme

Source: `packages/themes/default/`

Registered in `apps/web/src/lib/themes.ts`. To change the shipped default, edit that package and redeploy — no zip needed.

---

## Activate a theme

**Admin → Themes → Activate**, or:

```http
PUT /api/settings
Authorization: Bearer <admin-token>
Content-Type: application/json

{ "activeTheme": "magazine" }
```

Public pages cache settings for ~10 seconds before showing the new theme.

## Rules

- `id` in `theme.json` must be lowercase alphanumeric with `-` or `_`
- Zip may have files at root or inside one top-level folder
- Re-uploading the same `id` replaces the previous version

## Template hierarchy and parts (template-v1)

Canonical template names: `front-page`, `home`, `index`, `single`,
`page`, `archive`, `category`, `tag`, `author`, `date`, `search`, `404`,
`layout`. You do not need all of them — resolution falls back:

| Requested | Tried in order |
|-----------|----------------|
| `front-page` | front-page → home → index |
| `home` | home → index |
| `category` / `tag` / `author` / `date` / `search` | that → archive → index |
| `archive` | archive → index |
| `single` | single → index |
| `page` | page → single → index |
| `404` | 404 only (missing → built-in 404 page) |

Per candidate, a site-editor DB override wins over the theme file, and a
child theme file wins over the parent's. Plugins can reorder the chain
with the `template.hierarchy` filter (`{templates, type}`); names are
validated and capped. A page can also select a specific template in its
Page Attributes panel.

Parts live in `parts/<name>.html`, are declared in `templateParts`, and
are included with `{{> header}}`. `header`, `footer`, and `sidebar` are
the conventional trio (also the site-editor slots for other engines).

### Template language

Deliberately small — no code, no expressions:

- `{{site.title}}`, `{{title}}`, `{{mods.tagline}}` — dotted lookup,
  **HTML-escaped**
- `{{#posts}} … {{/posts}}` — repeat for each array item; inside, fields
  resolve against the item (`{{title}}`, `{{url}}`, `{{excerpt}}`)
- `{{> header}}` — include a part
- `{{yield}}` — in `layout.html`, where the page body / rendered blocks go

Data available (varies by route): `site` (title, description, …),
`title`, `excerpt`, `posts` (list routes), `menus.<location>` (items with
`title`/`url`, nested), `widgets.<area>` (rendered widget title/content),
`mods.<key>` (customizer settings). After substitution the whole document
passes the allowlist sanitizer again — script, iframe, event handlers,
and unsafe URLs never reach the browser. Write CSS in `style.css`; it is
validated and served with the theme. Use design-system variables
(`var(--op-color-accent)`) instead of hard-coding colors where you can.

## Menus and widget areas

Declare `menuLocations` and `widgetAreas` in the manifest; owners assign
menus/widgets in Admin. Template themes print them as shown above.
Runtime/default themes render the `primary` menu and `sidebar`/`footer`
areas in their layout. Dynamic blocks (`navigation`, `pageList`, …) can
also place menus inside content. Widget areas accept typed widgets and
block-based widgets.

## Blocks and dynamic blocks

Post/page bodies are BlockNode JSON. Core blocks (~30) plus dynamic
blocks — `queryLoop`, `latestPosts`, `latestComments`, `navigation`,
`siteTitle`, `siteTagline`, `siteLogo`, `postTitle`, `postDate`,
`postAuthor`, `postFeaturedImage`, `postExcerpt`, `postContent`,
`socialLinks`, `search`, `calendar`, `archives`, `tagCloud`,
`categories`, `loginOut`, `pageList` — are expanded server-side
(published + public + site-scoped only) before rendering, so every engine
shows the same content. Template/runtime themes receive rendered block
HTML via `{{yield}}`; react-v1 themes receive `content.blocks` and render
them with the shared `BlockRenderer` or their own. Plugins can filter
rendering (`render_block`, `allowed_block_types`, … — see
[hooks.md](hooks.md)); theme `styles` and design per-block defaults
(`.op-block-<type>`) layer on top.

## Assets

- `style.css` in the theme root is the theme stylesheet (validated;
  invalid CSS is dropped, not served).
- Images/fonts in the zip (allowlisted extensions) can be referenced
  relative to the theme; keep them small — zip limits below.
- Plugin assets are separate: plugins enqueue with
  `ctx.assets.enqueueStyle/enqueueScript` (dependencies, version, media,
  placement, localized data) and only enqueued files are served. Themes
  do not enqueue; they ship `style.css`.
- Public pages get speculation-rules prefetch, srcset/lazyload images,
  and design CSS variables automatically.

## Internationalization

Ship `languages/<locale>.json` string catalogs in the theme zip; the API
auto-loads plugin/theme catalogs into the admin i18n catalog (built-in <
theme/plugin < database strings). Site locale and per-user admin locale
are owner settings; RTL locales flip `dir` automatically. Theme template
text itself is yours to localize per market — there is no gettext
extraction for template HTML.

## Child themes

Set `"parent": "<installed-theme-id>"`. Missing templates/parts are read
from the parent; tokens, settings, patterns, styles, menu locations,
widget areas, design, and variations are inherited and the child wins on
the same key (variations merge by `id`). The parent cannot be deleted
while a child uses it. Example: `examples/themes/harbor-child` overrides
only `layout.html`.

## Packaging, signing, install, updates

- Zip may have files at root or inside one top-level folder. Limits:
  ≤2,000 entries, ≤25 MB/file, ≤100 MB expanded, path depth ≤12, no
  symlinks/special files, no duplicate entries, extension allowlist,
  no `package.json`/lockfiles. Re-uploading the same `id` replaces it.
- Install is **stage → review → commit**: the staged manifest, package
  hash, and signature status (`trusted` / `unsigned` / `invalid`) are
  shown before anything is installed; an invalid signature rejects the
  stage, unsigned installs with a warning. Stage tokens are single-use,
  bound to the admin+site, and expire.
- Packages can be signed with an ed25519 key; sites keep a trusted-keys
  list. Directory/registry installs go through the same review flow —
  never silent install.
- Update checks compare manifest `version` against the registry feed;
  auto-update toggles surface/notify, they never silently replace a theme.
- Rollback: previous versions are kept in package history.

## Site Editor overrides

**Admin → Appearance → Site editor** lets owners override templates and
parts without touching theme files. For template-v1 the override is HTML
in the same template language (active content is rejected on save, then
sanitized); for runtime/react/default themes it is a block document
swapped into the named view or header/footer/sidebar slot, with dynamic
blocks expanded server-side. Every save snapshots the previous override
(newest 20 revisions, restorable); deleting an override reverts to the
theme original. Theme authors should therefore keep templates semantic
and part-based so overrides stay small.

## Security model

- `runtime-v1` / `template-v1`: **no code execution**. Values escaped,
  HTML allowlist-sanitized on save/serve and again in the web renderer,
  CSS validated, zip contents checked before extraction.
- `react-v1`: **trusted code** running in the Next.js server. Install,
  build (esbuild, contained), and bundle serving all require
  `OPENPRESS_CODE_THEMES=1` (off by default everywhere). Imports are
  limited to `react`/`react/jsx-runtime` plus declared pinned
  dependencies installed with scripts disabled. Any source check is
  defense in depth, not a sandbox — only enable for themes you trust.
- Customizer mods and design values are sanitized server-side; owner
  overrides cannot inject script either.

## Worked example: Harbor

`examples/themes/harbor` is the reference template-v1 theme: manifest
with menu location, widget areas, a customizer setting, a pattern, a
block style, tokens, a full `design` section, and a `midnight` variation;
templates for layout/index/single/page/archive; a header part printing
`{{site.title}}`, `{{mods.tagline}}`, and `{{#menus.primary}}`. Pack and
install it, switch the variation in Appearance → Global styles, then
override `parts/header` in the Site Editor to see the full loop.
`harbor-child` shows the child-theme override of just `layout.html`.

## Troubleshooting

- **Upload rejected: unknown key** — manifest keys are allowlisted; see
  the field table.
- **Template not used** — check the name is declared in `templates`,
  the file is `templates/<name>.html`, and no site-editor override or
  child theme shadows it; remember the fallback chain.
- **Setting not showing** — key shape (`^[a-zA-Z][a-zA-Z0-9_-]{0,40}$`,
  unique), ≤40 settings, and only AdminField keys in theme.json.
- **react-v1 won't install/activate** — `OPENPRESS_CODE_THEMES=1` must be
  set on the server; dependencies also need `THEME_INSTALL_DEPS=true`.
- **Colors not applying** — owner global-styles/customizer overrides win
  over theme design/tokens by design; check Appearance → Global styles.
