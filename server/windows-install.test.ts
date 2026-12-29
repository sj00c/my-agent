import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fingerprint, lockHash, SOURCE_DIRECTORIES, writeStamp } from './build-fingerprint.js';

const root = path.resolve(import.meta.dirname, '..');
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const skip = (() => {
  try { execFileSync(shell, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); return false; }
  catch (error) { if (process.platform === 'win32') throw error; return 'PowerShell not installed'; }
})();
function run(script: string, env: Record<string, string> = {}) {
  const source = `$ErrorActionPreference = 'Stop'\n. ./scripts/windows-install-start.ps1\n${script}`;
  execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], {
    cwd: root, env: { ...process.env, ...env }, stdio: 'pipe', timeout: 30_000,
  });
}
function scratch(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'My-bot 이전 설치 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('packaged dev uses the equivalent main release, never the fork point or an unseen newer release', async t => {
  const { releaseBase } = await import(new URL('../desktop/windows-install.mjs', import.meta.url).href);
  const cwd = scratch(t);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(cwd, 'test.gitconfig') },
  }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(path.join(cwd, '.github'));
  writeFileSync(path.join(cwd, '.github', 'allowed_signers'), 'fixture');
  const commit = (content: string, message = content) => {
    writeFileSync(path.join(cwd, 'version'), content);
    git('add', '.'); git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const fork = commit('old');
  const released = commit('current', 'publish');
  git('update-ref', 'refs/remotes/origin/main', released);
  assert.equal(releaseBase(cwd), released);
  git('switch', '-q', '-c', 'dev', fork);
  assert.equal(releaseBase(cwd), fork);
  const dev = commit('current', 'bump version');
  assert.notEqual(dev, released);
  commit('local work');
  assert.equal(releaseBase(cwd), released);
  git('switch', '-q', 'main');
  git('update-ref', 'refs/remotes/origin/main', commit('future'));
  git('switch', '-q', 'dev');
  assert.equal(releaseBase(cwd), released);
});

test('Windows install scripts parse in PowerShell and remain readable by Windows PowerShell 5.1', { skip }, () => {
  run(`foreach ($file in Get-ChildItem scripts/*install*.ps1) {
    $errors = $null
    [void][Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$null, [ref]$errors)
    if ($errors) { throw $errors[0] }
    if ([IO.File]::ReadAllText($file.FullName) -match '[^\\x00-\\x7F]') { throw $file.Name }
  }`);
});

test('reinstall checks installed bundles, runtime files and source rather than trusting the checkout or version', async t => {
  const dir = scratch(t);
  const state = () => execFileSync(process.execPath, [path.join(root, 'scripts/windows-install-state.mjs')], { cwd: dir, encoding: 'utf8' }).trim();
  const file = (base: string, name: string, data = 'fixture') => {
    const target = path.join(base, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data);
  };
  for (const folder of [...SOURCE_DIRECTORIES, 'node_modules', 'dist']) mkdirSync(path.join(dir, folder));
  file(dir, 'package.json', '{"version":"1.0.0"}');
  file(dir, 'package-lock.json', '{"packages":{}}');
  file(dir, 'tsconfig.json', '{}');
  file(dir, 'vite.config.ts');
  assert.equal(state(), 'install');
  const install = path.join(dir, 'dist/native/My-bot-win32-x64');
  const app = path.join(install, 'resources/app');
  for (const entry of ['My-bot.exe', 'icudtl.dat', 'resources.pak']) file(install, entry);
  for (const entry of ['frame.sha256', 'python/python.exe', 'python/my-bot-python.sha256', 'docker-contexts/runner/Dockerfile',
    'docker-contexts/computer/Dockerfile', 'server/office-form/engine.py', 'server/hwp-report/kist-report.hwpx',
    'node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe', 'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
    'node_modules/example/package.json', 'dist/desktop/main.cjs', 'dist/server.js', 'dist/web/index.html']) file(app, entry);
  file(app, 'source.json', JSON.stringify({ base: 'b'.repeat(40) }));
  file(app, 'package.json', JSON.stringify({ version: '1.0.0', dependencies: { example: '1' }, main: 'dist/desktop/main.cjs' }));
  const stamp = { source: await fingerprint(dir, false), build: await fingerprint(app, true), lock: await lockHash(dir) };
  await writeStamp(app, stamp);
  await writeStamp(dir, stamp);
  assert.equal(state(), 'current');
  for (const [base, entry] of [[app, 'dist/server.js'], [install, 'icudtl.dat'], [dir, 'vite.config.ts']]) {
    file(base, entry, '');
    assert.equal(state(), 'check-packages');
    file(base, entry);
  }
  file(dir, 'package-lock.json', '{"packages":{"example":{"version":"2"}}}');
  assert.equal(state(), 'install');
});

