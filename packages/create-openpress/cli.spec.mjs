import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_DATABASE_URL,
  assertPnpmVersion,
  copyTree,
  envQuote,
  isSafePackagePath,
  isSecretFile,
  main,
  parseArgs,
  parseDatabaseUrl,
  parsePnpmVersion,
  patchRootPackageJson,
  packPackage,
  pluginFiles,
  redactSecrets,
  renderApiEnv,
  renderCompose,
  shouldSkipFile,
  themeFiles,
  validatePackage,
  writeNew,
} from './lib/scaffold.mjs';
import { zipStore } from './lib/zip.mjs';
import {
  SiteCliError,
  buildAuthHeaders,
  buildRequest,
  normalizeApiBase,
  parseOptionValue,
  parseSiteArgs,
  planSearchReplace,
  resolveSiteConfig,
  runSiteCommand,
  siteMain,
} from './lib/site-cli.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../..');
const bin = join(here, 'bin/create-openpress.mjs');
const releaseWorkflow = join(repoRoot, '.github/workflows/release.yml');

function captureIo() {
  const lines = [];
  return {
    lines,
    text: () => lines.join('\n'),
    log: (message) => lines.push(String(message)),
    error: (message) => lines.push(String(message)),
    stdout: (message) => lines.push(String(message)),
    isTTY: false,
    prompt: async () => {
      throw new Error('prompted in a non-interactive test');
    },
  };
}

function outputOf(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

test('pins GHCR images to a strict version and rejects injection', () => {
  const compose = renderCompose('1.2.3-beta.1');
  assert.match(compose, /ghcr.io\/foisalislambd\/openpress-api:1\.2\.3-beta\.1/);
  assert.match(compose, /ghcr.io\/foisalislambd\/openpress-web:1\.2\.3-beta\.1/);
  assert.doesNotMatch(compose, /:latest/);
  assert.match(compose, /POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:\?Set POSTGRES_PASSWORD\}/);
  assert.doesNotMatch(compose, /POSTGRES_PASSWORD: openpress/);
  assert.throws(() => renderCompose('1.2.3\nservices:'), /strict semver/);
  assert.throws(() => renderCompose('latest'), /strict semver/);
  assert.throws(() => renderCompose('1.0'), /strict semver/);
});

test('scaffolds a plugin and refuses to overwrite it', async () => {
  const files = pluginFiles('hello-note');
  assert.match(files['plugin.json'], /"id": "hello-note"/);
  assert.match(files['index.js'], /module\.exports = \{ activate \}/);
  assert.throws(() => pluginFiles('Bad ID'), /lowercase/);
  const dir = mkdtempSync(join(tmpdir(), 'op-plugin-'));
  const io = captureIo();
  await main(['plugin', 'hello-note', dir], io);
  assert.match(readFileSync(join(dir, 'plugin.json'), 'utf8'), /hello-note/);
  await assert.rejects(() => main(['plugin', 'hello-note', dir], io), /already exists/);
  await main(['plugin', 'hello-note', dir, '--force'], io);
  assert.match(readFileSync(join(dir, 'plugin.json'), 'utf8'), /hello-note/);
});

test('scaffolds a template theme, a child theme, and packs a zip', async () => {
  const files = themeFiles('harbor');
  assert.match(files['theme.json'], /"engine": "template-v1"/);
  assert.match(files['templates/layout.html'], /\{\{yield\}\}/);
  const child = themeFiles('harbor-child', 'harbor');
  assert.match(child['theme.json'], /"parent": "harbor"/);
  assert.equal(child['templates/index.html'], undefined);
  assert.throws(() => themeFiles('child', 'child'), /own id/);
  const dir = mkdtempSync(join(tmpdir(), 'op-theme-'));
  const io = captureIo();
  await main(['theme', 'seaside', dir], io);
  assert.match(readFileSync(join(dir, 'theme.json'), 'utf8'), /seaside/);
  const childDir = mkdtempSync(join(tmpdir(), 'op-child-'));
  await main(['theme', 'seaside-child', childDir, '--parent', 'seaside'], io);
  assert.match(readFileSync(join(childDir, 'theme.json'), 'utf8'), /"parent": "seaside"/);
  const valid = validatePackage(dir);
  assert.deepEqual(valid.errors, []);
  const packed = packPackage(dir, join(dir, 'seaside.zip'));
  assert.equal(readFileSync(packed.out).subarray(0, 2).toString(), 'PK');
  const pluginDir = mkdtempSync(join(tmpdir(), 'op-pack-plugin-'));
  await main(['plugin', 'hello-pack', pluginDir], io);
  await main(['validate', pluginDir], io);
  assert.match(io.text(), /plugin hello-pack is valid/);
  const zipPath = join(pluginDir, 'hello-pack.zip');
  await main(['pack', pluginDir, '--out', zipPath], io);
  assert.equal(readFileSync(zipPath).subarray(0, 2).toString(), 'PK');
  writeFileSync(join(pluginDir, 'plugin.json'), '{"id":"BAD"}');
  await assert.rejects(() => main(['validate', pluginDir], captureIo()), /lowercase/);
  const stored = zipStore([{ name: 'plugin.json', data: '{"id":"ok"}' }]);
  assert.equal(stored.subarray(0, 2).toString(), 'PK');
});

test('help and version do not require a directory', async () => {
  const version = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version;
  const io = captureIo();
  await main(['--help'], io);
  await main(['-h'], io);
  assert.match(io.text(), /npm create openpress@latest/);
  assert.match(io.text(), /--skip-install/);
  assert.match(io.text(), /--non-interactive/);
  const versionIo = captureIo();
  await main(['--version'], versionIo);
  assert.equal(versionIo.text().trim(), version);
  await assert.rejects(() => main(['--version', 'my-site'], captureIo()), /on its own/);
  await assert.rejects(() => main(['--no-such-flag'], captureIo()), /Unknown option/);
  await assert.rejects(() => main(['--skip-install', '--install', 'site'], captureIo()), /not both/);
  await assert.rejects(() => main(['--non-interactive'], captureIo()), /directory is required/i);
});

