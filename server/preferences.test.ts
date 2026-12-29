import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { buildEnvironment, clearStaging, installPreferences, readPreferences, type PreferencesOptions } from './preferences.js';
import { run, type Run } from './dev-updates.js';
import { SOURCE_DIRECTORIES, STAMP, fingerprint, lockHash, writeStamp } from './build-fingerprint.js';
import { chmod, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { defaultPreferences, UPDATE_BUSY_MESSAGE } from '../shared/preferences.js';
import { taskRegistry } from './tasks.js';

async function fixture(t: TestContext, legacy?: unknown, options: PreferencesOptions = {}, busy = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-preferences-'));
  const store = new Store(root); const app = express(); app.use(express.json({ limit: '1mb' }));
  const topics: string[] = [];
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed(topic) { topics.push(topic); }, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => busy,
    async submit() { throw new Error('This fixture does not run an SDK.'); }, async approve() { return false; }, async review() { return { status: 'denied', input: {} }; },
  };
  if (legacy !== undefined) {
    store.db.exec('CREATE TABLE IF NOT EXISTS preferences_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    store.db.prepare("INSERT INTO preferences_settings VALUES('global',?)").run(JSON.stringify(legacy));
  }
  if (busy) store.create('claude');
  const service = installPreferences(context, options);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const patch = (body: unknown) => fetch(`${base}/api/preferences`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { context, base, patch, topics };
}

test('clearing staging removes only local-update-* folders and does nothing when the staging root is missing', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-staging-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  await clearStaging(checkout);
  assert.deepEqual(await readdir(checkout), [], 'no .local-update is created');
  const parent = path.join(checkout, '.local-update');
  await mkdir(path.join(parent, 'local-update-a', 'dist'), { recursive: true });
  await writeFile(path.join(parent, 'local-update-a', 'dist', 'big.bin'), 'x');
  await mkdir(path.join(parent, 'local-update-b'));
  await mkdir(path.join(parent, 'keep-me'));
  await writeFile(path.join(parent, 'notes.txt'), 'keep');
  await mkdir(path.join(checkout, 'dist'));
  await clearStaging(checkout);
  assert.deepEqual((await readdir(parent)).sort(), ['keep-me', 'notes.txt']);
  assert.deepEqual((await readdir(checkout)).sort(), ['.local-update', 'dist']);
});

test('a staging folder that cannot be removed is warned about and skipped; the others are still cleared', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-staging-'));
  const parent = path.join(checkout, '.local-update');
  const locked = path.join(parent, 'local-update-a');
  t.after(async () => { await chmod(locked, 0o700).catch(() => undefined); await rm(checkout, { recursive: true, force: true }); });
  await mkdir(locked, { recursive: true });
  await writeFile(path.join(locked, 'x.bin'), 'x');
  await mkdir(path.join(parent, 'local-update-b'));
  await chmod(locked, 0o500); // children cannot be unlinked
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message); });
  await clearStaging(checkout);
  assert.deepEqual((await readdir(parent)).sort(), ['local-update-a'], 'the removable folder is gone, the locked one stays');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /local-update-a/);
});

test('preferences saved before desktop/sound/timezone fields existed still load and keep their values', async t => {
  const legacy = {
    theme: 'dark', locale: 'en', notifications: { enabled: false, completed: true, approval: false, badge: true },
    quickChatShortcut: 'Alt+Shift+Q', sound: { enabled: false, tone: 'marimba' }, speech: { enabled: true, autoSpeak: true, language: 'en-US', voice: '', rate: 1.2 }, budget: { monthlyUsd: 5, monthlyTokens: null },
  };
  const { context, base, patch } = await fixture(t, legacy);
  const loaded = await (await fetch(`${base}/api/preferences`)).json();
  assert.equal(loaded.theme, 'dark');
  assert.equal(loaded.quickChatShortcut, 'Alt+Shift+Q');
  assert.deepEqual(loaded.sound, { enabled: false }, 'retired tone and speech fields are dropped');
  assert.equal('speech' in loaded, false);
  assert.equal(loaded.captureShortcut, defaultPreferences.captureShortcut);
  assert.equal(loaded.spellCheck, true);
  assert.equal(loaded.timezone, '');
  assert.equal(loaded.hardwareAcceleration, true);
  const response = await patch({ sound: { enabled: true }, timezone: 'Asia/Seoul' });
  assert.equal(response.status, 200);
  const saved = readPreferences(context);
  assert.deepEqual(saved.sound, { enabled: true });
  assert.equal(saved.timezone, 'Asia/Seoul');
  assert.equal(saved.notifications.enabled, false);
});