test('the Windows installer retries after a port refusal without persisting settings or entering npm', { skip }, t => {
  const dir = scratch(t);
  const scripts = path.join(dir, 'scripts');
  const installer = path.join(scripts, 'install-windows.ps1');
  const persistentSetting = "[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $python, 'User')";
  let source = readFileSync(path.join(root, 'scripts', 'install-windows.ps1'), 'utf8');
  assert.equal(source.split(persistentSetting).length - 1, 1);
  source = source.replace(persistentSetting, '$global:userSettingWrites++');
  if (process.platform !== 'win32') {
    source = source.replace('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value', '$PID')
      .replaceAll(/\[Environment\]::GetFolderPath\('(Desktop|Programs)'\)/g, '$repo');
  }
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.0"}');
  writeFileSync(installer, source, 'ascii');
  writeFileSync(path.join(scripts, 'windows-install-processes.ps1'), `function Stop-MyBotForInstall {
  param([string]$Repo)
  $global:stopCalls++
  if ($env:TEST_PORT_FAIL -eq '1') { throw 'Port 4318 is still occupied' }
}
function Assert-MyBotPortFree { $global:finalPortChecks++ }
function Test-InstalledMyBotRunning { $env:TEST_IS_RUNNING -eq '1' }
`, 'ascii');
  writeFileSync(path.join(scripts, 'windows-install-start.ps1'), `function Start-InstalledMyBot {
  param([string]$Exe, [string]$Repo)
  $global:startCalls++
}
`, 'ascii');
  const exe = path.join(dir, 'dist', 'native', 'My-bot-win32-x64', 'My-bot.exe');
  const programFiles = path.join(dir, 'Program Files');
  const docker = path.join(programFiles, 'Docker', 'Docker', 'Docker Desktop.exe');
  mkdirSync(path.dirname(exe), { recursive: true });
  mkdirSync(path.dirname(docker), { recursive: true });
  writeFileSync(exe, 'mock');
  writeFileSync(docker, 'mock');

  const script = String.raw`$ErrorActionPreference = 'Stop'
$global:LASTEXITCODE = 0
$global:stopCalls = 0
$global:userSettingWrites = 0
$global:npmCalls = @()
$global:startCalls = 0
$global:finalPortChecks = 0
function node { if ($args[0] -eq '-v') { 'v24.11.0' } else { $env:TEST_INSTALL_STATE } }
function py { 'C:\Python312\python.exe' }
function wsl { 'WSL is ready' }
Set-Alias -Name 'wsl.exe' -Value wsl -Scope Global
function Invoke-TestNpm {
  $global:npmCalls += ($args -join ' ')
  if ($args[0] -eq 'ls') { $global:LASTEXITCODE = [int]$env:TEST_INVALID; return }
  if ($env:TEST_NPM_FAILURE -eq '1') { Write-Output 'npm error EACCES'; $global:LASTEXITCODE = 17; return }
  Write-Output '> my-bot@1.0.0 build'
  Write-Output "warning: $HOME/dependency"
  Write-Output 'Electron: 1 MiB (1%)'
  $global:LASTEXITCODE = 0
}
Set-Alias -Name 'npm.cmd' -Value Invoke-TestNpm -Scope Global
function New-TestShortcut {
  $link = [pscustomobject]@{ TargetPath = ''; WorkingDirectory = '' }
  $link | Add-Member -MemberType ScriptMethod -Name Save -Value { $global:shortcutSaves++ }
  return $link
}
$global:shortcutSaves = 0
function New-TestShell {
  $shell = [pscustomobject]@{}
  $shell | Add-Member -MemberType ScriptMethod -Name CreateShortcut -Value { param($Path) New-TestShortcut }
  return $shell
}
function New-Object {
  param([string]$ComObject)
  if ($ComObject -ne 'WScript.Shell') { throw "Unexpected COM object: $ComObject" }
  New-TestShell
}
$env:ProgramFiles = $env:TEST_PROGRAM_FILES
$env:MYBOT_REPAIR = '0'
$env:MYBOT_VERBOSE = '0'
$env:TEST_INSTALL_STATE = 'install'
$env:TEST_PORT_FAIL = '1'
$env:MYBOT_BUILD_PYTHON = 'previous'
$firstError = ''
try { & $env:TEST_INSTALLER } catch { $firstError = $_.Exception.Message }
if ($env:MYBOT_BUILD_PYTHON -ne 'previous') { throw 'Port failure changed the current shell' }
$firstNpm = $global:npmCalls.Count
$firstSettingWrites = $global:userSettingWrites
$env:TEST_PORT_FAIL = '0'
& $env:TEST_INSTALLER
Write-Output "first-error=$firstError"
Write-Output "first-npm=$firstNpm; first-user-settings=$firstSettingWrites"
Write-Output "retry-npm=$($global:npmCalls -join ';'); retry-user-settings=$global:userSettingWrites; starts=$global:startCalls; final-port-checks=$global:finalPortChecks"
$env:TEST_INSTALL_STATE = 'current'
$env:TEST_IS_RUNNING = '1'
& $env:TEST_INSTALLER
if ($global:npmCalls.Count -ne 2 -or $global:startCalls -ne 1 -or $global:stopCalls -ne 2 -or $global:userSettingWrites -ne 1) { throw 'Repeated install changed running app' }
$env:TEST_IS_RUNNING = '0'
& $env:TEST_INSTALLER
if ($global:npmCalls.Count -ne 2 -or $global:startCalls -ne 2 -or $global:stopCalls -ne 2) { throw 'Closed current app must start without rebuilding' }
$env:MYBOT_REPAIR = '1'
& $env:TEST_INSTALLER
if ($global:npmCalls.Count -ne 4 -or $global:startCalls -ne 3 -or $global:stopCalls -ne 3) { throw 'Explicit repair was skipped' }
$env:MYBOT_REPAIR = '0'
$env:TEST_INSTALL_STATE = 'check-packages'
$global:npmCalls = @()
& $env:TEST_INSTALLER
if ($global:npmCalls.Count -ne 2 -or $global:npmCalls[1] -ne 'run desktop:package:win') { throw 'Packages were installed twice' }
$env:TEST_INVALID = '1'
$env:TEST_NPM_FAILURE = '1'
try { & $env:TEST_INSTALLER; throw 'Failure was ignored' }
catch { if ($_.Exception.Message -notlike '*Installing build dependencies failed (exit code 17)*') { throw } }
if ($global:startCalls -ne 4) { throw 'Started after failure' }
Write-Output "failure-code=$LASTEXITCODE"`;
  const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    cwd: root,
    env: { ...process.env, TEST_INSTALLER: installer, TEST_PROGRAM_FILES: programFiles },
    encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
  });
  assert.match(output, /first-error=.*Port 4318 is still occupied/);
  assert.match(output, /first-npm=0; first-user-settings=0/);
  assert.match(output, /retry-npm=ci --include=dev --no-audit --no-fund;run desktop:package:win; retry-user-settings=1; starts=1; final-port-checks=1/);
  assert.match(output, /already running/);
  assert.match(output, /warning: ~\/dependency/);
  assert.match(output, /Electron: 1 MiB/);
  assert.match(output, /npm error EACCES/);
  assert.match(output, /failure-code=17/);
  assert.doesNotMatch(output, /> my-bot@/);
});