test('the bin entry reports help and version and fails closed on a bad flag', () => {
  const version = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version;
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', shell: false });
  assert.equal(help.status, 0, outputOf(help));
  assert.match(help.stdout, /create-openpress/);
  assert.equal(help.stdout.includes('openpress:openpress@'), false);
  const shown = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8', shell: false });
  assert.equal(shown.status, 0, outputOf(shown));
  assert.equal(shown.stdout.trim(), version);
  const bad = spawnSync(process.execPath, [bin, '--force', join(tmpdir(), 'unused-site')], {
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(bad.status, 1, outputOf(bad));
  assert.match(bad.stderr, /never overwrites/);
});

test('parses project flags without sending them through a shell', () => {
  const parsed = parseArgs([
    '--yes',
    '--skip-install',
    '--database-url',
    'postgresql://user:pass@localhost:5432/openpress',
    '--',
    'my site',
  ]);
  assert.equal(parsed.command, 'scaffold');
  assert.equal(parsed.directory, 'my site');
  assert.equal(parsed.skipInstall, true);
  assert.equal(parsed.databaseUrl, 'postgresql://user:pass@localhost:5432/openpress');
  assert.throws(() => parseDatabaseUrl('mysql://localhost/openpress'), /postgresql/);
  assert.throws(() => parseDatabaseUrl('postgresql://localhost/openpress\nJWT_SECRET=nope'), /newline|character/i);
  assert.equal(envQuote('a"b\\c'), '"a\\"b\\\\c"');
});

test('redacts database URLs and generated secrets', () => {
  const secret = 'supersecretpass';
  const text = `failed postgresql://user:${secret}@db.example:5432/openpress token ${secret}`;
  const redacted = redactSecrets(text, [secret]);
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes('db.example'), false);
  assert.match(redacted, /postgresql:\/\/\[redacted\]/);
  assert.equal(parsePnpmVersion('10.34.1\n').raw, '10.34.1');
  assert.throws(() => assertPnpmVersion(parsePnpmVersion('9.15.0')), /pnpm 10/);
});

test('copy skips secrets, dependencies, workflows, and the CLI package', () => {
  const source = mkdtempSync(join(tmpdir(), 'op-src-'));
  const dest = mkdtempSync(join(tmpdir(), 'op-dst-'));
  mkdirSync(join(source, 'apps/api'), { recursive: true });
  mkdirSync(join(source, 'node_modules/left-pad'), { recursive: true });
  mkdirSync(join(source, '.github/workflows'), { recursive: true });
  mkdirSync(join(source, 'packages/create-openpress'), { recursive: true });
  mkdirSync(join(source, 'scripts'), { recursive: true });
  writeFileSync(join(source, 'apps/api/.env'), 'DATABASE_URL="postgresql://user:leak@localhost/db"\n');
  writeFileSync(join(source, 'apps/api/.env.example'), 'DATABASE_URL="postgresql://openpress:openpress@localhost:5432/openpress"\n');
  writeFileSync(join(source, 'apps/api/package.json'), '{}\n');
  writeFileSync(join(source, 'node_modules/left-pad/index.js'), 'module.exports = 1;\n');
  writeFileSync(join(source, '.github/workflows/release.yml'), 'npm publish\n');
  writeFileSync(join(source, 'packages/create-openpress/secret.txt'), 'nope\n');
  writeFileSync(join(source, 'scripts/local-postgres.mjs'), 'console.log("local")\n');
  writeFileSync(join(source, 'scripts/version.mjs'), 'publish()\n');
  writeFileSync(join(source, 'README.md'), 'hello\n');
  const copied = copyTree(source, dest);
  assert.equal(copied >= 4, true);
  assert.equal(exists(join(dest, 'apps/api/.env')), false);
  assert.match(readFileSync(join(dest, 'apps/api/.env.example'), 'utf8'), /DATABASE_URL/);
  assert.equal(exists(join(dest, 'node_modules')), false);
  assert.equal(exists(join(dest, '.github')), false);
  assert.equal(exists(join(dest, 'packages/create-openpress')), false);
  assert.equal(exists(join(dest, 'scripts/version.mjs')), false);
  assert.match(readFileSync(join(dest, 'scripts/local-postgres.mjs'), 'utf8'), /local/);
  assert.equal(shouldSkipFile('apps/api/.env'), true);
  assert.equal(shouldSkipFile('apps/api/.env.example'), false);
});

test('scaffolds a project into a path with spaces and never overwrites it', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'op space '));
  const dest = join(parent, 'my site $(touch pwned)');
  const io = captureIo();
  await main(['--yes', '--non-interactive', '--skip-install', dest], io);
  assert.equal(exists(join(parent, 'pwned')), false);
  assert.equal(exists(join(process.cwd(), 'pwned')), false);
  assert.equal(exists(join(dest, 'apps/api/package.json')), true);
  assert.equal(exists(join(dest, 'apps/web/package.json')), true);
  assert.equal(exists(join(dest, 'pnpm-lock.yaml')), true);
  assert.equal(exists(join(dest, 'packages/shared/package.json')), true);
  assert.equal(exists(join(dest, 'packages/themes/default/package.json')), true);
  assert.equal(exists(join(dest, 'apps/api/db/migrations/001_init.sql')), true);
  assert.equal(exists(join(dest, 'scripts/local-postgres.mjs')), true);
  const seed = readFileSync(join(dest, 'apps/api/db/seed.ts'), 'utf8');
  assert.match(seed, /ON CONFLICT \("siteId", slug\)/);
  assert.doesNotMatch(seed, /ON CONFLICT \(slug\)/);
  assert.equal(exists(join(dest, 'packages/create-openpress/package.json')), false);
  assert.equal(exists(join(dest, '.github/workflows/release.yml')), false);
  assert.equal(exists(join(dest, 'node_modules')), false);
  assert.equal(exists(join(dest, 'docker-compose.yml')), true);
  const env = readFileSync(join(dest, 'apps/api/.env'), 'utf8');
  assert.match(env, /JWT_SECRET="[a-f0-9]{64}"/);
  assert.match(env, /JWT_REFRESH_SECRET="[a-f0-9]{64}"/);
  assert.doesNotMatch(env, /change-me/);
  assert.match(env, new RegExp(`DATABASE_URL="${LOCAL_DATABASE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.equal((statSync(join(dest, 'apps/api/.env')).mode & 0o777) === 0o600, true);
  const output = io.text();
  assert.equal(output.includes(LOCAL_DATABASE_URL), false);
  assert.equal(output.includes('postgresql://'), false);
  const jwt = /JWT_SECRET="([a-f0-9]{64})"/.exec(env)[1];
  assert.equal(output.includes(jwt), false);
  const setup = readFileSync(join(dest, 'SETUP.md'), 'utf8');
  assert.equal(setup.includes(jwt), false);
  assert.equal(setup.includes('postgresql://'), false);
  assert.match(setup, /pnpm db:migrate/);
  assert.match(setup, /pnpm dev/);
  assert.match(setup, /npm create openpress@latest/);
  const pkg = JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['release:bump'], undefined);
  assert.equal(pkg.scripts['test:release'], undefined);
  assert.match(pkg.scripts.test, /@openpress\/api/);
  assert.match(readFileSync(join(dest, 'README.md'), 'utf8'), /create-openpress-scaffold/);
  const git = spawnSync('git', ['init'], { cwd: dest, encoding: 'utf8', shell: false });
  assert.equal(git.status, 0, outputOf(git));
  assert.equal(spawnSync('git', ['check-ignore', '-q', 'apps/api/.env'], { cwd: dest, shell: false }).status, 0);
  assert.equal(spawnSync('git', ['check-ignore', '-q', 'apps/web/.env'], { cwd: dest, shell: false }).status, 0);
  assert.notEqual(
    spawnSync('git', ['check-ignore', '-q', 'apps/api/.env.example'], { cwd: dest, shell: false }).status,
    0,
  );
  const before = readFileSync(join(dest, 'apps/api/.env'), 'utf8');
  await assert.rejects(() => main(['--yes', '--skip-install', dest], captureIo()), /not empty/);
  assert.equal(readFileSync(join(dest, 'apps/api/.env'), 'utf8'), before);
  assert.equal(readFileSync(join(dest, 'apps/api/package.json'), 'utf8').includes('@openpress/api'), true);
});

test('refuses a non-empty directory, a file, the source tree, and a database command without install', async () => {
  const full = mkdtempSync(join(tmpdir(), 'op-full-'));
  writeFileSync(join(full, 'keep.txt'), 'mine');
  await assert.rejects(() => main(['--yes', '--skip-install', full], captureIo()), /not empty/);
  assert.equal(readFileSync(join(full, 'keep.txt'), 'utf8'), 'mine');
  assert.equal(exists(join(full, 'package.json')), false);

  const fileParent = mkdtempSync(join(tmpdir(), 'op-file-'));
  const file = join(fileParent, 'not-a-dir');
  writeFileSync(file, 'x');
  await assert.rejects(() => main(['--yes', '--skip-install', file], captureIo()), /not a directory/);
  assert.equal(readFileSync(file, 'utf8'), 'x');

  const inside = join(repoRoot, 'tmp-create-openpress-site');
  await assert.rejects(() => main(['--yes', '--skip-install', inside], captureIo()), /source tree/);
  assert.equal(exists(inside), false);

  const missingParent = join(tmpdir(), `op-missing-${process.pid}`, 'site');
  await assert.rejects(() => main(['--yes', '--skip-install', missingParent], captureIo()), /parent directory/i);

  const migrateDest = join(mkdtempSync(join(tmpdir(), 'op-mig-')), 'site');
  await assert.rejects(() => main(['--yes', '--skip-install', '--migrate', migrateDest], captureIo()), /skip-install/);
  assert.equal(exists(migrateDest), false);
});

test('writes a custom database URL only to the gitignored env file', async () => {
  const dest = join(mkdtempSync(join(tmpdir(), 'op-db-')), 'site');
  const url = 'postgresql://scaffold_user:supersecretpass@db.example:5432/openpress';
  const io = captureIo();
  await main(['--yes', '--non-interactive', '--skip-install', '--database-url', url, dest], io);
  assert.equal(io.text().includes('supersecretpass'), false);
  assert.equal(io.text().includes('db.example'), false);
  assert.equal(io.text().includes('postgresql://'), false);
  const env = readFileSync(join(dest, 'apps/api/.env'), 'utf8');
  assert.match(env, /DATABASE_URL="postgresql:\/\/scaffold_user:supersecretpass@db\.example:5432\/openpress"/);
  assert.equal(readFileSync(join(dest, 'SETUP.md'), 'utf8').includes('supersecretpass'), false);
  assert.match(readFileSync(join(dest, 'apps/web/.env'), 'utf8'), /NEXT_PUBLIC_API_URL/);
  await assert.rejects(
    () => main(['--yes', '--skip-install', join(dest, 'other'), '--database-url', 'http://localhost/db'], captureIo()),
    /postgresql/,
  );
});

test('an interactive decline writes nothing', async () => {
  const dest = join(mkdtempSync(join(tmpdir(), 'op-ask-')), 'site');
  const io = captureIo();
  io.isTTY = true;
  io.prompt = async (question) => {
    if (question.startsWith('Project directory')) return dest;
    if (question.startsWith('PostgreSQL')) return '';
    if (question.startsWith('Run pnpm db:migrate')) return 'n';
    if (question.startsWith('Run pnpm db:seed')) return 'n';
    if (question.startsWith('Continue')) return 'n';
    throw new Error(`unexpected prompt: ${question}`);
  };
  await assert.rejects(() => main(['--skip-install'], io), (error) => error.code === 'CANCELLED');
  assert.equal(exists(dest), false);
  assert.equal(io.text().includes('postgresql://'), false);
});

test('cancellation during copy removes a directory this command created', async () => {
  const dest = join(mkdtempSync(join(tmpdir(), 'op-abort-')), 'site');
  const abort = new AbortController();
  await assert.rejects(
    () =>
      main(['--yes', '--skip-install', dest], captureIo(), {
        signal: abort.signal,
        onFile() {
          abort.abort();
        },
      }),
    (error) => error.code === 'CANCELLED',
  );
  assert.equal(exists(dest), false);
});

test('root package scripts in a generated project do not bump or publish', () => {
  const patched = patchRootPackageJson({
    name: 'openpress',
    scripts: {
      test: 'pnpm --filter @openpress/api test && pnpm test:release',
      'test:release': 'node --test scripts/version.spec.mjs',
      'release:bump': 'node scripts/version.mjs bump',
      dev: 'turbo run dev',
    },
  });
  assert.equal(patched.scripts['release:bump'], undefined);
  assert.equal(patched.scripts['test:release'], undefined);
  assert.equal(patched.scripts.dev, 'turbo run dev');
  assert.match(patched.scripts.test, /@openpress\/api test/);
  const env = renderApiEnv('DATABASE_URL="old"\nJWT_SECRET="old"\nJWT_REFRESH_SECRET="old"\n', {
    databaseUrl: 'postgresql://user:secret@localhost:5432/openpress',
    jwtSecret: 'abc',
    jwtRefreshSecret: 'def',
  });
  assert.match(env, /JWT_SECRET="abc"/);
  assert.doesNotMatch(env, /JWT_SECRET="old"/);
});

test('the release workflow publishes SDKs and create-openpress via trusted publishing', () => {
  const workflow = readFileSync(releaseWorkflow, 'utf8');
  const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.publishConfig.access, 'public');
  assert.equal(pkg.bin['create-openpress'], './bin/create-openpress.mjs');
  assert.match(workflow, /for dir in packages\/plugin-sdk packages\/theme-sdk packages\/create-openpress; do/);
  assert.match(workflow, /npm publish --access public --provenance --tag "\$\{tag\}" "\.\/\$\{dir\}"/);
  assert.doesNotMatch(workflow, /--ignore-scripts/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /node-version: 24/);
  assert.match(workflow, /node packages\/create-openpress\/bin\/create-openpress\.mjs compose/);
  const ci = readFileSync(join(repoRoot, '.github/workflows/create-openpress.yml'), 'utf8');
  assert.match(ci, /contents: read/);
  assert.doesNotMatch(ci, /npm publish/);
  assert.doesNotMatch(ci, /registry-url/);
  assert.match(ci, /Packed tarball scaffolds standalone/);
});

test('a packed tarball scaffolds the current API and web source', { timeout: 120_000 }, async () => {
  const packDir = mkdtempSync(join(tmpdir(), 'op-pack-'));
  const packed = spawnSync(
    'pnpm',
    ['--filter', 'create-openpress', 'pack', '--pack-destination', packDir],
    { cwd: repoRoot, encoding: 'utf8', shell: false },
  );
  assert.equal(packed.status, 0, outputOf(packed));
  assert.equal(exists(join(here, 'template')), false);
  const tarball = readdirSync(packDir).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball);
  const extract = mkdtempSync(join(tmpdir(), 'op-extract-'));
  const tar = spawnSync('tar', ['-xzf', join(packDir, tarball), '-C', extract], { encoding: 'utf8', shell: false });
  assert.equal(tar.status, 0, outputOf(tar));
  assert.equal(exists(join(extract, 'package/template/apps/api/package.json')), true);
  assert.equal(exists(join(extract, 'package/template/apps/web/package.json')), true);
  assert.equal(exists(join(extract, 'package/template/pnpm-lock.yaml')), true);
  assert.equal(exists(join(extract, 'package/template/node_modules')), false);
  assert.equal(exists(join(extract, 'package/template/.github')), false);
  assert.equal(exists(join(extract, 'package/template/apps/api/.env')), false);
  const parent = mkdtempSync(join(tmpdir(), 'op tarball '));
  const dest = join(parent, 'my site');
  const run = spawnSync(
    process.execPath,
    [join(extract, 'package/bin/create-openpress.mjs'), '--yes', '--non-interactive', '--skip-install', dest],
    { encoding: 'utf8', shell: false },
  );
  assert.equal(run.status, 0, outputOf(run));
  assert.equal(`${run.stdout}${run.stderr}`.includes('postgresql://'), false);
  assert.equal(exists(join(dest, 'apps/api/db/migrations/001_init.sql')), true);
  assert.equal(exists(join(dest, 'apps/web/package.json')), true);
  assert.equal(exists(join(dest, 'packages/shared/package.json')), true);
  assert.equal(exists(join(dest, 'SETUP.md')), true);
});

function exists(path) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

test('GHCR compose matches the production shape: migrate, worker, redis, volumes, healthchecks', () => {
  const compose = renderCompose('1.1.0');
  for (const service of ['postgres:', 'redis:', 'migrate:', 'api:', 'worker:', 'web:']) {
    assert.match(compose, new RegExp(`^  ${service}`, 'm'), service);
  }
  assert.match(compose, /service_completed_successfully/);
  assert.match(compose, /restart: unless-stopped/);
  assert.match(compose, /uploads:\/app\/apps\/api\/uploads/);
  assert.match(compose, /plugins:\/app\/apps\/api\/plugins/);
  assert.match(compose, /themes-store:\/app\/apps\/api\/themes-store/);
  assert.match(compose, /WEB_ORIGIN: \$\{WEB_ORIGIN:\?/);
  assert.match(compose, /API_PUBLIC_URL: \$\{API_PUBLIC_URL:\?/);
  assert.match(compose, /WEBAUTHN_RP_ID: \$\{WEBAUTHN_RP_ID:-/);
  assert.match(compose, /SMTP_SECURE:/);
  assert.match(compose, /127\.0\.0\.1/);
  assert.match(compose, /db\/migrate\.ts/);
  assert.match(compose, /dist\/worker\.js/);
});

test('pack never includes secret files and refuses to overwrite without --force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'op-pack-secret-'));
  await main(['plugin', 'hello-secret', dir], captureIo());
  writeFileSync(join(dir, '.env'), 'JWT_SECRET=leak\n');
  writeFileSync(join(dir, 'key.pem'), 'leak\n');
  writeFileSync(join(dir, '.npmrc'), '//registry.npmjs.org/:_authToken=leak\n');
  writeFileSync(join(dir, 'backup.sql'), 'leak\n');
  const out = join(dir, 'hello-secret.zip');
  const packed = packPackage(dir, out);
  const zipText = readFileSync(out).toString('latin1');
  assert.equal(zipText.includes('leak'), false);
  assert.equal(zipText.includes('.env'), false);
  assert.equal(packed.files, 2); // plugin.json + index.js only
  assert.throws(() => packPackage(dir, out), /already exists.*--force/);
  const repacked = packPackage(dir, out, true);
  assert.equal(repacked.files, 2); // the previous zip is not packed into itself
});

test('validate rejects Windows path escapes and symlinked entry files', async () => {
  assert.equal(isSafePackagePath('index.js'), true);
  assert.equal(isSafePackagePath('lib/index.js'), true);
  assert.equal(isSafePackagePath('..\\evil.js'), false);
  assert.equal(isSafePackagePath('C:\\evil.js'), false);
  assert.equal(isSafePackagePath('/etc/passwd'), false);
  assert.equal(isSafePackagePath('a/../b.js'), false);
  const dir = mkdtempSync(join(tmpdir(), 'op-validate-'));
  await main(['plugin', 'hello-validate', dir], captureIo());
  const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
  manifest.main = '..\\outside.js';
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest));
  assert.match(validatePackage(dir).errors.join('\n'), /Invalid "main" path/);
  manifest.main = 'linked.js';
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest));
  symlinkSync(join(dir, 'index.js'), join(dir, 'linked.js'));
  assert.match(validatePackage(dir).errors.join('\n'), /symbolic link/);
});

test('writeNew refuses to write through symlinks, even with force', () => {
  const dir = mkdtempSync(join(tmpdir(), 'op-writenew-'));
  const outside = mkdtempSync(join(tmpdir(), 'op-outside-'));
  writeFileSync(join(outside, 'target.txt'), 'original');
  symlinkSync(join(outside, 'target.txt'), join(dir, 'plugin.json'));
  assert.throws(() => writeNew(dir, { 'plugin.json': 'pwned' }, true), /symbolic link/);
  assert.equal(readFileSync(join(outside, 'target.txt'), 'utf8'), 'original');
  symlinkSync(outside, join(dir, 'templates'));
  assert.throws(() => writeNew(dir, { 'templates/layout.html': 'pwned' }, true), /symbolic link/);
  assert.equal(exists(join(outside, 'layout.html')), false);
});

test('copy is an allowlist: stray checkout files and secrets are not copied', () => {
  const source = mkdtempSync(join(tmpdir(), 'op-allow-src-'));
  const dest = mkdtempSync(join(tmpdir(), 'op-allow-dst-'));
  mkdirSync(join(source, 'apps/api'), { recursive: true });
  writeFileSync(join(source, 'README.md'), 'hello\n');
  writeFileSync(join(source, 'notes.txt'), 'private notes\n');
  writeFileSync(join(source, 'backup.sql'), 'dump\n');
  writeFileSync(join(source, 'id_rsa'), 'key\n');
  writeFileSync(join(source, '.npmrc'), 'token\n');
  writeFileSync(join(source, 'apps/api/package.json'), '{}\n');
  writeFileSync(join(source, 'apps/api/secret.pem'), 'key\n');
  writeFileSync(join(source, 'apps/api/.env.local'), 'SECRET=1\n');
  copyTree(source, dest);
  assert.equal(exists(join(dest, 'README.md')), true);
  assert.equal(exists(join(dest, 'apps/api/package.json')), true);
  for (const stray of ['notes.txt', 'backup.sql', 'id_rsa', '.npmrc', 'apps/api/secret.pem', 'apps/api/.env.local']) {
    assert.equal(exists(join(dest, stray)), false, stray);
  }
  assert.equal(isSecretFile('apps/api/db/migrations/001_init.sql'), false);
  assert.equal(isSecretFile('backup.sql'), true);
  assert.equal(shouldSkipFile('.env.production'), true);
  assert.equal(envQuote('pa$$word'), '"pa\\$\\$word"');
});

test('cancellation leaves a pre-existing empty directory in place', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'op-abort-keep-'));
  const dest = join(parent, 'site');
  mkdirSync(dest);
  const abort = new AbortController();
  await assert.rejects(
    () =>
      main(['--yes', '--skip-install', dest], captureIo(), {
        signal: abort.signal,
        onFile() {
          abort.abort();
        },
      }),
    (error) => error.code === 'CANCELLED',
  );
  assert.equal(exists(dest), true);
});

// ---- site operations CLI (lib/site-cli.mjs) ----

const SITE_ENV = { OPENPRESS_URL: 'http://localhost:4000', OPENPRESS_API_KEY: 'opk_testsecret123' };

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const call = {
      url,
      path: parsed.pathname + parsed.search,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    for (const [method, pattern, reply] of routes) {
      const matches = pattern instanceof RegExp ? pattern.test(call.path) : call.path === pattern;
      if (call.method === method && matches) {
        const { status = 200, body = null } = typeof reply === 'function' ? reply(call) : reply;
        return new Response(body === null ? '' : JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return new Response(JSON.stringify({ message: `no fake route for ${call.method} ${call.path}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, fetchImpl };
}

function siteIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    log: (message) => out.push(String(message)),
    error: (message) => err.push(String(message)),
  };
}

test('site: parseSiteArgs routes commands and rejects bad usage', () => {
  assert.deepEqual(parseSiteArgs(['plugin', 'list', '--json']).command, 'plugin list');
  assert.deepEqual(parseSiteArgs(['search-replace', 'a', 'b']).flags.apply, undefined);
  assert.equal(parseSiteArgs(['content', 'list', '--type', 'post']).flags.type, 'POST');
  assert.equal(parseSiteArgs(['--help']).command, 'help');
  assert.throws(() => parseSiteArgs(['plugin', 'frobnicate']), /Unknown command/);
  assert.throws(() => parseSiteArgs(['plugin', 'activate']), /Usage: openpress plugin activate/);
  assert.throws(() => parseSiteArgs(['plugin', 'list', '--apply']), /does not apply/);
  assert.throws(() => parseSiteArgs(['search-replace', 'same', 'same']), /identical/);
  assert.throws(() => parseSiteArgs(['search-replace', 'a', 'b', '--apply', '--dry-run']), /either --apply or --dry-run/);
  assert.throws(() => parseSiteArgs(['cron', 'run', 'some-hook']), /Usage: openpress cron run/);
  assert.throws(() => parseSiteArgs(['content', 'list', '--status', 'NOPE']), /--status must be one of/);
  assert.throws(() => parseSiteArgs(['plugin', 'list', '--bogus']), /Unknown option/);
  try {
    parseSiteArgs(['bogus']);
    assert.fail('should have thrown');
  } catch (error) {
    assert.equal(error.exitCode, 2);
  }
});