test('conflicting shortcuts, malformed sound settings and invalid timezones are rejected without changing saved preferences', async t => {
  const { context, patch } = await fixture(t);
  assert.equal((await patch({ quickChatShortcut: 'CmdOrCtrl+Shift+K', captureShortcut: 'shift+CommandOrControl+k' })).status, 400);
  assert.equal((await patch({ sound: { enabled: 'loud' } })).status, 400);
  assert.equal((await patch({ timezone: 'Mars/Olympus_Mons' })).status, 400);
  assert.equal((await patch({ hardwareAcceleration: 'off' })).status, 400);
  assert.deepEqual(readPreferences(context), defaultPreferences);
  assert.equal((await patch({ captureShortcut: '', hardwareAcceleration: false, spellCheck: false })).status, 200);
  assert.equal(readPreferences(context).captureShortcut, '');
  assert.equal(readPreferences(context).hardwareAcceleration, false);
});

test('a commit pushed to main shows as an update, and is not pulled while its CI failed or a bot is busy', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'my-bot-dev-channel-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => run('git', args, cwd).then(out => out.trim());
  const origin = path.join(base, 'origin.git'), checkout = path.join(base, 'app'), developer = path.join(base, 'developer');
  await run('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin], base);
  await run('git', ['clone', '--quiet', origin, checkout], base);
  for (const entry of SOURCE_DIRECTORIES) { await mkdir(path.join(checkout, entry)); await writeFile(path.join(checkout, entry, 'x.ts'), entry); }
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), file === 'package.json' ? '{"version":"1.0.0"}' : '{}');
  for (const dir of [checkout]) { await git(dir, 'config', 'user.email', 't@example.com'); await git(dir, 'config', 'user.name', 'T'); }
  await git(checkout, 'switch', '--quiet', '-C', 'main');
  await git(checkout, 'add', '.'); await git(checkout, 'commit', '--quiet', '-m', 'first'); await git(checkout, 'push', '--quiet', 'origin', 'main');
  await run('git', ['clone', '--quiet', '--branch', 'main', origin, developer], base);
  await git(developer, 'config', 'user.email', 't@example.com'); await git(developer, 'config', 'user.name', 'T');
  await writeFile(path.join(developer, 'server', 'x.ts'), 'changed'); await git(developer, 'commit', '--quiet', '-am', '새 기능'); await git(developer, 'push', '--quiet', 'origin', 'main');
  const pushed = await git(developer, 'rev-parse', 'HEAD');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  let conclusion = 'failure';
  let windows = true;
  let offline = false;
  const exec: Run = async (command, args, cwd) => {
    if (offline && args[0] === 'rev-list') throw new Error('inspection failed');
    if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') return 'https://github.com/sj00c/my-agent.git';
    if (command === 'gh') return JSON.stringify({ check_runs: (windows ? ['check', 'check-windows'] : ['check']).map(name => ({
      name, status: 'completed', conclusion, app: { slug: 'github-actions' }, check_suite: { id: 1 },
    })) });
    return run(command, args, cwd);
  };
  const apply = (url: string) => fetch(`${url}/api/preferences/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });

  // A stand-in for npm that fails at once: the build step is not what this test checks, and a real npm is slow and may outlive the test.
  const fakeNpm = path.join(base, 'fake-npm.mjs');
  await writeFile(fakeNpm, 'process.exit(1);');
  const npm = [process.execPath, fakeNpm];
  const idle = await fixture(t, undefined, { root: checkout, run: exec, npm });
  const status = await (await fetch(`${idle.base}/api/preferences/update/check`, { method: 'POST' })).json();
  assert.equal(status.state, 'available');
  assert.equal(status.git.behind, 1);
  assert.equal(status.git.target.sha, pushed);
  assert.equal(status.git.incoming[0].subject, '새 기능');
  assert.equal(status.git.ci, 'failure');
  const refused = await apply(idle.base);
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /CI가 실패/);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);

  // Every check that changes what the header button shows tells the open windows, whichever path ran it: the windows
  // reload the status only on this event, so a change one check saw and the next timer tick did not would never show.
  const recheck = async () => { idle.topics.length = 0; return (await fetch(`${idle.base}/api/preferences/update/check`, { method: 'POST' })).json() as Promise<{ git: { ci: string } }>; };
  assert.equal((await recheck()).git.ci, 'failure');
  assert.deepEqual(idle.topics, [], 'an unchanged result is not announced');
  offline = true;
  assert.equal((await fetch(`${idle.base}/api/preferences/update/check`, { method: 'POST' })).status, 500);
  const failed = await (await fetch(`${idle.base}/api/preferences/update/status`)).json();
  assert.equal(failed.state, 'check-failed');
  assert.match(failed.message, /inspection failed/);
  assert.deepEqual(idle.topics, ['local-update']);
  offline = false;
  conclusion = 'success';
  windows = false;
  assert.equal((await recheck()).git.ci, 'none');
  assert.equal((await apply(idle.base)).status, 409);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head, 'missing Windows CI cannot advance the checkout');
  windows = true;
  assert.equal((await recheck()).git.ci, 'success');
  assert.deepEqual(idle.topics, ['local-update'], 'CI passing is announced even though no timer tick saw it');

  const busy = await fixture(t, undefined, { root: checkout, run: exec, npm }, true);
  const busyReply = await apply(busy.base);
  assert.equal(busyReply.status, 409);
  assert.equal((await busyReply.json()).error, UPDATE_BUSY_MESSAGE, 'the header button and the desktop match this text to wait without an error dialog');
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head, 'nothing is pulled while a bot is working');

  // CI passed and no bot is busy: fast-forward, then the (here failing) build starts.
  const started = await apply(idle.base);
  assert.equal(started.status, 202);
  assert.equal((await started.json()).git.behind, 0);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), pushed);
  // Let the failing build finish: an open staging folder cannot be removed on Windows.
  let build: { state: string } = { state: 'building' };
  for (let i = 0; i < 200 && build.state === 'building'; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    build = await (await fetch(`${idle.base}/api/preferences/update/status`)).json() as typeof build;
  }
  assert.equal(build.state, 'failed');
});

test('the update check compares the checkout with the build this process started from, ignoring test files', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-running-build-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const entry of [...SOURCE_DIRECTORIES, 'dist']) await mkdir(path.join(checkout, entry));
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), file === 'package.json' ? '{"version":"1.0.0"}' : '{}');
  await writeFile(path.join(checkout, 'server', 'app.ts'), 'v1');
  await writeStamp(checkout, { source: await fingerprint(checkout, false), build: 'running-build', lock: 'lock' });
  const app = await fixture(t, undefined, { root: checkout });
  const check = async () => (await fetch(`${app.base}/api/preferences/update/check`, { method: 'POST' })).json() as Promise<{ state: string }>;
  assert.equal((await check()).state, 'current');
  await writeFile(path.join(checkout, 'server', 'app.test.ts'), 'a new test');
  assert.equal((await check()).state, 'current', 'a test-only change does not ask for a rebuild');
  await writeFile(path.join(checkout, 'server', 'app.ts'), 'v2');
  // Rebuilding dist/ by hand while the app runs does not make the running app current.
  await writeStamp(checkout, { source: await fingerprint(checkout, false), build: 'rebuilt-on-disk', lock: 'lock' });
  assert.equal((await check()).state, 'available');
});

test('the staged update build gets scripts/ like npm run build in the checkout, and a failed build shows the end of its output', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-staged-build-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const entry of [...SOURCE_DIRECTORIES, 'node_modules']) await mkdir(path.join(checkout, entry));
  for (const file of ['package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), '{}');
  // Like the real build: a prebuild step and a build step that both live in scripts/.
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0', scripts: { 'prebuild:bundles': 'node scripts/prebuild.mjs', 'build:bundles': 'node scripts/build.mjs' } }));
  await writeFile(path.join(checkout, 'scripts', 'prebuild.mjs'), "console.log('prebuild ran');");
  await writeFile(path.join(checkout, 'scripts', 'build.mjs'), "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist/web', { recursive: true }); mkdirSync('dist/desktop', { recursive: true }); writeFileSync('dist/server.js', '');\nconsole.error('\\u001b[31mserver/x.ts(1,1): error TS2304: Cannot find name boom.\\u001b[0m'); process.exit(Number(process.argv[2] ?? 0));");
  await writeFile(path.join(checkout, 'server', 'app.ts'), 'v1');
  const notGit: Run = async () => { throw new Error('not a git checkout'); };
  const app = await fixture(t, undefined, { root: checkout, run: notGit });
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      const status = await (await fetch(`${app.base}/api/preferences/update/status`)).json() as { state: string; message: string };
      if (status.state !== 'building') return status;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('build did not finish');
  };
  const apply = () => fetch(`${app.base}/api/preferences/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });

  assert.equal((await apply()).status, 202);
  assert.equal((await settle()).state, 'ready', 'scripts/ is copied, so the prebuild and build steps run');

  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0', scripts: { 'prebuild:bundles': 'node scripts/prebuild.mjs', 'build:bundles': 'node scripts/build.mjs 1' } }));
  assert.equal((await apply()).status, 202);
  const failed = await settle();
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /^Local build failed \(1\)\.\n/);
  assert.match(failed.message, /server\/x\.ts\(1,1\): error TS2304: Cannot find name boom\.$/, 'the compiler error is shown without colors');
});