test('a prior checkout fast-forwards without losing untracked files and refuses edits, forks and local commits', { skip }, t => {
  const dir = scratch(t);
  const source = path.join(dir, 'remote'), repo = path.join(dir, 'my-agent');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'test.gitconfig') },
  });
  git(dir, 'init', '-b', 'main', source);
  const commit = (cwd: string, text: string) => {
    writeFileSync(path.join(cwd, 'version'), text);
    git(cwd, 'add', 'version'); git(cwd, 'commit', '-m', text);
  };
  commit(source, 'old');
  git(dir, 'clone', source, repo);
  commit(source, 'new');
  const read = () => readFileSync(path.join(repo, 'version'), 'utf8');
  const update = (reason = '') => run(`
    $ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path scripts/install-my-bot.ps1).Path, [ref]$null, [ref]$null)
    foreach ($fn in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    try { Update-MyBotCheckout $env:TEST_REPO main $env:TEST_REMOTE }
    catch { if ($env:REASON -and $_.Exception.Message.Contains($env:REASON)) { exit 0 }; throw }
    if ($env:REASON) { throw 'Unexpected success' }
  `, { TEST_REPO: repo, TEST_REMOTE: source, REASON: reason });
  update('Unexpected origin');
  git(repo, 'remote', 'set-url', 'origin', 'https://old-user@github.com/sj00c/my-agent.git');
  writeFileSync(path.join(repo, 'version'), 'edited');
  update('Local changes'); assert.equal(read(), 'edited');
  writeFileSync(path.join(repo, 'version'), 'old');
  writeFileSync(path.join(repo, 'local'), 'mine');
  update(); assert.equal(read(), 'new');
  assert.equal(readFileSync(path.join(repo, 'local'), 'utf8'), 'mine');
  commit(repo, 'local commit');
  update('Local commits'); assert.equal(read(), 'local commit');
});

