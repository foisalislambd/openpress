#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { main } from '../lib/scaffold.mjs';
import { siteMain } from '../lib/site-cli.mjs';

export {
  main,
  pluginFiles,
  renderCompose,
  scaffoldPlugin,
  scaffoldTheme,
  themeFiles,
  validatePackage,
  packPackage,
} from '../lib/scaffold.mjs';
export { siteMain } from '../lib/site-cli.mjs';

function isExecutedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const argv = process.argv.slice(2);
  // `create-openpress site ...` is the site-operations CLI, the same
  // commands as the standalone `openpress` bin in this package.
  if (argv[0] === 'site') {
    siteMain(argv.slice(1)).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      process.exit(error?.exitCode ?? 1);
    });
  } else {
    const abort = new AbortController();
    process.on('SIGINT', () => abort.abort());
    process.on('SIGTERM', () => abort.abort());
    main(argv, undefined, { signal: abort.signal }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      process.exit(error?.code === 'CANCELLED' ? 130 : 1);
    });
  }
}