test('an installed dev package is current until the published release advances, regardless of its local source fingerprint', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'managed-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of [...SOURCE_DIRECTORIES, 'dist']) await mkdir(path.join(root, dir));
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(root, file), '{"version":"1.0.0"}');
  const base = 'a'.repeat(40);
  let head = base;
  await writeFile(path.join(root, 'source.json'), JSON.stringify({ base }));
  await writeStamp(root, { source: 'different-dev-build', lock: 'lock', build: 'build' });
  const exec: Run = async (_cmd, args) => {
    if (args[0] === 'rev-parse') return head;
    if (args[0] === 'symbolic-ref') return 'main';
    if (args[0] === 'rev-list') return '0 0';
    return '';
  };
  const old = process.env.MYBOT_RESOURCES_DIR;
  const app = await (async () => {
    try {
      process.env.MYBOT_RESOURCES_DIR = root;
      return await fixture(t, undefined, { root, installed: root, run: exec, repackage: true });
    } finally {
      if (old === undefined) delete process.env.MYBOT_RESOURCES_DIR;
      else process.env.MYBOT_RESOURCES_DIR = old;
    }
  })();
  const check = async () => (await fetch(`${app.base}/api/preferences/update/check`, { method: 'POST' })).json();
  assert.equal((await check()).state, 'current');
  const repeated = await fetch(`${app.base}/api/preferences/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
  assert.equal(repeated.status, 409);
  assert.match(await repeated.text(), /이미 최신/);
  head = 'b'.repeat(40);
  assert.equal((await check()).state, 'available');
});

test('a changed package-lock.json installs fresh node_modules for the staged build, and a Windows folder app is repackaged from it', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-staged-install-'));
  const installed = await mkdtemp(path.join(tmpdir(), 'my-bot-installed-app-'));
  t.after(() => Promise.all([rm(checkout, { recursive: true, force: true }), rm(installed, { recursive: true, force: true })]));
  for (const entry of [...SOURCE_DIRECTORIES, 'node_modules']) await mkdir(path.join(checkout, entry));
  await writeFile(path.join(checkout, 'node_modules', 'old.txt'), 'installed for the previous lock');
  for (const file of ['tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), '{}');
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  await writeFile(path.join(checkout, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"new":{}}}');
  // npm and the Windows packager are stand-ins that record what they were asked to do.
  await writeFile(path.join(checkout, 'scripts', 'fake-npm.mjs'), `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync('npm-calls.txt', JSON.stringify({ args, nodeEnv: process.env.NODE_ENV ?? null, port: process.env.PORT ?? null }) + '\\n');
if (args[0] === 'ci') { mkdirSync('node_modules'); writeFileSync('node_modules/new.txt', 'installed for the new lock'); }
if (args[0] === 'run') { mkdirSync('dist/web', { recursive: true }); mkdirSync('dist/desktop', { recursive: true }); writeFileSync('dist/server.js', ''); }`);
  await writeFile(path.join(checkout, 'desktop', 'package.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('dist/native/My-bot-win32-' + process.arch, { recursive: true });
writeFileSync('package-args.json', JSON.stringify(process.argv.slice(2)));`);
  await mkdir(path.join(installed, 'dist'));
  await writeFile(path.join(installed, STAMP), JSON.stringify({ source: 'old', build: 'old', lock: 'lock-of-the-running-build' }));
  const previousPort = process.env.PORT;
  process.env.PORT = '4318';
  t.after(() => { if (previousPort === undefined) delete process.env.PORT; else process.env.PORT = previousPort; });
  const notGit: Run = async () => { throw new Error('not a git checkout'); };
  const app = await fixture(t, undefined, { root: checkout, installed, run: notGit, npm: [process.execPath, path.join(checkout, 'scripts', 'fake-npm.mjs')], repackage: true });
  const started = await fetch(`${app.base}/api/preferences/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
  assert.equal(started.status, 202);
  let status: { state: string; message: string } = { state: 'building', message: '' };
  for (let i = 0; i < 200 && status.state === 'building'; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    status = await (await fetch(`${app.base}/api/preferences/update/status`)).json() as typeof status;
  }
  assert.equal(status.state, 'ready', status.message);
  const staging = path.join(checkout, '.local-update', (await readdir(path.join(checkout, '.local-update')))[0]!);
  const calls = (await readFile(path.join(staging, 'npm-calls.txt'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[]; nodeEnv: string | null; port: string | null });
  assert.deepEqual(calls.map(call => call.args), [['ci', '--include=dev', '--no-audit', '--no-fund'], ['run', 'build:bundles']]);
  assert.deepEqual(calls.map(call => call.nodeEnv), [null, 'production'], 'devDependencies are installed; only the build runs as production');
  assert.deepEqual(calls.map(call => call.port), [null, null], "the server's own settings do not leak into the build");
  const modules = await lstat(path.join(staging, 'node_modules'));
  assert.ok(modules.isDirectory() && !modules.isSymbolicLink(), 'the staged build has its own node_modules, not a link to the old ones');
  assert.equal(await readFile(path.join(checkout, 'node_modules', 'old.txt'), 'utf8'), 'installed for the previous lock', 'the checkout keeps its modules until restart');
  assert.deepEqual(JSON.parse(await readFile(path.join(staging, 'package-args.json'), 'utf8')), ['--platform=win32', `--arch=${process.arch}`, `--source-checkout=${checkout}`, `--installed=${installed}`]);
  assert.equal(JSON.parse(await readFile(path.join(staging, STAMP), 'utf8')).lock, await lockHash(checkout));
});

test('an update whose web inputs did not change since the running build copies its web bundle and builds only the server and desktop', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-web-reuse-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const entry of [...SOURCE_DIRECTORIES, 'node_modules', 'dist/web', 'dist/desktop']) await mkdir(path.join(checkout, entry), { recursive: true });
  for (const file of ['tsconfig.json', 'vite.config.ts', 'package-lock.json']) await writeFile(path.join(checkout, file), '{}');
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  await writeFile(path.join(checkout, 'scripts', 'fake-npm.mjs'), `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
appendFileSync('npm-calls.txt', JSON.stringify(process.argv.slice(2)) + '\\n');
mkdirSync('dist/web', { recursive: true }); mkdirSync('dist/desktop', { recursive: true }); writeFileSync('dist/server.js', '');`);
  await writeFile(path.join(checkout, 'dist', 'web', 'index.html'), 'the running UI');
  await writeFile(path.join(checkout, 'dist', 'server.js'), '');
  // The running app is a clean build of HEAD.
  await writeStamp(checkout, { source: await fingerprint(checkout, false), build: await fingerprint(checkout, true), lock: await lockHash(checkout) });
  // A checkout on a branch that follows nothing: the update rebuilds HEAD. `web` is what git diff answers.
  let web: string | Error = '';
  const git: Run = async (_command, args) => {
    if (args[0] === 'rev-parse') return 'a'.repeat(40);
    if (args[0] === 'symbolic-ref') return 'feature';
    if (args[0] === 'status') return '';
    if (args[0] === 'log') return `${'a'.repeat(40)}\x1f2026-12-18T00:00:00Z\x1fhead`;
    if (args[0] === 'diff') { if (web instanceof Error) throw web; return web; }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const app = await fixture(t, undefined, { root: checkout, run: git, npm: [process.execPath, path.join(checkout, 'scripts', 'fake-npm.mjs')] });
  const update = async () => {
    assert.equal((await fetch(`${app.base}/api/preferences/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) })).status, 202);
    let status = { state: 'building', message: '' };
    for (let i = 0; i < 200 && status.state === 'building'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      status = await (await fetch(`${app.base}/api/preferences/update/status`)).json() as typeof status;
    }
    assert.equal(status.state, 'ready', status.message);
    const staging = path.join(checkout, '.local-update', (await readdir(path.join(checkout, '.local-update')))[0]!);
    return { npm: JSON.parse(await readFile(path.join(staging, 'npm-calls.txt'), 'utf8')) as string[], ui: await readFile(path.join(staging, 'dist', 'web', 'index.html'), 'utf8').catch(() => null) };
  };
  assert.deepEqual(await update(), { npm: ['run', 'build:node'], ui: 'the running UI' });
  web = 'web/src/App.tsx\n';
  assert.deepEqual(await update(), { npm: ['run', 'build:bundles'], ui: null }, 'a changed web input rebuilds the web bundle');
  web = new Error('fatal: bad object');
  assert.deepEqual(await update(), { npm: ['run', 'build:bundles'], ui: null }, 'a diff git cannot answer counts as changed');
});