test('repair checks running work in the original session database without changing it', { skip }, t => {
  const dir = scratch(t);
  const db = new DatabaseSync(path.join(dir, 'sessions.sqlite'));
  try {
    db.exec("CREATE TABLE sessions(status TEXT); INSERT INTO sessions VALUES ('running')");
    run(`try { Assert-MyBotIdle $env:AGENT_DESK_DATA_DIR } catch { if ($_.Exception.Message -like '*task is running*') { exit 0 }; throw }; throw 'Busy app was not protected'`, { AGENT_DESK_DATA_DIR: dir });
    assert.equal(db.prepare('SELECT status FROM sessions').get()?.status, 'running');
    db.exec("UPDATE sessions SET status='idle'");
    run('Assert-MyBotIdle $env:AGENT_DESK_DATA_DIR', { AGENT_DESK_DATA_DIR: dir });
  } finally { db.close(); }
});

test('a stale desktop, a foreign listener, a wrong version and a failed start never count as an update', { skip }, () => {
  run(`$report = @{ desktop=41; server=42; version='1.0.0'; ready=$true }
    Assert-MyBotStartup $report 41 '1.0.0' @(42)
    $rejected = 0
    foreach ($change in @(@{ desktop=40 }, @{ server=43 }, @{ version='0.1.0' }, @{ ready=$false })) {
      $other = $report.Clone()
      foreach ($key in $change.Keys) { $other[$key] = $change[$key] }
      try { Assert-MyBotStartup $other 41 '1.0.0' @(42) } catch { $rejected++; continue }
      throw 'Stale process accepted'
    }
    if ($rejected -ne 4) { throw 'Missing rejection' }`);
});

