import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { Store } from './store.js';
import { computerDocker, type DockerRun } from './computer-docker.js';
import { installComputer, withComputerPage } from './computer.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installProduct } from './product.js';
import { laneKey } from './docker-identity.js';

async function fixture(t: test.TestContext, run?: DockerRun) {
  const root = await mkdtemp(path.join(tmpdir(), 'computer-test-'));
  const store = new Store(root, { instanceKey: randomUUID(), cabinetRoot: path.join(root, 'cabinet') });
  const context = { app: express().use(express.json()), store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    isBusy: () => false, changed() {}, onEvent: () => () => {} } as unknown as FeatureContext;
  const id = store.create('claude', undefined, 'Private title').session.id;
  const resources = computerDocker(store, run);
  let service = installComputer(context, run);
  t.after(async () => { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { context, id, resources, store, async restart() {
    await service.close(); context.app = express(); service = installComputer(context, run);
  }, async api() {
    const product = installProduct(context);
    context.app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
      res.status(err instanceof FeatureError ? err.status : 500).json({ error: err.message }));
    const server = context.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.close(); await product.close(); });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    return (path: string, method = 'GET', body?: unknown) => fetch(`http://127.0.0.1:${addr.port}/api/${path}`,
      { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } };
}

function absent(kind: string, name: string) {
  return Object.assign(new Error('missing'), { code: 1, stderr: `Error response from daemon: No such ${kind}: ${name}\n` });
}
const localVolume = (name: string, created = '2026-01-01T00:00:00Z') => JSON.stringify({ name, created, driver: 'local', labels: null, options: null });

test('browser cleanup fails closed on outage, timeout or invalid inspect; partial deletion retries safely', async t => {
  const removed: string[] = [];
  let failure: 'offline' | 'timeout' | 'invalid' | 'missingMetadata' | 'invalidMetadata' | 'partial' | null = 'offline';
  const f = await fixture(t, async args => {
    const [kind, op] = args, name = args.at(-1)!;
    if (kind === 'ps') return '';
    if (failure === 'offline') throw Object.assign(new Error('offline'), { code: 1, stderr: 'Cannot connect to Docker' });
    if (failure === 'invalid') return '{}';
    if (kind === 'container') throw absent(kind, name);
    if (op === 'inspect') {
      if (failure === 'missingMetadata') return JSON.stringify({ name, driver: 'local', created: '2026-01-01T00:00:00Z' });
      if (failure === 'invalidMetadata') return JSON.stringify({ ...JSON.parse(localVolume(name)), options: [] });
      if (removed.includes(name)) throw absent(kind, name);
      if (failure === 'timeout' || (failure === 'partial' && name.endsWith('workspace'))) throw Object.assign(absent(kind, name), { killed: true });
      return localVolume(name);
    }
    assert.deepEqual(args, ['volume', 'rm', name]); removed.push(name); return name;
  });
  f.store.db.prepare('INSERT INTO computer_sessions(session_id) VALUES(?)').run(f.id);
  const request = await f.api();
  const remove = () => request(`product/bots/${f.id}`, 'DELETE', { confirm: f.id });
  for (const mode of ['offline', 'timeout', 'invalid', 'missingMetadata', 'invalidMetadata', 'partial'] as const) {
    failure = mode;
    const response = await remove();
    assert.equal(response.status, 503);
    assert.match(await response.text(), /Docker/);
    assert.equal(f.context.deletingSessions.size, 0);
    assert.ok(f.store.get(f.id));
  }
  assert.equal(removed.length, 1);
  failure = null; assert.equal((await remove()).status, 200);
  assert.deepEqual(removed, ['profile', 'workspace'].map(kind => `${f.resources.name(f.id)}-${kind}`));
  assert.ok(!f.store.get(f.id));
});

test('storage scan protects dormant sessions, other namespaces, referenced and running volumes, and rechecks selection', async t => {
  let rows: object[] = [], active = '', created = '2026-01-01T00:00:00Z';
  const removed: string[] = [];
  const f = await fixture(t, async args => {
    const name = args.at(-1)!;
    if (args[0] === 'system') return JSON.stringify(rows);
    if (args[0] === 'ps') return active;
    if (args[0] === 'container') throw absent('container', name);
    if (args[1] === 'inspect') return localVolume(name, created);
    assert.deepEqual(args, ['volume', 'rm', name]); removed.push(name); return name;
  });
  const { name, candidates, removeSelected } = f.resources;
  const row = (base: string, links = '0') => ({ Name: `${base}-profile`, Links: links, Size: '2MB', Driver: 'local', Scope: 'local' });
  active = name('running');
  const old = name('old');
  rows = [row(old), row(name(f.id)), row(active), row(name('stopped'), '1'), row('another-' + old), row(old + '-other')];
  const scan = await candidates();
  const id = scan[0].id;
  assert.ok(id.startsWith(old.slice(-20) + '-profile:'));
  assert.deepEqual(scan, [{ id, size: '2MB', kind: 'profile' }]);
  const api = await f.api();
  assert.equal((await api('computer/storage/remove', 'POST', { ids: [id] })).status, 400);
  await assert.rejects(removeSelected([id, 'foreign']), /변경/);
  active = old; await assert.rejects(removeSelected([id]), /변경/);
  assert.deepEqual(removed, []);
  active = '';
  rows[0] = { ...row(old), Size: '1GB' };
  await assert.rejects(removeSelected([id]), /변경/);
  rows[0] = row(old);
  created = '2026-01-02T00:00:00Z';
  assert.equal((await api('computer/storage/remove', 'POST', { ids: [id], confirm: true })).status, 409);
  assert.deepEqual(removed, []);
  const replacement = (await candidates())[0].id;
  const response = await api('computer/storage/remove', 'POST', { ids: [replacement], confirm: true });
  assert.deepEqual(await response.json(), { removed: [replacement] });
  assert.deepEqual(removed, [old + '-profile']);
});

// Opt in only with a local, prebuilt computer image. Never use a real bot or profile.
const observeIdle = process.env.MYBOT_DOCKER_TEST === 'idle';
test('Docker: browser profile and tabs survive shutdown; only selected unlinked test data is removed', { skip: !process.env.MYBOT_DOCKER_TEST, timeout: observeIdle ? 900_000 : 120_000 }, async t => {
  const f = await fixture(t);
  const { id, resources, context, store } = f;
  for (let i = 1; i < 10; i++) store.create('claude', undefined, `test-${i}`);
  const name = resources.name(id);
  const exec = promisify(execFile);
  const signal = AbortSignal.timeout(observeIdle ? 850_000 : 100_000);
  // Use the test container's own HTTP landing page: it survives restart without
  // a public network dependency or interception on the restored tab.
  const url = 'http://127.0.0.1:9222/';
  const since = Math.floor(Date.now() / 1000);
  try {
    await withComputerPage(context, id, signal, async page => {
      await page.goto(url);
      await page.browser().setCookie({ name: 'fixture', value: 'saved', domain: '127.0.0.1', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 });
    });
    const info = await resources.container(name);
    assert.ok(info?.running);
    assert.ok((await resources.names()).has(name));
    const labels = JSON.parse(await resources.docker(['inspect', '--format', '{{json .Config.Labels}}', info.id]));
    assert.equal(labels['mybot.lane'], laneKey(id)); assert.ok(!JSON.stringify(labels).includes(id));
    console.log(await resources.docker(['stats', '--no-stream', '--format', '{{.MemUsage}} {{.CPUPerc}}', info.id]));
    assert.deepEqual(await resources.candidates(), []);
    if (observeIdle) {
      const start = Date.now();
      const { stdout } = await exec('docker', ['events', '--until', new Date(start + 725_000).toISOString(),
        '--filter', `container=${info.id}`, '--filter', 'event=destroy', '--format', '{{.Time}}'], { signal });
      const seconds = Number(stdout.trim()) - Math.floor(start / 1000);
      assert.ok(seconds >= 590 && seconds <= 725, `unexpected idle shutdown: ${seconds}s`);
      console.log(`Browser removed after ${seconds}s; checking profile after idle`);
      assert.equal(await resources.container(name), null);
      await withComputerPage(context, id, signal, async page => { assert.equal(page.url(), url); });
    }
    // Related same-origin tabs can share a renderer under the real 256-PID cap.
    await withComputerPage(context, id, signal, async page => {
      for (let i = 2; i <= 20; i++) {
        const targetUrl = `${url}#${i}`;
        await page.evaluate(href => { window.open(href); }, targetUrl);
        await page.browser().waitForTarget(target => target.url() === targetUrl, { timeout: 3000 });
      }
    });
    const call = { sessionId: id, turnId: randomUUID(), signal };
    await context.tools.get('browser_tabs')!.execute({ operation: 'new' }, call);
    const last = `${url}#21`;
    await context.tools.get('browser_navigate')!.execute({ url: last }, call);
    const blocked = Promise.withResolvers<void>();
    const navigation = withComputerPage(context, id, signal, async page => {
      await page.setRequestInterception(true);
      page.once('request', () => blocked.resolve());
      await page.goto(`${url}pending`, { timeout: 30_000 });
    });
    const interrupted = assert.rejects(navigation);
    await Promise.race([blocked.promise, navigation]);
    const closing = Date.now();
    await f.restart();
    await interrupted;
    assert.ok(Date.now() - closing < 20_000, 'shutdown must not wait for the navigation timeout');
    assert.equal(await resources.container(name), null);
    await withComputerPage(context, id, signal, async page => {
      assert.ok((await page.browser().cookies()).some(cookie => cookie.name === 'fixture' && cookie.value === 'saved'));
      assert.equal(page.url(), last, 'active tab must survive the 20-tab snapshot cap');
    });
    await f.restart();
    store.deleteIdle(id); // simulate a previous release losing the DB association
    const candidates = await resources.candidates();
    assert.equal(candidates.length, 2);
    await resources.removeSelected([candidates[0].id]);
    assert.deepEqual((await resources.candidates()).map(item => item.id), [candidates[1].id]);
    const { stdout } = await exec('docker', ['events', '--since', String(since), '--until', new Date().toISOString(), '--filter', 'type=container', '--filter', `label=mybot.computer=${resources.namespace}`, '--format', '{{.Action}}']);
    const events = stdout.trim().split(/\r?\n/);
    for (const action of ['create', 'start', 'die', 'destroy']) assert.equal(events.filter(event => event === action).length, observeIdle ? 3 : 2, stdout);
  } finally {
    const remaining = await resources.container(name);
    if (remaining) await resources.docker(['rm', '-f', remaining.id]);
    for (const kind of ['profile', 'workspace']) await resources.removeVolume(`${name}-${kind}`);
  }
});