test('site: URL normalization and auth headers', () => {
  assert.equal(normalizeApiBase('http://localhost:4000'), 'http://localhost:4000/api');
  assert.equal(normalizeApiBase('https://example.com/api/'), 'https://example.com/api');
  assert.equal(normalizeApiBase('https://example.com/blog'), 'https://example.com/blog/api');
  assert.throws(() => normalizeApiBase('ftp://example.com'), /http/);
  assert.throws(() => normalizeApiBase('http://user:pass@example.com'), /credentials/);
  assert.deepEqual(buildAuthHeaders({ OPENPRESS_API_KEY: 'opk_abc' }), { authorization: 'Bearer opk_abc' });
  assert.deepEqual(buildAuthHeaders({ OPENPRESS_USER: 'admin', OPENPRESS_APP_PASSWORD: 'pw' }), {
    authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}`,
  });
  assert.equal(buildAuthHeaders({}), null);
  assert.throws(() => buildAuthHeaders({ OPENPRESS_API_KEY: 'not-a-key' }), /opk_/);
  assert.throws(() => buildAuthHeaders({ OPENPRESS_USER: 'admin' }), /both/);
  assert.throws(
    () => buildAuthHeaders({ OPENPRESS_API_KEY: 'opk_abc', OPENPRESS_USER: 'a', OPENPRESS_APP_PASSWORD: 'b' }),
    /either/,
  );
  const config = resolveSiteConfig(SITE_ENV, {});
  const { url, init } = buildRequest(config, 'GET', '/content', { query: { page: 2, search: '' } });
  assert.equal(url, 'http://localhost:4000/api/content?page=2');
  assert.equal(init.headers.authorization, 'Bearer opk_testsecret123');
});

test('site: plugin list/activate/deactivate use list + toggle idempotently', async () => {
  const plugins = [
    { id: 'hello', name: 'Hello', version: '1.0.0', enabled: false, loaded: false },
    { id: 'world', name: 'World', version: '2.0.0', enabled: true, loaded: true },
  ];
  const { calls, fetchImpl } = fakeFetch([
    ['GET', '/api/plugins', { body: plugins }],
    ['PATCH', '/api/plugins/hello/toggle', { body: { id: 'hello', enabled: true, loaded: true } }],
  ]);
  const io = siteIo();
  await siteMain(['plugin', 'list'], io, { env: SITE_ENV, fetch: fetchImpl });
  assert.match(io.out.join('\n'), /hello\s+Hello\s+1\.0\.0\s+no/);
  assert.equal(calls[0].headers.authorization, 'Bearer opk_testsecret123');

  const activated = await runSiteCommand(parseSiteArgs(['plugin', 'activate', 'hello']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.equal(activated.data.changed, true);
  // Already active: no second toggle call.
  const before = calls.length;
  const again = await runSiteCommand(parseSiteArgs(['plugin', 'activate', 'world']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.equal(again.data.changed, false);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
  assert.equal(calls.length, before + 1); // only the list read
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['plugin', 'activate', 'missing']), { env: SITE_ENV, fetch: fetchImpl }),
    /not installed/,
  );
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['plugin', 'delete', 'hello']), { env: SITE_ENV, fetch: fetchImpl }),
    /--yes/,
  );
});

test('site: plugin install-zip stages then commits multipart', async () => {
  const { calls, fetchImpl } = fakeFetch([
    [
      'POST',
      '/api/plugins/stage',
      { body: { token: 'tok-1', manifest: { id: 'hello', version: '1.0.0' }, signatureStatus: 'unsigned', permissions: [] } },
    ],
    ['POST', '/api/plugins/stage/tok-1/commit', { body: { id: 'hello', version: '1.0.0' } }],
  ]);
  const result = await runSiteCommand(parseSiteArgs(['plugin', 'install-zip', '/tmp/hello.zip']), {
    env: SITE_ENV,
    fetch: fetchImpl,
    readFile: () => Buffer.from('PK fake zip'),
  });
  assert.match(result.human, /Installed plugin hello 1\.0\.0/);
  assert.equal(calls[0].body instanceof FormData, true);
  assert.equal(calls[0].headers['content-type'], undefined);
  assert.equal(calls[1].path, '/api/plugins/stage/tok-1/commit');
  await assert.rejects(
    () =>
      runSiteCommand(parseSiteArgs(['plugin', 'install-zip', '/tmp/hello.tar']), {
        env: SITE_ENV,
        fetch: fetchImpl,
        readFile: () => Buffer.from('x'),
      }),
    /\.zip/,
  );
});

test('site: theme list marks active, activate writes activeTheme option', async () => {
  const { calls, fetchImpl } = fakeFetch([
    ['GET', '/api/themes/installed', { body: [{ id: 'harbor', name: 'Harbor', version: '1.0.0' }] }],
    ['GET', '/api/settings', { body: { activeTheme: 'harbor', siteTitle: 'Site' } }],
    ['PUT', '/api/settings/option', { body: { key: 'activeTheme', value: 'default' } }],
  ]);
  const list = await runSiteCommand(parseSiteArgs(['theme', 'list']), { env: {}, fetch: fetchImpl });
  assert.equal(list.data.activeTheme, 'harbor');
  assert.match(list.human, /harbor\s+Harbor\s+1\.0\.0\s+yes/);
  assert.match(list.human, /default\s+Default \(built-in\)/);
  const activated = await runSiteCommand(parseSiteArgs(['theme', 'activate', 'default']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.match(activated.human, /Active theme is now default/);
  assert.deepEqual(calls.at(-1).body, { key: 'activeTheme', value: 'default' });
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['theme', 'activate', 'nope']), { env: SITE_ENV, fetch: fetchImpl }),
    /not installed/,
  );
});

test('site: user create invites without a password and never prints one', async () => {
  const { calls, fetchImpl } = fakeFetch([
    ['POST', '/api/users', (call) => ({ body: { id: 'u1', email: call.body.email, role: call.body.role ?? 'AUTHOR' } })],
    ['GET', /^\/api\/users\?/, { body: { items: [{ id: 'u9', email: 'ada@example.com', name: 'Ada', role: 'EDITOR' }], total: 1, page: 1, perPage: 50, totalPages: 1 } }],
    ['PATCH', '/api/users/u9', { body: { id: 'u9', email: 'ada@example.com' } }],
  ]);
  const invited = await runSiteCommand(
    parseSiteArgs(['user', 'create', 'ada@example.com', '--name', 'Ada', '--role', 'editor']),
    { env: SITE_ENV, fetch: fetchImpl },
  );
  assert.deepEqual(calls[0].body, { email: 'ada@example.com', name: 'Ada', role: 'EDITOR', invite: true });
  assert.match(invited.human, /invited by email/);

  const env = { ...SITE_ENV, OPENPRESS_NEW_PASSWORD: 'correct horse battery' };
  const reset = await runSiteCommand(parseSiteArgs(['user', 'reset-password', 'ada@example.com']), {
    env,
    fetch: fetchImpl,
  });
  assert.deepEqual(calls.at(-1).body, { password: 'correct horse battery' });
  assert.doesNotMatch(reset.human, /correct horse/);
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['user', 'reset-password', 'u9']), { env: SITE_ENV, fetch: fetchImpl }),
    /OPENPRESS_NEW_PASSWORD/,
  );
});

test('site: option get/set typing and private-key honesty', async () => {
  assert.equal(parseOptionValue('10'), 10);
  assert.equal(parseOptionValue('10', 'string'), '10');
  assert.equal(parseOptionValue('true'), true);
  assert.deepEqual(parseOptionValue('{"a":1}'), { a: 1 });
  assert.equal(parseOptionValue('Hello'), 'Hello');
  const { calls, fetchImpl } = fakeFetch([
    ['GET', '/api/settings', { body: { siteTitle: 'My Site', postsPerPage: 10 } }],
    ['GET', '/api/settings/registry', { body: [{ key: 'adminEmail', defaultValue: '' }] }],
    ['PUT', '/api/settings/option', (call) => ({ body: { key: call.body.key, value: call.body.value } })],
  ]);
  const got = await runSiteCommand(parseSiteArgs(['option', 'get', 'siteTitle']), { env: {}, fetch: fetchImpl });
  assert.equal(got.human, 'My Site');
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['option', 'get', 'adminEmail']), { env: SITE_ENV, fetch: fetchImpl }),
    /not exposed/,
  );
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['option', 'get', 'nope']), { env: SITE_ENV, fetch: fetchImpl }),
    /not registered/,
  );
  const set = await runSiteCommand(parseSiteArgs(['option', 'set', 'postsPerPage', '25']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.deepEqual(calls.at(-1).body, { key: 'postsPerPage', value: 25 });
  assert.equal(set.human, 'postsPerPage = 25');
});

test('site: cron, maintenance, backup step-up and health', async () => {
  const { calls, fetchImpl } = fakeFetch([
    ['GET', '/api/cron', { body: [{ id: 'c1', hook: 'publish_due', nextRunAt: '2026-01-01T00:00:00Z', intervalSeconds: 60, attempts: 0, lastError: null }] }],
    ['POST', '/api/cron/run', { body: { ran: 2 } }],
    ['GET', '/api/ops/maintenance', { body: { enabled: false, message: 'x', retryAfterSeconds: 3600, bypass: false } }],
    ['POST', '/api/ops/maintenance', (call) => ({ body: { enabled: call.body.enabled, message: call.body.message ?? 'm', retryAfterSeconds: 3600 } })],
    ['POST', '/api/ops/backup', { body: { id: 'b1', kind: 'manual', sizeBytes: 1234, createdAt: '2026-01-01T00:00:00Z' } }],
    ['GET', '/api/health', { body: { ok: true, service: 'openpress-api' } }],
    ['GET', '/api/ops/health/checks', { body: { status: 'good', checks: [{ id: 'database', label: 'Database', status: 'good', detail: 'PostgreSQL responded.' }] } }],
  ]);
  const cron = await runSiteCommand(parseSiteArgs(['cron', 'list']), { env: SITE_ENV, fetch: fetchImpl });
  assert.match(cron.human, /publish_due/);
  const ran = await runSiteCommand(parseSiteArgs(['cron', 'run']), { env: SITE_ENV, fetch: fetchImpl });
  assert.match(ran.human, /Ran 2 due/);
  const on = await runSiteCommand(parseSiteArgs(['maintenance', 'on', '--message', 'Back soon', '--retry-after', '600']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.deepEqual(calls.find((c) => c.path === '/api/ops/maintenance' && c.method === 'POST').body, {
    enabled: true,
    message: 'Back soon',
    retryAfterSeconds: 600,
  });
  assert.match(on.human, /Maintenance mode is ON/);
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['backup', 'create']), { env: SITE_ENV, fetch: fetchImpl }),
    /step-up/,
  );
  const backup = await runSiteCommand(parseSiteArgs(['backup', 'create']), {
    env: { ...SITE_ENV, OPENPRESS_TOTP_CODE: '123456' },
    fetch: fetchImpl,
  });
  assert.deepEqual(calls.at(-1).body, { code: '123456' });
  assert.match(backup.human, /Created backup b1/);
  assert.doesNotMatch(backup.human, /123456/);
  const io = siteIo();
  await siteMain(['health', '--json'], io, { env: SITE_ENV, fetch: fetchImpl });
  const parsed = JSON.parse(io.out.join('\n'));
  assert.equal(parsed.health.ok, true);
  assert.equal(parsed.checks.status, 'good');
});

test('site: content export paginates and refuses to overwrite', async () => {
  const page = (items, totalPages) => ({ body: { items, total: 3, page: 1, perPage: 100, totalPages } });
  const { calls, fetchImpl } = fakeFetch([
    ['GET', /page=1/, page([{ id: '1' }, { id: '2' }], 2)],
    ['GET', /page=2/, page([{ id: '3' }], 2)],
  ]);
  const written = [];
  const result = await runSiteCommand(parseSiteArgs(['content', 'export', '/tmp/out.json', '--type', 'POST']), {
    env: SITE_ENV,
    fetch: fetchImpl,
    exists: () => false,
    writeFile: (file, text) => written.push([file, text]),
  });
  assert.equal(result.data.total, 3);
  assert.equal(JSON.parse(written[0][1]).items.length, 3);
  assert.match(calls[0].path, /type=POST/);
  await assert.rejects(
    () =>
      runSiteCommand(parseSiteArgs(['content', 'export', '/tmp/out.json']), {
        env: SITE_ENV,
        fetch: fetchImpl,
        exists: () => true,
        writeFile: () => {},
      }),
    /already exists/,
  );
});

test('site: search-replace is a dry run by default and applies on --apply', async () => {
  const items = [
    {
      id: '1',
      slug: 'hello',
      type: 'POST',
      title: 'Old brand news',
      excerpt: 'Old brand',
      blocks: [{ type: 'paragraph', text: 'Visit Old brand and Old brand again' }],
      seo: { description: 'Old brand' },
    },
    { id: '2', slug: 'secret', type: 'POST', title: 'Old brand', passwordRequired: true, blocks: [] },
    { id: '3', slug: 'plain', type: 'PAGE', title: 'Nothing here', blocks: [] },
  ];
  const plan = planSearchReplace(items, 'Old brand', 'New brand');
  assert.equal(plan.totalOccurrences, 5);
  assert.equal(plan.skipped, 1);
  assert.equal(plan.changes[0].patch.title, 'New brand news');
  assert.equal(items[0].title, 'Old brand news'); // input not mutated

  const { calls, fetchImpl } = fakeFetch([
    ['GET', /^\/api\/content\?/, { body: { items, total: 3, page: 1, perPage: 100, totalPages: 1 } }],
    ['PATCH', '/api/content/1', { body: { id: '1' } }],
  ]);
  const dry = await runSiteCommand(parseSiteArgs(['search-replace', 'Old brand', 'New brand']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.equal(dry.data.dryRun, true);
  assert.match(dry.human, /Dry run: 5 occurrence\(s\) in 1 of 3/);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0);

  const applied = await runSiteCommand(parseSiteArgs(['search-replace', 'Old brand', 'New brand', '--apply']), {
    env: SITE_ENV,
    fetch: fetchImpl,
  });
  assert.equal(applied.data.applied, 1);
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.body.blocks[0].text, 'Visit New brand and New brand again');
  assert.equal('slug' in patch.body, false);
});

test('site: errors are clear, non-zero and never leak secrets', async () => {
  const { fetchImpl } = fakeFetch([
    ['GET', '/api/plugins', { status: 403, body: { message: 'API key scope does not allow this request' } }],
  ]);
  const io = siteIo();
  await assert.rejects(
    () => siteMain(['plugin', 'list'], io, { env: SITE_ENV, fetch: fetchImpl }),
    (error) => {
      assert.ok(error instanceof SiteCliError);
      assert.match(error.message, /GET \/plugins failed \(403\)/);
      assert.match(error.message, /scope/);
      assert.doesNotMatch(error.message, /opk_testsecret123/);
      return true;
    },
  );
  // No credentials for an admin command: fail before any request.
  await assert.rejects(
    () => runSiteCommand(parseSiteArgs(['cron', 'list']), { env: {}, fetch: fetchImpl }),
    /needs credentials/,
  );
  // Unreachable API.
  await assert.rejects(
    () =>
      runSiteCommand(parseSiteArgs(['health']), {
        env: {},
        fetch: async () => {
          throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') });
        },
      }),
    /Could not reach the OpenPress API at http:\/\/localhost:4000\/api.*ECONNREFUSED/,
  );
  // Cache flush calls the ops endpoint.
  const flush = fakeFetch([
    ['POST', /^\/api\/ops\/cache\/flush$/, { body: { flushed: true, transientsDeleted: 3 } }],
  ]);
  const flushed = await runSiteCommand(parseSiteArgs(['cache', 'flush']), {
    env: SITE_ENV,
    fetch: flush.fetchImpl,
  });
  assert.match(flushed.human, /3 transients deleted/);
});

test('site: --json list output is parseable and app-password auth is Basic', async () => {
  const { calls, fetchImpl } = fakeFetch([
    ['GET', /^\/api\/users\?/, { body: { items: [{ id: 'u1', email: 'a@example.com', name: 'A', role: 'ADMIN' }], total: 1, page: 1, perPage: 50, totalPages: 1 } }],
  ]);
  const io = siteIo();
  await siteMain(['user', 'list', '--json'], io, {
    env: { OPENPRESS_USER: 'admin', OPENPRESS_APP_PASSWORD: 'app pw' },
    fetch: fetchImpl,
  });
  assert.equal(JSON.parse(io.out.join('\n')).items[0].email, 'a@example.com');
  assert.equal(calls[0].headers.authorization, `Basic ${Buffer.from('admin:app pw').toString('base64')}`);
  assert.doesNotMatch(io.out.join('\n'), /app pw/);
});
