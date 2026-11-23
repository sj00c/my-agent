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
import { installPreferences, readPreferences, type PreferencesOptions } from './preferences.js';
import { run, type Run } from './dev-updates.js';
import { SOURCE_DIRECTORIES, fingerprint, writeStamp } from './build-fingerprint.js';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { defaultPreferences } from '../shared/preferences.js';

async function fixture(t: TestContext, legacy?: unknown, options: PreferencesOptions = {}, busy = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-preferences-'));
  const store = new Store(root); const app = express(); app.use(express.json({ limit: '1mb' }));
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: () => undefined,
    onEvent: () => () => {}, isReady: () => true, isBusy: () => busy,
    async submit() { throw new Error('This fixture does not run an SDK.'); }, async approve() { return false; }, async review() { return { approved: false, input: {} }; },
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
  return { context, base, patch };
}

test('preferences saved before desktop/sound/timezone fields existed still load and keep their values', async t => {
  const legacy = {
    theme: 'dark', locale: 'en', notifications: { enabled: false, completed: true, approval: false, badge: true },
    quickChatShortcut: 'Alt+Shift+Q', speech: { enabled: true, autoSpeak: true, language: 'en-US', voice: '', rate: 1.2 }, budget: { monthlyUsd: 5, monthlyTokens: null },
  };
  const { context, base, patch } = await fixture(t, legacy);
  const loaded = await (await fetch(`${base}/api/preferences`)).json();
  assert.equal(loaded.theme, 'dark');
  assert.equal(loaded.quickChatShortcut, 'Alt+Shift+Q');
  assert.deepEqual(loaded.sound, defaultPreferences.sound);
  assert.equal(loaded.captureShortcut, defaultPreferences.captureShortcut);
  assert.equal(loaded.spellCheck, true);
  assert.equal(loaded.timezone, '');
  assert.equal(loaded.hardwareAcceleration, true);
  const response = await patch({ sound: { tone: 'marimba' }, timezone: 'Asia/Seoul' });
  assert.equal(response.status, 200);
  const saved = readPreferences(context);
  assert.deepEqual(saved.sound, { enabled: true, tone: 'marimba' });
  assert.equal(saved.timezone, 'Asia/Seoul');
  assert.equal(saved.notifications.enabled, false);
  assert.equal(saved.speech.rate, 1.2);
});

test('conflicting shortcuts, unknown tones and invalid timezones are rejected without changing saved preferences', async t => {
  const { context, patch } = await fixture(t);
  assert.equal((await patch({ quickChatShortcut: 'CmdOrCtrl+Shift+K', captureShortcut: 'shift+CommandOrControl+k' })).status, 400);
  assert.equal((await patch({ sound: { tone: 'siren' } })).status, 400);
  assert.equal((await patch({ timezone: 'Mars/Olympus_Mons' })).status, 400);
  assert.equal((await patch({ hardwareAcceleration: 'off' })).status, 400);
  assert.deepEqual(readPreferences(context), defaultPreferences);
  assert.equal((await patch({ captureShortcut: '', hardwareAcceleration: false, spellCheck: false })).status, 200);
  assert.equal(readPreferences(context).captureShortcut, '');
  assert.equal(readPreferences(context).hardwareAcceleration, false);
});