test('only an exact package path or Node entry point and the same user, process and session may be stopped', { skip }, t => {
  run(String.raw`
    . ./scripts/windows-install-processes.ps1
    $repo = $env:TEST_REPO
    $exe = Join-Path $repo 'dist\native\My-bot-win32-x64\My-bot.exe'
    $js = Join-Path $repo 'dist\server.js'
    $node = Join-Path $repo 'node.exe'
    $server = Join-Path (Split-Path $exe) 'resources\app\dist\server.js'
    $item = @{ProcessId=123; CreationDate=Get-Date; SessionId=9; ExecutablePath=$exe; CommandLine='"' + $exe + '"'}
    if ((Get-MyBotProcessKind $item $repo) -ne 'Desktop') { throw 'Missing desktop' }
    $item.CommandLine += ' "' + $server + '"'
    if ((Get-MyBotProcessKind $item $repo) -ne 'Server') { throw 'Missing packaged child' }
    if (Get-MyBotProcessKind $item ($repo + '-other')) { throw 'Another installation' }
    $item.ExecutablePath = $node
    foreach ($cmd in @('node.exe dist/server.js', ('node.exe other.js "' + $js + '"'), ('node.exe "' + $js + '.old"'))) {
      $item.CommandLine = $cmd
      if (Get-MyBotProcessKind $item $repo) { throw "Not a My-bot server: $cmd" }
    }
    $item.CommandLine = 'node.exe "' + $js + '"'
    if ((Get-MyBotProcessKind $item $repo) -ne 'Server') { throw 'Missing Node server' }
    function Invoke-CimMethod { return @{ReturnValue=0; Sid='owner'} }
    Assert-MyBotIdentity $item $item 'owner' 9 $repo
    $checks = 0
    foreach ($change in 'SessionId','CreationDate','ProcessId','Owner') {
      $other = $item.Clone()
      $sid = 'owner'
      if ($change -eq 'Owner') { $sid = 'other' } else { $other[$change] = 0 }
      try { Assert-MyBotIdentity $item $other $sid 9 $repo } catch { $checks++; continue }
      throw "Incorrectly authorized $change"
    }
    if ($checks -ne 4) { throw 'Missing case' }
  `, { TEST_REPO: scratch(t) });
});

test('a current install recognizes only its own desktop and listening child', { skip }, t => {
  run(String.raw`
    . ./scripts/windows-install-processes.ps1
    $repo = $env:TEST_REPO
    $exe = Join-Path $repo 'dist\native\My-bot-win32-x64\My-bot.exe'
    $parent = [pscustomobject]@{ProcessId=10; CreationDate=Get-Date; SessionId=[Diagnostics.Process]::GetCurrentProcess().SessionId; ExecutablePath=$exe; CommandLine='"' + $exe + '"'}
    $child = [pscustomobject]@{ProcessId=11; ParentProcessId=10; CreationDate=Get-Date; SessionId=$parent.SessionId; ExecutablePath=$exe; CommandLine='"' + $exe + '" "' + (Join-Path (Split-Path $exe) 'resources\app\dist\server.js') + '"'}
    function Get-CimInstance { $parent; $child }
    function Invoke-CimMethod { @{ReturnValue=0; Sid='owner'} }
    function Get-MyBotListeners { [pscustomobject]@{ OwningProcess = $listenerId } }
    $listenerId = 11
    if (!(Test-InstalledMyBotRunning $repo 'owner')) { throw 'Running pair missed' }
    if (Test-InstalledMyBotRunning ($repo + '-other') 'owner') { throw 'Other checkout accepted' }
    $listenerId = 12
    try { Test-InstalledMyBotRunning $repo 'owner'; throw 'Wrong listener accepted' }
    catch { if ($_.Exception.Message -notlike '*server is not ready*') { throw } }
    $listenerId = 11
    $child.ParentProcessId = 42
    try { Test-InstalledMyBotRunning $repo 'owner'; throw 'Unrelated server accepted' }
    catch { if ($_.Exception.Message -notlike '*server is not ready*') { throw } }
    $child.ParentProcessId = 10
    if (!(Test-InstalledMyBotRunning $repo 'owner')) { throw 'Matching pair should be recognized after recovery' }
  `, { TEST_REPO: scratch(t) });
});

