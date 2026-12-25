# Package directory and network (multisite) depth

## Package directory / registry

OpenPress has no official package registry yet. An operator points the
admin at any https JSON feed in the format below (Network → plugin/theme
directory screen, "Registry feed URL"); until then the directory screens
explain that nothing is configured instead of pretending.

Feed format v1:

```json
{
  "format": "openpress-registry",
  "version": 1,
  "name": "Community registry",
  "packages": [
    {
      "kind": "plugin",
      "id": "seo",
      "name": "SEO Tools",
      "version": "1.2.0",
      "description": "Meta tags and sitemaps",
      "author": "Ada",
      "homepage": "https://example.com/seo",
      "tags": ["seo"],
      "downloadUrl": "https://example.com/seo-1.2.0.zip",
      "sha256": "<hex sha256 of the zip bytes>",
      "signature": "signed",
      "permissions": ["content:read"],
      "screenshots": ["https://example.com/seo-shot.png"],
      "requires": { "openpress": ">=1.1.0" }
    }
  ]
}
```

Rules enforced server-side:

- Feed and download URLs must be https; downloads go through the
  SSRF-safe outbound client (public addresses only, port 443, size and
  time caps, max 3 https redirects).
- When the feed lists `sha256`, the downloaded zip must match it or
  staging is refused. Without a hash, the review card warns explicitly.
- Install is never silent: download → stage → review card (permissions,
  signature status, hash) → human commit, exactly like zip upload.
  Unsigned packages warn; invalid signatures are rejected at stage.
- The feed is cached for 6 hours; a failed refresh serves the last good
  copy with the error shown. Cached registry packages also feed the
  Updates screen's plugin/theme update detection.

API: `GET /api/plugins/directory?kind=&q=&tag=`,
`GET|PUT /api/plugins/directory/settings`,
`POST /api/plugins/directory/stage` (then the usual stage commit).

## Per-site plugin/theme matrix

Migration `021_directory_network.sql` adds `site_plugins` and
`site_themes`. A row with `siteId = '*'` is the network switch:

- **Network-activated plugin**: on for every site; subsite admins
  cannot turn it off (toggle refuses with an explanation).
- **Per-site plugin**: on only where the matrix says so. The plugin
  process loads once if any site (or the network) has it on; data paths
  stay site-scoped as before. Legacy `enabledPlugins` migrate onto the
  primary site, and the setting is kept as the union load set.
- **Themes**: network/site rows control which themes a site may use.
  With no matrix rows (legacy installs) every theme is allowed. The
  network admin assigns a site's active theme
  (`PUT /api/themes/assign`), stored per site in `site_options` and
  overlaid on the network settings for that site.

Matrix API: `GET|PUT /api/plugins/matrix[/:id]`,
`GET|PUT /api/themes/matrix[/:id]` (network-admin capabilities).
The Network admin screen renders both matrices plus theme assignment.

## Public site signup

Network settings control signup: mode (`none` / `site` / `user` /
`both`), banned email domains, reserved slugs, default theme/plugins
for new sites, upload limit, network admin email, and the welcome
email template (`{{siteName}}`, `{{siteUrl}}`, `{{name}}`, `{{email}}`).

Flow: `POST /api/network/signup` (rate-limited, enumeration-safe
generic response) mails a hashed, single-use, 48-hour confirmation
link; `POST /api/network/signup/confirm` creates the user, the site,
the admin membership, default theme/plugins, then sends the welcome
email (and a notice to the network admin email when set). Web pages:
`/signup` and `/signup/confirm`.

## Site clone / template

`POST /api/network/sites/:id/clone` (network admin) copies site
options (settings incl. theme), categories/tags, menus + items +
locations, widgets, and the plugin/theme matrix rows; with
`includeContent` it also copies content with parent, category and tag
links remapped to the new ids. Media files are not copied — cloned
content keeps its existing media URLs.
