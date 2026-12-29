import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const skip = (() => {
  try { execFileSync(shell, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); return false; }
  catch (error) { if (process.platform === 'win32') throw error; return 'PowerShell not installed'; }
})();
function run(script: string, env: Record<string, string> = {}) {
  const source = `$ErrorActionPreference = 'Stop'
    $ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path scripts/install-my-bot.ps1).Path, [ref]$null, [ref]$null)
    $functions = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)
    foreach ($fn in $functions) { . ([scriptblock]::Create($fn.Extent.Text)) }
    ${script}`;
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], {
    cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
  });
}
function scratch(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'My-bot bootstrap '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('bootstrap keeps source status concise, skips Git changes for the same HEAD, and shows details only in verbose mode', { skip }, t => {
  const dir = scratch(t), remote = path.join(dir, 'remote'), repo = path.join(dir, 'my-agent');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'test.gitconfig') };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd, env: gitEnv, stdio: 'pipe' });
  git(dir, 'init', '-b', 'main', remote);
  const commit = (version: string, note: string) => {
    writeFileSync(path.join(remote, 'package.json'), JSON.stringify({ version }));
    writeFileSync(path.join(remote, 'notes.txt'), note);
    git(remote, 'add', '.');
    git(remote, 'commit', '-m', version);
  };
  commit('1.0.0', 'first');
  const env = { TEST_REPO: repo, TEST_REMOTE: remote, MYBOT_VERBOSE: '' };
  const install = run('Update-MyBotCheckout $env:TEST_REPO main $env:TEST_REMOTE', env);
  assert.match(install, /Downloading My-bot source/);
  assert.equal(install.trim().split(/\r?\n/).length, 1);
  assert.doesNotMatch(install, /v1\.0\.0|[0-9a-f]{7,40}|files changed/);
  assert.doesNotMatch(install, /Cloning into|Receiving objects|Resolving deltas/);

  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/sj00c/my-agent.git');
  const trace = path.join(dir, 'git-trace.log');
  const upToDate = run('Update-MyBotCheckout $env:TEST_REPO main $env:TEST_REMOTE', { ...env, GIT_TRACE: trace });
  assert.equal(upToDate.trim(), 'Checking for My-bot updates...');
  assert.doesNotMatch(upToDate, /source (?:downloaded|updated)|v1\.0\.0|files changed/);
  assert.doesNotMatch(readFileSync(trace, 'utf8'), /\b(?:switch|merge|diff)(?:\s|$)/);

  commit('1.1.0', 'second');
  const update = run('Update-MyBotCheckout $env:TEST_REPO main $env:TEST_REMOTE', env);
  assert.match(update, /Update downloaded \(2 files changed\)/);
  assert.doesNotMatch(update, /v1\.1\.0|[0-9a-f]{7,40}|notes\.txt|package\.json|Fast-forward/);

  commit('1.2.0', 'third');
  const verbose = run('Update-MyBotCheckout $env:TEST_REPO main $env:TEST_REMOTE', { ...env, MYBOT_VERBOSE: '1' });
  assert.match(verbose, /notes\.txt/);
  assert.match(verbose, /My-bot source updated: v1\.2\.0/);
  assert.match(verbose, /2 files changed/);
});

test('bootstrap keeps Git failure details and exit code while masking the home path', { skip }, () => {
  const missing = `my-bot-bootstrap-missing-${process.pid}`;
  const output = run(`
    $remote = Join-Path $HOME $env:TEST_MISSING
    $repo = Join-Path ([IO.Path]::GetTempPath()) ($env:TEST_MISSING + '-checkout')
    try { Update-MyBotCheckout $repo main $remote; throw 'Missing remote unexpectedly cloned' }
    catch {
      $message = $_.Exception.Message
      if ($message -notmatch 'git clone failed \\(exit code 128\\)') { throw "Git exit code missing: $message" }
      if ($message -notmatch 'does not exist|not exist') { throw "Git failure details missing: $message" }
      if ($message -match [regex]::Escape([string]$HOME)) { throw 'The home path leaked' }
      if ($message -notmatch ('~[\\\\/]' + [regex]::Escape($env:TEST_MISSING))) { throw "Masked path missing: $message" }
      Write-Output $message
    }
  `, { TEST_MISSING: missing, MYBOT_VERBOSE: '' });
  assert.match(output, /git clone failed \(exit code 128\)/);
  assert.match(output, new RegExp(missing));
});

test('winget setup remains inside the Git-missing condition', { skip }, () => {
  run(`
    $ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path scripts/install-my-bot.ps1).Path, [ref]$null, [ref]$null)
    foreach ($name in 'Install-Module','winget') {
      $command = $ast.Find({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq $name }, $true)
      if (!$command) { throw "Missing expected command: $name" }
      $guarded = $false
      for ($parent = $command.Parent; $parent; $parent = $parent.Parent) {
        if ($parent -is [Management.Automation.Language.IfStatementAst] -and $parent.Extent.Text -match 'Get-Command git') { $guarded = $true; break }
      }
      if (!$guarded) { throw "$name is not guarded by Git availability" }
    }
  `);
});