test('an unrelated listener is reported by PID and retains its port', { skip }, () => {
  run(`
    . ./scripts/windows-install-processes.ps1
    function Get-NetTCPConnection {
      foreach ($address in '127.0.0.1','0.0.0.0','::','::1','192.0.2.1') {
        [pscustomobject]@{LocalPort=$testPort; LocalAddress=$address; OwningProcess=$PID}
      }
    }
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    try {
      $listener.Start()
      $testPort = $listener.LocalEndpoint.Port
      if (@(Get-MyBotListeners $testPort).Count -ne 3) { throw 'Address filter mismatch' }
      try { Assert-MyBotPortFree $testPort; throw 'Foreign port accepted' }
      catch { if (!$_.Exception.Message.Contains("PID $PID ")) { throw } }
      if (!$listener.Server.IsBound) { throw 'Listener stopped' }
    } finally { $listener.Stop() }
    Assert-MyBotPortFree $testPort
  `);
});

test('a port released just after shutdown gets only a short bind retry', { skip }, () => {
  run(`
    . ./scripts/windows-install-processes.ps1
    function Get-MyBotListeners { @() }
    $script:bindAttempts = 0
    function Test-MyBotPortBind {
      $script:bindAttempts++
      if ($script:bindAttempts -eq 1) { throw [Net.Sockets.SocketException]::new([Net.Sockets.SocketError]::AccessDenied) }
      if ($script:bindAttempts -eq 2) { throw [Net.Sockets.SocketException]::new([Net.Sockets.SocketError]::AddressAlreadyInUse) }
    }
    Assert-MyBotPortFree -Port 4318 -RetryCount 2
    if ($script:bindAttempts -ne 3) { throw 'Delayed release was not retried exactly twice' }
  `);
});

test('a persistent external listener reports its socket error and unverified owner', { skip }, () => {
  run(`
    . ./scripts/windows-install-processes.ps1
    $script:bindAttempts = 0
    function Test-MyBotPortBind { $script:bindAttempts++; throw [Net.Sockets.SocketException]::new([Net.Sockets.SocketError]::AddressAlreadyInUse) }
    function Get-NetTCPConnection {
      [CmdletBinding()]
      param([string]$State)
      [pscustomobject]@{LocalPort=4318; LocalAddress='127.0.0.1'; OwningProcess=702}
    }
    try { Assert-MyBotPortFree -Port 4318 -RetryCount 2; throw 'Occupied port was accepted' }
    catch { $message = $_.Exception.GetBaseException().Message; if ($message -notlike '*SocketErrorCode=AddressAlreadyInUse*' -or $message -notlike '*PID 702 (127.0.0.1; unverified)*') { throw } }
    if ($script:bindAttempts -ne 1) { throw 'Unexpected owner must stop installation immediately' }
  `);
});

test('a replacement listener is reported as unverified, distinct from the prior owner', { skip }, () => {
  run(`
    . ./scripts/windows-install-processes.ps1
    $script:bindAttempts = 0
    function Test-MyBotPortBind {
      $script:bindAttempts++
      if ($script:bindAttempts -le 2) { throw [Net.Sockets.SocketException]::new([Net.Sockets.SocketError]::AddressAlreadyInUse) }
    }
    function Get-NetTCPConnection {
      [CmdletBinding()]
      param([string]$State)
      $owner = if ($script:bindAttempts -eq 1) { 701 } else { 702 }
      [pscustomobject]@{LocalPort=4318; LocalAddress='127.0.0.1'; OwningProcess=$owner}
    }
    $before = @([pscustomobject]@{LocalPort=4318; LocalAddress='127.0.0.1'; OwningProcess=701})
    $targets = @{ 701 = @{ Verified=$true; Handle=[pscustomobject]@{HasExited=$true} } }
    try { Assert-MyBotPortFree -Port 4318 -RetryCount 2 -PreviousListeners $before -VerifiedTargets $targets; throw 'Replacement owner was accepted' }
    catch {
      $message = $_.Exception.GetBaseException().Message
      if ($message -notlike '*before: PID 701 (127.0.0.1; verified before shutdown)*now: PID 702 (127.0.0.1; unverified)*') { throw }
    }
    if ($script:bindAttempts -ne 2) { throw 'Replacement owner must stop installation even if it releases the port' }
  `);
});

