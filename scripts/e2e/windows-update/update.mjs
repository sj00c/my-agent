// Windows in-app update E2E (see setup.ps1), part 2: `node update.mjs <checkout> <release> <layer|whole>`.
// With the installed My-bot running (started with --remote-debugging-port=9222), publishes <release> to the fake origin,
// checks for and applies the update through the app's API (pull, build, package), presses restart to update in the real
// window over CDP (the call the header button makes), and checks the app that comes back: it runs <release> as current,
// tracks the independent %LOCALAPPDATA% checkout/source.json, was swapped the expected way, and left no staged build.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const [checkout, release, expected] = process.argv.slice(2);
if (!checkout || !release || !['layer', 'whole'].includes(expected)) throw new Error('usage: node update.mjs <checkout> <release> <layer|whole>');
const E = 'C:\\e2e';
const work = path.join(E, 'work');
const base = 'http://127.0.0.1:4318';
const data = path.join(E, 'data');
if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required for the independent release checkout');
const sourceCheckout = path.join(process.env.LOCALAPPDATA, 'My-bot', 'updates', 'main');
const app = path.join(checkout, 'dist', 'native', 'My-bot-win32-x64');
const sourceFile = path.join(app, 'resources', 'app', 'source.json');
const updateLog = path.join(data, 'desktop', 'update.log');
const target = execFileSync('git', ['-C', work, 'rev-parse', release], { encoding: 'utf8' }).trim();
const targetVersion = JSON.parse(execFileSync('git', ['-C', work, 'show', `${release}:package.json`], { encoding: 'utf8' })).version;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const started = Date.now();
const log = text => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s] ${text}`);
const fail = text => { log(`FAIL ${text}`); process.exit(1); };
const logLines = () => existsSync(updateLog) ? readFileSync(updateLog, 'utf8').split(/\r?\n/).filter(Boolean) : [];
const normalized = value => path.resolve(value).replaceAll('\\', '/').toLowerCase();
const assertReleaseCheckout = expected => {
  if (normalized(sourceCheckout) === normalized(checkout)) fail('release checkout is not independent from the installed app checkout');
  if (!existsSync(sourceFile)) fail(`installed app is missing ${sourceFile}`);
  if (!existsSync(path.join(sourceCheckout, '.git'))) fail(`independent release checkout is missing: ${sourceCheckout}`);
  const top = execFileSync('git', ['-C', sourceCheckout, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  if (normalized(top) !== normalized(sourceCheckout)) fail(`release checkout resolved to ${top}, expected ${sourceCheckout}`);
  const head = execFileSync('git', ['-C', sourceCheckout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const origin = execFileSync('git', ['-C', sourceCheckout, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim().replaceAll('\\', '/').toLowerCase();
  if (origin !== 'c:/e2e/github.com/e2e/upd.git') fail(`release checkout origin is ${origin}, expected the isolated test remote`);
  const source = JSON.parse(readFileSync(sourceFile, 'utf8'));
  if (source.base !== head) fail(`installed source.json base ${source.base} does not match independent HEAD ${head}`);
  if (expected && head !== expected) fail(`independent release checkout is at ${head}, expected ${expected}`);
  log(`independent release checkout ${head.slice(0, 7)} matches installed source.json`);
  return head;
};

const cookie = () => `mybot_api=${readFileSync(path.join(data, 'api-secret'), 'utf8').trim()}`;
const status = async () => (await fetch(`${base}/api/preferences/update/status`, { headers: { cookie: cookie() } })).json();
const post = async (route, body) => {
  const response = await fetch(`${base}${route}`, { method: 'POST', headers: { cookie: cookie(), Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { code: response.status, body: await response.json().catch(() => null) };
};
const brief = s => `${s?.state} · ${s?.message ?? ''} · head ${s?.git?.head?.slice(0, 7)} remote ${s?.git?.remote?.slice(0, 7)} behind ${s?.git?.behind} ci ${s?.git?.ci}${s?.git?.blocked ? ` · blocked: ${s.git.blocked}` : ''}${s?.git?.error ? ` · error: ${s.git.error}` : ''}`;

for (let i = 0; ; i++) {
  try { if ((await fetch(`${base}/api/preferences/update/status`, { headers: { cookie: cookie() } })).ok) break; } catch { /* Not up yet. */ }
  if (i >= 180) fail(`server on ${base} did not answer in 180s`);
  await sleep(1000);
}
const initial = (await post('/api/preferences/update/check')).body;
const from = initial?.git?.head ?? '';
if (!from) fail(`initial release check did not report a HEAD: ${brief(initial)}`);
assertReleaseCheckout(from);
log(`running ${from.slice(0, 7)}; publishing ${release} ${target.slice(0, 7)} (version ${targetVersion}), expecting ${expected === 'layer' ? 'an app layer' : 'a whole folder'} swap`);
const linesBefore = logLines().length;

execFileSync('git', ['-C', work, 'push', '-q', 'C:/e2e/github.com/e2e/upd.git', `${release}:refs/heads/main`], { stdio: 'inherit' });
const checked = await post('/api/preferences/update/check');
log(`check ${checked.code}: ${brief(checked.body)}`);
if (checked.body?.state !== 'available' || checked.body?.git?.remote !== target || checked.body?.git?.ci !== 'success') fail(`${release} was not offered`);

const applied = await post('/api/preferences/update/apply', { confirm: true });
if (applied.code !== 202) fail(`apply refused (${applied.code}): ${JSON.stringify(applied.body)}`);
const buildStart = Date.now();
for (;;) {
  const s = await status();
  if (s.state === 'ready') break;
  if (s.state !== 'building') fail(`build ended as ${brief(s)}`);
  if (Date.now() - buildStart > 30 * 60_000) fail('build did not finish in 30 min');
  await sleep(2000);
}
const buildSeconds = Math.round((Date.now() - buildStart) / 1000);
log(`built in ${buildSeconds}s`);

const stageRoot = path.join(sourceCheckout, '.local-update');
const stages = existsSync(stageRoot)
  ? readdirSync(stageRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith('local-update-')).map(entry => path.join(stageRoot, entry.name))
  : [];
if (stages.length !== 1) fail(`expected one staged build in ${stageRoot}, found ${stages.length}`);
const stage = stages[0];
const layer = path.join(stage, 'dist', 'native', 'My-bot-app-layer');
const whole = path.join(stage, 'dist', 'native', 'My-bot-win32-x64');
const stagedApp = expected === 'layer' ? layer : whole;
if (!existsSync(stagedApp)) fail(`expected ${expected} package was not staged at ${stagedApp}`);
if (existsSync(expected === 'layer' ? whole : layer)) fail(`unexpected alternate package was staged for ${release}`);
const stagedSource = expected === 'layer' ? path.join(layer, 'source.json') : path.join(whole, 'resources', 'app', 'source.json');
const stagedPackage = expected === 'layer' ? path.join(layer, 'package.json') : path.join(whole, 'resources', 'app', 'package.json');
if (!existsSync(stagedSource) || !existsSync(stagedPackage)) fail(`staged ${expected} package is missing source.json or package.json`);
const stagedBase = JSON.parse(readFileSync(stagedSource, 'utf8')).base;
const stagedVersion = JSON.parse(readFileSync(stagedPackage, 'utf8')).version;
if (stagedBase !== target || stagedVersion !== targetVersion) fail(`staged package is based on ${stagedBase} version ${stagedVersion}, expected ${target} version ${targetVersion}`);
if (execFileSync('git', ['-C', sourceCheckout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== target) fail(`staged build checkout is not at target ${target}`);
log(`staging verified at ${stagedApp}; source.json base ${stagedBase.slice(0, 7)}, version ${stagedVersion}`);

const pages = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = pages.find(item => item.type === 'page' && item.url.startsWith(base) && !/panel|companion/i.test(item.url));
if (!page) fail(`no main window among ${pages.map(item => item.url).join(', ')}`);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
const answer = new Promise(resolve => {
  ws.onmessage = event => { const message = JSON.parse(event.data); if (message.id === 1) resolve(JSON.stringify(message.result?.result?.value ?? message)); };
  ws.onclose = () => resolve('window closed');
});
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "window.agentDeskDesktop.restartForUpdate().then(() => 'resolved', error => 'rejected: ' + error.message)", awaitPromise: true } }));
const restartStart = Date.now();
const restartAnswer = await Promise.race([answer, sleep(60_000).then(() => 'no answer in 60s')]);
log(`restart call: ${restartAnswer}`);
if (String(restartAnswer).startsWith('"rejected')) fail('restart to update was refused');

let after;
for (let i = 0; i < 240 && !after; i++) {
  await sleep(1000);
  try {
    const s = (await post('/api/preferences/update/check')).body;
    if (s?.git?.head === target && s.state === 'current') after = s;
  } catch { /* Down while restarting. */ }
}
log(`update.log:\n${logLines().join('\n') || '(empty)'}`);
if (!after) fail(`${release} did not come up as current within 240s of the restart`);
log(`back as ${brief(after)} after ${Math.round((Date.now() - restartStart) / 1000)}s`);
assertReleaseCheckout(target);

// The version Electron reports (app.getVersion()) is the installed resources/app/package.json; the server's is the checkout's.
const installedVersion = JSON.parse(readFileSync(path.join(app, 'resources', 'app', 'package.json'), 'utf8')).version;
if (installedVersion !== targetVersion || after.version !== targetVersion) fail(`version: app ${installedVersion}, server ${after.version}, expected ${targetVersion}`);
const helperRan = logLines().slice(linesBefore).some(line => line.endsWith('Updated and restarted.'));
if (expected === 'whole' && !helperRan) fail('expected the whole folder app to be replaced by the helper');
if (expected === 'layer' && logLines().length > linesBefore) fail('the helper ran (or a failure was logged) for an app layer update');
// The helper and the restarted app remove these shortly after the start.
const leftovers = () => existsSync(`${app}.previous`) || (existsSync(stageRoot) && readdirSync(stageRoot).some(name => name.startsWith('local-update-')));
for (let i = 0; i < 60 && leftovers(); i++) await sleep(1000);
if (existsSync(`${app}.previous`)) fail('the previous folder app was left behind');
const stagedLeftovers = existsSync(stageRoot) ? readdirSync(stageRoot).filter(name => name.startsWith('local-update-')) : [];
if (stagedLeftovers.length) fail(`staged builds left behind in the independent release checkout: ${stagedLeftovers.join(', ')}`);
const running = execFileSync('powershell.exe', ['-NoProfile', '-Command', '@(Get-Process My-bot -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }) -join [char]10'], { encoding: 'utf8' }).trim();
if (!running.toLowerCase().includes(path.join(app, 'My-bot.exe').toLowerCase())) fail(`My-bot does not run from ${app}: ${running || 'not running'}`);
log(`PASS ${release}: ${expected === 'layer' ? 'app layer' : 'whole folder'} swap, version ${targetVersion}, build ${buildSeconds}s`);
process.exit(0);
