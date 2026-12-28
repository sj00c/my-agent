import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UPDATE_FAILED_FLAG, WINDOWS_SWAP_SCRIPT, lastSwapNotes, startWindowsSwap, windowsSwapLaunch } from '../desktop/windows-update.js';

// The helper is Windows PowerShell on the PC; PowerShell 7 (pwsh) runs the same script on a Mac or Linux.
const powershell = ['powershell', 'pwsh'].find(command => { try { execFileSync(command, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); return true; } catch { return false; } });

const compiler = process.platform !== 'win32' && (() => { try { execFileSync('cc', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

/** An installed folder app and a staged replacement; "My-bot.exe" records which one the helper started, and with what arguments. */
async function swap(t: test.TestContext, stagedHasExe: boolean, running = false, holder = false, approved = true) {
  // Resolved: a process path is the real one (/private/var on macOS), as Windows reports the app's own folder.
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'my-bot-swap-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const install = path.join(base, 'My-bot');
  const staging = path.join(base, 'checkout', '.local-update', 'local-update-1');
  const staged = path.join(staging, 'dist', 'native', 'My-bot-win32-x64');
  const started = path.join(base, 'started.txt');
  const executable = (directory: string, label: string) => process.platform === 'win32'
    ? copyFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), path.join(directory, 'My-bot.exe')) // The helper starts it, so it must be a real program that exits at once; which one ran is not recorded.
    : writeFile(path.join(directory, 'My-bot.exe'), `#!/bin/sh\necho ${label} "$@" > "${started}"\n`, { mode: 0o755 });
  await mkdir(path.join(install, 'resources', 'app', 'images'), { recursive: true });
  await writeFile(path.join(install, 'resources', 'app', 'images', 'agent-desk-runner.tar.gz'), 'loaded image');
  await executable(install, 'old');
  await mkdir(path.join(staged, 'resources', 'app'), { recursive: true });
  await writeFile(path.join(staged, 'resources', 'app', 'version.txt'), 'new');
  if (stagedHasExe) await executable(staged, 'new');
  // The staged build borrows the checkout's node_modules through a link, as server/preferences.ts sets it up.
  const modules = path.join(base, 'checkout', 'node_modules');
  await mkdir(modules, { recursive: true });
  await writeFile(path.join(modules, 'kept.txt'), 'checkout package');
  await symlink(modules, path.join(staging, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  // A process started from the app folder that outlives My-bot (Electron's crash reporter on the PC).
  let lingering: number | undefined;
  if (holder) {
    // Built in place: macOS kills a copied system binary such as /bin/sleep.
    execFileSync('cc', ['-x', 'c', '-', '-o', path.join(install, 'crashpad_handler')], { input: '#include <unistd.h>\nint main(void) { sleep(600); return 0; }\n' });
    const child = spawn(path.join(install, 'crashpad_handler'), ['600'], { detached: true, stdio: 'ignore' });
    child.unref();
    lingering = child.pid;
    t.after(() => { try { process.kill(lingering!); } catch { /* Already stopped by the helper. */ } });
  }
  const script = path.join(base, 'update-helper.ps1');
  await writeFile(script, WINDOWS_SWAP_SCRIPT);
  // By default a process that already exited: the helper's wait returns at once.
  const log = path.join(base, 'update.log');
  const ready = path.join(base, 'update-helper.ready');
  if (approved) await writeFile(`${ready}.apply`, '');
  let exitCode = 0;
  const launch = windowsSwapLaunch({ waitPid: running ? process.pid : 2 ** 22 + 7, install, staged, staging, log, ready, script, ...(running ? { waitSeconds: 1 } : {}) });
  // -WindowStyle exists on Windows only.
  const args = process.platform === 'win32' ? launch.helper : launch.helper.filter((arg, index) => arg !== '-WindowStyle' && launch.helper[index - 1] !== '-WindowStyle');
  try { execFileSync(powershell!, args, { stdio: 'pipe', timeout: 60_000, env: { ...process.env, ...launch.env } }); }
  catch (error) { exitCode = (error as { status?: number }).status ?? -1; }
  await new Promise(resolve => setTimeout(resolve, 500));
  const exists = (file: string) => access(file).then(() => true, () => false);
  return {
    exitCode, log: await readFile(log, 'utf8').catch((error: NodeJS.ErrnoException) => { if (!approved && error.code === 'ENOENT') return ''; throw error; }),
    lingering: lingering === undefined ? undefined : (() => { try { process.kill(lingering, 0); return true; } catch { return false; } })(),
    started: process.platform === 'win32' ? undefined : (await readFile(started, 'utf8').catch(() => '')).trim(),
    version: await readFile(path.join(install, 'resources', 'app', 'version.txt'), 'utf8').catch(() => 'old'),
    images: await exists(path.join(install, 'resources', 'app', 'images', 'agent-desk-runner.tar.gz')),
    staging: await exists(staging), backup: await exists(`${install}.previous`), ready: await exists(ready), modules: await exists(path.join(modules, 'kept.txt')),
  };
}

test('a late helper never replaces the installed app without restart approval', { skip: !powershell && 'PowerShell is not installed' }, async t => {
  const result = await swap(t, true, false, false, false);
  assert.equal(result.ready, true);
  assert.equal(result.exitCode, 1);
  assert.equal(result.version, 'old');
  assert.equal(result.staging, true);
  assert.equal(result.backup, false);
});

test('the Windows update helper swaps in the rebuilt folder app, keeps the loaded bot images and starts the new app', { skip: !powershell && 'PowerShell is not installed' }, async t => {
  const result = await swap(t, true);
  assert.equal(result.exitCode, 0, result.log);
  assert.equal(result.version, 'new');
  assert.equal(result.images, true, 'images/ from the old folder moves into the new one');
  if (result.started !== undefined) assert.equal(result.started, 'new');
  assert.equal(result.backup, false, 'the old folder is removed once the new one runs');
  assert.equal(result.staging, false);
  assert.equal(result.modules, true, 'removing the staged build leaves the checkout packages its link points to');
  assert.equal(result.ready, true, 'My-bot quits only after the helper reports it runs');
  assert.match(result.log, /Updated and restarted\./);
});

test('a broken staged app is not installed: the helper restores and starts the old app', { skip: !powershell && 'PowerShell is not installed' }, async t => {
  const result = await swap(t, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.version, 'old');
  assert.equal(result.images, true);
  if (result.started !== undefined) assert.equal(result.started, `old ${UPDATE_FAILED_FLAG}`, 'the old app is told to say the update failed');
  assert.equal(result.staging, true, 'the staged build is kept for a retry');
  assert.equal(lastSwapNotes(result.log), 'Update failed, restoring the previous app: The new app has no My-bot.exe.');
});

test('a My-bot that never exits keeps its folder: the helper changes nothing', { skip: !powershell && 'PowerShell is not installed' }, async t => {
  // This test process stands in for a My-bot that is still running when the wait ends.
  const result = await swap(t, true, true);
  assert.equal(result.exitCode, 1);
  assert.equal(result.version, 'old');
  assert.equal(result.staging, true);
  if (result.started !== undefined) assert.equal(result.started, `old ${UPDATE_FAILED_FLAG}`, 'the second start hands the reason to the running app');
  assert.equal(lastSwapNotes(result.log), 'My-bot did not quit within 1 seconds, so nothing was changed.');
});

test('a process left running from the app folder is stopped, so the folder can be moved', { skip: (!powershell && 'PowerShell is not installed') || (!compiler && 'needs a C compiler for the lingering process') }, async t => {
  const result = await swap(t, true, false, true);
  assert.equal(result.exitCode, 0, result.log);
  assert.equal(result.version, 'new');
  assert.equal(result.lingering, false);
  assert.match(result.log, /Stopping processes still running from the app folder: crashpad_handler \(\d+\)/);
});

test('the helper My-bot starts outlives it and swaps the folder after it quits', { skip: process.platform !== 'win32' && 'starts Windows PowerShell as the app does' }, async t => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'my-bot-start-')));
  // Windows keeps the script the stand-in app just ran (app.mts) locked for about a second after every process exited
  // (seen in 5 of 12 CI runs, nothing of the test still running), so removal is retried.
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const install = path.join(base, 'My-bot'), staging = path.join(base, 'checkout', '.local-update', 'local-update-1');
  const staged = path.join(staging, 'dist', 'native', 'My-bot-win32-x64');
  const whoami = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');
  for (const directory of [install, staged]) { await mkdir(directory, { recursive: true }); await copyFile(whoami, path.join(directory, 'My-bot.exe')); }
  await writeFile(path.join(staged, 'version.txt'), 'new');
  const script = path.join(base, 'update-helper.ps1'), log = path.join(base, 'update.log'), ready = path.join(base, 'update-helper.ready');
  await writeFile(script, WINDOWS_SWAP_SCRIPT);
  // A stand-in My-bot: starts the helper as desktop/main.ts does, waits until it runs, then quits.
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const app = `import { existsSync, writeFileSync } from 'node:fs';
import { startWindowsSwap } from ${JSON.stringify(new URL('../desktop/windows-update.ts', import.meta.url).href)};
const relay = startWindowsSwap(${JSON.stringify(powershell)}, { waitPid: process.pid, install: ${JSON.stringify(install)}, staged: ${JSON.stringify(staged)}, staging: ${JSON.stringify(staging)}, log: ${JSON.stringify(log)}, ready: ${JSON.stringify(ready)}, script: ${JSON.stringify(script)} }, ${JSON.stringify(base)});
relay.once('exit', code => { if (code !== 0) { console.log('relay exit ' + code); process.exit(1); } });
for (let i = 0; i < 150 && !existsSync(${JSON.stringify(ready)}); i++) await new Promise(resolve => setTimeout(resolve, 200));
if (existsSync(${JSON.stringify(ready)})) writeFileSync(${JSON.stringify(`${ready}.apply`)}, '');
process.exit(existsSync(${JSON.stringify(ready)}) ? 0 : 2);
`;
  await writeFile(path.join(base, 'app.mts'), app);
  const quit = await new Promise<number | null>(resolve => spawn(process.execPath, ['--import', 'tsx', path.join(base, 'app.mts')], { stdio: 'inherit' }).once('exit', resolve));
  assert.equal(quit, 0, 'the helper reported it runs before the app quit');
  for (let i = 0; i < 150 && !(await readFile(log, 'utf8').catch(() => '')).includes('Updated and restarted.'); i++) await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await readFile(path.join(install, 'version.txt'), 'utf8').catch(() => 'old'), 'new', await readFile(log, 'utf8').catch(() => 'no update.log'));
  // The helper still cleans up after logging.
  const helper = Number((await readFile(ready, 'utf8')).trim());
  const running = () => { try { process.kill(helper, 0); return true; } catch { return false; } };
  for (let i = 0; i < 150 && running(); i++) await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(running(), false, 'the helper exits once the swap is done');
});

test('the failure shown to the user is the last run of the helper, without timestamps', () => {
  const log = '\uFEFF2026-11-29 01:00:00Z Installing A into B after My-bot (10)\r\n2026-11-29 01:00:01Z Updated and restarted.\r\n'
    + '2026-11-30 02:00:00Z Installing A into B after My-bot (20)\r\n2026-11-30 02:00:31Z Moving the running app aside failed: 액세스가 거부되었습니다.\r\n';
  assert.equal(lastSwapNotes(log), 'Moving the running app aside failed: 액세스가 거부되었습니다.');
  assert.equal(lastSwapNotes(''), '');
});
