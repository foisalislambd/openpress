# @openpress/plugin-sdk

TypeScript types for an OpenPress server plugin. This package lets an editor check `plugin.json` and `activate(ctx)` against the permission and hook names the API knows. It enforces nothing by itself: declaring a permission is a request for the installing admin to review, and the running API decides what a plugin may actually do. Plugin code is trusted admin-installed code; do not rely on the sandbox as a guarantee that a plugin can only use its declared permissions.

```bash
npm install -D @openpress/plugin-sdk
```

Prereleases are published on the `next` dist-tag: `npm install -D @openpress/plugin-sdk@next`.

```ts
import { definePlugin, type PluginManifest } from '@openpress/plugin-sdk';

export const manifest = {
  id: 'hello-note',
  name: 'Hello Note',
  version: '1.0.0',
  main: 'index.js',
  requires: { openpress: '>=0.3.0' },
  permissions: ['shortcodes'],
} satisfies PluginManifest;

export default definePlugin((ctx) => {
  ctx.shortcodes.add('hello', (attrs) => `Hello ${attrs.name || 'there'}`);
});
```

Plugins that OpenPress loads are still CommonJS (`module.exports = { activate }`). Compile to that, or write the plugin in JavaScript and use this package only for checking. `ctx.db` is typed as `never` because raw SQL is not part of the public contract. Structured plugin data is `ctx.data`. Core hooks are listed in `CORE_HOOKS` and in `docs/hooks.md`.

Permission names match `docs/plugins.md` in the OpenPress repository.
