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
There is no `mustUse` manifest field: must-use is an operator decision
(the plugin is placed in the must-use directory), not something a plugin
can declare for itself.

## Testing a plugin

`@openpress/plugin-sdk/testing` exports `createMockContext()`: an in-memory
`ctx` for unit-testing `activate(ctx)` without a running OpenPress. Settings,
storage, transients and `ctx.data` collections behave like the real thing;
hooks, filters and shortcodes really run; every call is recorded.

```ts
import { createMockContext } from '@openpress/plugin-sdk/testing';
import plugin from './index.js';

const mock = createMockContext({ settings: { greeting: 'Hi' } });
await plugin.activate(mock.ctx);

await mock.renderShortcode('hello', { name: 'Ada' }, 'enclosed content');
await mock.ctx.hooks.doAction('content.published', { id: '1' });
mock.callsTo('email.send'); // recorded calls, in order
mock.emails; // messages passed to ctx.email.send
```

Registries (`mock.shortcodes`, `mock.blocks`, `mock.restRoutes`,
`mock.cronJobs`, `mock.adminPages`, `mock.metaBoxes`, `mock.assets`) hold
what the plugin registered; `mock.callRest(method, path, { query, body })`
and `mock.fireCron(hook)` invoke handlers directly. `ctx.http.fetch` returns
a canned `200` unless you pass `http` in the options. The mock enforces no
permissions — it is a test double, not the sandbox.

Admin fields (`AdminField`) support `text`, `textarea`, `select` (with
`options`), `checkbox`, `number` (with `min`/`max`/`step`), `url`, `email`,
`color`, `media` and `code`, plus `placeholder`, `help` and `default`.
Saved values are coerced: checkboxes save booleans, numbers save numbers.