test('a release version bump does not count as a package change, a dependency change does', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'my-bot-lock-hash-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = (version: string, express: string) => writeFile(path.join(directory, 'package-lock.json'), JSON.stringify({ name: 'my-bot', version, lockfileVersion: 3, packages: { '': { name: 'my-bot', version }, 'node_modules/express': { version: express } } }));
  await write('1.0.0', '5.1.0');
  const before = await lockHash(directory);
  await write('0.11.0', '5.1.0');
  assert.equal(await lockHash(directory), before);
  await write('0.11.0', '5.2.0');
  assert.notEqual(await lockHash(directory), before);
});

test('the staged build sees the OS basics npm needs on macOS and Windows, never the server settings', () => {
  assert.deepEqual(buildEnvironment({ electron_config_cache: 'cache', ELECTRON_RUN_AS_NODE: '1' }), { electron_config_cache: 'cache' });
  const env = buildEnvironment({ PATH: '/bin', Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', APPDATA: 'a', USERPROFILE: 'u', HTTPS_PROXY: 'p', PORT: '4318', AGENT_DESK_DATA_DIR: 'd', MYBOT_RESOURCES_DIR: 'r', ELECTRON_RUN_AS_NODE: '1', ANTHROPIC_API_KEY: 'secret' });
  assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'HTTPS_PROXY', 'PATH', 'Path', 'SystemRoot', 'USERPROFILE']);
});