test('Windows CIM stops only the owned server, never another checkout on the requested port', { skip: process.platform !== 'win32' && 'needs Win32_Process' }, async t => {
  const dir = scratch(t);
  const script = path.join(dir, 'dist', 'server.js');
  mkdirSync(path.dirname(script));
  writeFileSync(script, `const server = require('node:net').createServer();
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));`);
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [port] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
  const env = { TEST_PORT: String(port), TEST_PID: String(child.pid), TEST_REPO: dir, AGENT_DESK_DATA_DIR: dir };
  run(`
    . ./scripts/windows-install-processes.ps1
    try { Stop-MyBotForInstall ($env:TEST_REPO + '-other') $env:TEST_PORT }
    catch { if (!$_.Exception.Message.Contains("PID $env:TEST_PID ")) { throw }; exit 0 }
    throw 'Foreign listener not detected'
  `, env);
  assert.equal(process.kill(child.pid!, 0), true);
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(45000) });
  run('. ./scripts/windows-install-processes.ps1; Stop-MyBotForInstall $env:TEST_REPO $env:TEST_PORT', env);
  await exit;
});

test('a damaged package cannot replace the old install; interruption recovery and successful swap preserve offline images', async t => {
  const { recoverWindowsInstall, replaceWindowsInstall } = await import(new URL('../desktop/windows-install.mjs', import.meta.url).href);
  const base = scratch(t);
  const install = path.join(base, 'My-bot-win32-x64'), staged = path.join(base, 'staged');
  const file = (folder: string, name: string, content: string) => {
    const target = path.join(folder, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const expected = { version: '1.2.3', frame: 'frame', python: 'python' };
  file(install, 'My-bot.exe', 'old');
  file(install, 'resources/app/images/offline.tar.gz', 'archive');
  file(`${install}.previous`, 'user-file', 'keep');
  renameSync(install, `${install}.install-backup`);
  await recoverWindowsInstall(install);
  file(staged, 'My-bot.exe', 'new');
  await assert.rejects(replaceWindowsInstall(staged, install, expected), /icudtl.dat/);
  assert.equal(readFileSync(path.join(install, 'My-bot.exe'), 'utf8'), 'old');
  file(staged, 'icudtl.dat', 'icu');
  for (const name of ['dist/server.js', 'dist/desktop/main.cjs', 'dist/desktop/preload.cjs', 'dist/web/index.html', 'dist/local-build.json',
    'source.json', 'python/python.exe', 'docker-contexts/runner/Dockerfile', 'docker-contexts/computer/Dockerfile', 'node_modules/module']) {
    file(staged, `resources/app/${name}`, 'test');
  }
  file(staged, 'resources/app/package.json', JSON.stringify({ version: expected.version, main: 'dist/desktop/main.cjs' }));
  file(staged, 'resources/app/frame.sha256', expected.frame);
  file(staged, 'resources/app/python/my-bot-python.sha256', expected.python);
  await assert.rejects(replaceWindowsInstall(staged, install, { ...expected, version: '0.1.0' }), /requested build/);
  await replaceWindowsInstall(staged, install, expected);
  assert.equal(readFileSync(path.join(install, 'My-bot.exe'), 'utf8'), 'new');
  assert.equal(readFileSync(path.join(install, 'resources/app/images/offline.tar.gz'), 'utf8'), 'archive');
  assert.equal(readFileSync(`${install}.previous/user-file`, 'utf8'), 'keep');
  assert.equal(existsSync(`${install}.install-backup`), false);
});