test('a pushed dev commit shows as an update, and is not pulled while its CI failed or a bot is busy', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'my-bot-dev-channel-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => run('git', args, cwd).then(out => out.trim());
  const origin = path.join(base, 'origin.git'), checkout = path.join(base, 'app'), developer = path.join(base, 'developer');
  await run('git', ['init', '--quiet', '--bare', '--initial-branch=dev', origin], base);
  await run('git', ['clone', '--quiet', origin, checkout], base);
  for (const entry of SOURCE_DIRECTORIES) { await mkdir(path.join(checkout, entry)); await writeFile(path.join(checkout, entry, 'x.ts'), entry); }
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), file === 'package.json' ? '{"version":"1.0.0"}' : '{}');
  for (const dir of [checkout]) { await git(dir, 'config', 'user.email', 't@example.com'); await git(dir, 'config', 'user.name', 'T'); }
  await git(checkout, 'switch', '--quiet', '-c', 'dev');
  await git(checkout, 'add', '.'); await git(checkout, 'commit', '--quiet', '-m', 'first'); await git(checkout, 'push', '--quiet', 'origin', 'dev');
  await run('git', ['clone', '--quiet', '--branch', 'dev', origin, developer], base);
  await git(developer, 'config', 'user.email', 't@example.com'); await git(developer, 'config', 'user.name', 'T');
  await writeFile(path.join(developer, 'server', 'x.ts'), 'changed'); await git(developer, 'commit', '--quiet', '-am', '새 기능'); await git(developer, 'push', '--quiet', 'origin', 'dev');
  const pushed = await git(developer, 'rev-parse', 'HEAD');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  let conclusion = 'failure';
  const exec: Run = async (command, args, cwd) => {
    if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') return 'https://github.com/sj00c/my-agent.git';
    if (command === 'gh') return JSON.stringify({ check_runs: [{ status: 'completed', conclusion }] });
    return run(command, args, cwd);
  };
  const apply = (url: string) => fetch(`${url}/api/preferences/update/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });

  const idle = await fixture(t, undefined, { root: checkout, run: exec });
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

  conclusion = 'success';
  const busy = await fixture(t, undefined, { root: checkout, run: exec }, true);
  assert.equal((await apply(busy.base)).status, 409);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head, 'nothing is pulled while a bot is working');

  // CI passed and no bot is busy: fast-forward, then the (here failing) build starts.
  const started = await apply(idle.base);
  assert.equal(started.status, 202);
  assert.equal((await started.json()).git.behind, 0);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), pushed);
});

test('the update check compares the checkout with the build this process started from, ignoring test files', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-running-build-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const entry of [...SOURCE_DIRECTORIES, 'dist']) await mkdir(path.join(checkout, entry));
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), file === 'package.json' ? '{"version":"1.0.0"}' : '{}');
  await writeFile(path.join(checkout, 'server', 'app.ts'), 'v1');
  await writeStamp(checkout, { source: await fingerprint(checkout, false), build: 'running-build' });
  const notGit: Run = async () => { throw new Error('not a git checkout'); };
  const app = await fixture(t, undefined, { root: checkout, run: notGit });
  const check = async () => (await fetch(`${app.base}/api/preferences/update/check`, { method: 'POST' })).json() as Promise<{ state: string }>;
  assert.equal((await check()).state, 'current');
  await writeFile(path.join(checkout, 'server', 'app.test.ts'), 'a new test');
  assert.equal((await check()).state, 'current', 'a test-only change does not ask for a rebuild');
  await writeFile(path.join(checkout, 'server', 'app.ts'), 'v2');
  // Rebuilding dist/ by hand while the app runs does not make the running app current.
  await writeStamp(checkout, { source: await fingerprint(checkout, false), build: 'rebuilt-on-disk' });
  assert.equal((await check()).state, 'available');
});

test('the staged update build gets scripts/ like npm run build in the checkout, and a failed build shows the end of its output', async t => {
  const checkout = await mkdtemp(path.join(tmpdir(), 'my-bot-staged-build-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const entry of [...SOURCE_DIRECTORIES, 'node_modules']) await mkdir(path.join(checkout, entry));
  for (const file of ['package-lock.json', 'tsconfig.json', 'vite.config.ts']) await writeFile(path.join(checkout, file), '{}');
  // Like the real build: a prebuild step and a build step that both live in scripts/.
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0', scripts: { prebuild: 'node scripts/prebuild.mjs', build: 'node scripts/build.mjs' } }));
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

  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0', scripts: { prebuild: 'node scripts/prebuild.mjs', build: 'node scripts/build.mjs 1' } }));
  assert.equal((await apply()).status, 202);
  const failed = await settle();
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /^Local build failed \(1\)\.\n/);
  assert.match(failed.message, /server\/x\.ts\(1,1\): error TS2304: Cannot find name boom\.$/, 'the compiler error is shown without colors');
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