test('the staged build copies every top-level folder the build reads', async () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const read = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'generated') await walk(full); continue; }
      if (!/\.(ts|tsx|mjs)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
      // Relative imports that climb to the repository root name the top-level folder they read.
      for (const match of (await readFile(full, 'utf8')).matchAll(/(?:from |import\()['"]((?:\.\.\/)+)([\w-]+)\//g)) {
        const target = path.resolve(path.dirname(full), match[1]!, match[2]!);
        if (path.dirname(target) === repo) read.add(match[2]!);
      }
    }
  };
  for (const dir of SOURCE_DIRECTORIES) await walk(path.join(repo, dir));
  const scripts = Object.values((JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts).join(' ');
  for (const match of scripts.matchAll(/(?:^|\s)([\w-]+)\/[\w.-]+\.(?:ts|mjs|sh)\b/g)) read.add(match[1]!);
  assert.deepEqual([...read].filter(dir => !SOURCE_DIRECTORIES.includes(dir)), [], 'a folder the build reads is missing from SOURCE_DIRECTORIES');
});


test('a finished mail-request turn gives its notification the request title and deadline, nothing else', async t => {
  const { context, base } = await fixture(t);
  const bot = context.store.create('claude').session;
  const registry = taskRegistry(context.store);
  const task = registry.ensureTask(bot.id, { kind: 'mail', key: 'mail:1', title: '기반구축사업 평가자료' });
  registry.updateTask(task.id, { deadline: '2026-11-27T09:00:00.000Z' });
  registry.bindTurn('mail-turn', task.id, bot.id);
  context.store.append(bot.id, 'mail-turn', { type: 'user', text: '[두레이 메일] 새 메일', source: 'mail' });
  context.store.append(bot.id, 'own-turn', { type: 'user', text: '이 메일 봐줘' });
  registry.bindTurn('own-turn', task.id, bot.id);
  const read = async (turnId?: string) => (await (await fetch(`${base}/api/preferences/notifications/${bot.id}${turnId ? `?turnId=${turnId}` : ''}`)).json()) as { enabled: boolean; mail: unknown };
  const readMail = async (turnId: string) => (await read(turnId)).mail;
  assert.deepEqual(await readMail('mail-turn'), { title: '기반구축사업 평가자료', deadline: '2026-11-27T09:00:00.000Z' });
  assert.equal((await read('own-turn')).mail, null, 'the user\'s own turn is a normal completion');
  assert.equal((await read()).mail, null);
  context.store.append(bot.id, 'alert-only', { type: 'user', text: '[두레이 메일] 공지', source: 'mail' });
  assert.equal((await read('alert-only')).mail, null, 'a mail that filed no request (e.g. a notice) is a normal completion');
  assert.equal(registry.listTasks().filter(entry => entry.kind === 'chat').length, 0, 'reading creates no chat folder');
});

test('the notification setting names the bot and what started the turn', async t => {
  const { context, base } = await fixture(t);
  const bot = context.store.create('claude').session;
  context.store.rename?.(bot.id, 'RE: 네이버 봇');
  const submissions: Record<string, { source?: 'user' | 'routine' | 'mail' | 'handoff'; label?: string }> = {
    'user-turn': { source: 'user' }, 'routine-turn': { source: 'routine', label: '아침 브리핑' },
    'mail-turn': { source: 'mail' }, 'handoff-turn': { source: 'handoff' },
  };
  context.submission = turnId => submissions[turnId];
  const read = async (id: string, turnId?: string) => (await fetch(`${base}/api/preferences/notifications/${id}${turnId ? `?turnId=${turnId}` : ''}`)).json() as Promise<Record<string, unknown>>;
  const cleaned = (await read(bot.id)).bot;
  assert.equal(cleaned, '네이버 봇');
  assert.deepEqual(await read(bot.id, 'user-turn'), { enabled: true, bot: cleaned, source: 'user', routine: null, mail: null, approval: null });
  assert.deepEqual(await read(bot.id, 'routine-turn'), { enabled: true, bot: cleaned, source: 'routine', routine: '아침 브리핑', mail: null, approval: null });
  assert.deepEqual(await read(bot.id, 'mail-turn'), { enabled: true, bot: cleaned, source: 'mail', routine: null, mail: null, approval: null });
  context.tools.set('mail_send', { title: '메일 보내기' } as never);
  const approval = async (tool: string) => (await (await fetch(`${base}/api/preferences/notifications/${bot.id}?tool=${tool}`)).json() as Record<string, unknown>).approval;
  assert.equal(await approval('mail_send'), '메일 보내기');
  assert.equal(await approval('unknown_tool'), 'unknown_tool');
  assert.equal((await read(bot.id, 'handoff-turn')).source, 'other');
  assert.equal((await read(bot.id, 'unknown-turn')).source, 'other');
  assert.equal((await read(bot.id)).source, 'other');
  const gone = await fetch(`${base}/api/preferences/notifications/deleted-bot`);
  assert.equal(gone.status, 404);
});
