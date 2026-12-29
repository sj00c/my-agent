import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const skip = (() => {
  try { execFileSync(shell, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); return false; }
  catch (error) { if (process.platform === 'win32') throw error; return 'PowerShell not installed'; }
})();
const installer = readFileSync(path.join(root, 'scripts', 'install-windows.ps1'), 'utf8').replaceAll('\r\n', '\n');
const start = installer.indexOf('# WSL 2 (WSL and Virtual Machine Platform');
const endMarker = '\n  $restart = $true\n}';
const end = installer.indexOf(endMarker, start);
if (start < 0 || end < 0) throw new Error('Windows prerequisite block was not found');
const region = installer.slice(start, end + endMarker.length);

function scratch(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'My-bot prerequisites '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function run(dir: string, options: { wslReady?: boolean; dockerPath?: string; denyPath?: string; pending?: boolean; statusError?: boolean; notInstalledZero?: boolean } = {}) {
  mkdirSync(path.join(dir, 'Temp'), { recursive: true });
  const regionFile = path.join(dir, 'prerequisites.ps1');
  const runnerFile = path.join(dir, 'mock-runner.ps1');
  writeFileSync(regionFile, region.replace(/\r?\n/g, '\r\n'), 'ascii');
  const source = String.raw`$ErrorActionPreference = 'Stop'
$env:TEMP = Join-Path $env:TEST_ROOT 'Temp'
$env:ProgramFiles = Join-Path $env:TEST_ROOT 'Program Files'
$env:LOCALAPPDATA = Join-Path $env:TEST_ROOT 'Local AppData'
$env:ProgramData = Join-Path $env:TEST_ROOT 'ProgramData'
$env:USERPROFILE = Join-Path $env:TEST_ROOT 'User'
$env:SystemRoot = 'C:\Windows'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$sid = 'S-1-5-18'
$global:LASTEXITCODE = 0
$global:callLog = @()
$global:childExitCode = 0
$global:runOnceValue = ''
function Step([string]$text) { }
function Have([string]$command) { [bool](Get-Command $command -ErrorAction SilentlyContinue) }
function Invoke-TestWsl {
  if ($args[0] -eq '--status') {
    $global:callLog += 'wsl-status'
    if ($env:TEST_READY -eq '1') { Write-Output 'WSL version: 2.0'; $global:LASTEXITCODE = 0 }
    elseif ($env:TEST_STATUS_ERROR -eq '1') { Write-Output 'Status unavailable.'; $global:LASTEXITCODE = 5 }
    elseif ($env:TEST_NOT_INSTALLED_ZERO -eq '1') { Write-Output 'The Windows Subsystem for Linux is not installed.'; $global:LASTEXITCODE = 0 }
    else { Write-Output 'The Windows Subsystem for Linux is not installed.'; $global:LASTEXITCODE = 1 }
  } else {
    $global:callLog += ('wsl:' + ($args -join ' '))
    $global:LASTEXITCODE = 0
  }
}
Set-Alias -Name wsl -Value Invoke-TestWsl -Scope Global
Set-Alias -Name 'wsl.exe' -Value Invoke-TestWsl -Scope Global
function Invoke-TestDism {
  $global:callLog += 'dism'
  $global:LASTEXITCODE = if ($env:TEST_PENDING -eq '1') { 3010 } else { 0 }
}
Set-Alias -Name 'dism.exe' -Value Invoke-TestDism -Scope Global
function Get-CimInstance([string]$ClassName) {
  if ($ClassName -eq 'Win32_Processor') { [pscustomobject]@{ VirtualizationFirmwareEnabled = $true } }
  else { [pscustomobject]@{ HypervisorPresent = $false } }
}
function Get-ChildItem { throw 'Uninstall registry enumeration is forbidden.' }
function Get-ItemProperty {
  [CmdletBinding()]
  param([string]$LiteralPath)
  if (Test-Path (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe')) { throw 'Registry read after a default Docker match.' }
  if ($env:TEST_DOCKER_CUSTOM -eq '1' -and $LiteralPath -eq 'HKLM:\SOFTWARE\Docker Inc.\Docker Desktop') {
    return [pscustomobject]@{ InstallPath = $env:TEST_CUSTOM_DOCKER }
  }
  return $null
}
function Get-Item {
  [CmdletBinding()]
  param([string]$LiteralPath)
  if ($env:TEST_DENY_PATH -and $LiteralPath -eq $env:TEST_DENY_PATH) {
    Write-Error -Message "Access denied for $LiteralPath." -Category PermissionDenied -ErrorAction Stop
  }
  Microsoft.PowerShell.Management\Get-Item -LiteralPath $LiteralPath -ErrorAction Stop
}
function Invoke-WebRequest {
  [CmdletBinding()]
  param([string]$Uri, [string]$OutFile, [int]$TimeoutSec, [switch]$UseBasicParsing)
  $global:callLog += 'download'
  [IO.File]::WriteAllText($OutFile, 'installer')
}
function Start-Transcript { }
function Stop-Transcript { }
function Get-AuthenticodeSignature {
  $global:callLog += 'signature'
  [pscustomobject]@{ Status = 'Valid'; SignerCertificate = [pscustomobject]@{ Subject = 'O=Docker Inc, C=US' } }
}
function Get-LocalGroupMember { @() }
function Add-LocalGroupMember { $global:callLog += 'add-group' }
function Set-ItemProperty {
  [CmdletBinding()]
  param([string]$Path, [string]$Name, [string]$Value)
  $global:callLog += 'runonce'
  $global:runOnceValue = $Value
}
function Start-Process {
  [CmdletBinding()]
  param([string]$FilePath, [string]$Verb, [string[]]$ArgumentList, [switch]$Wait, [switch]$PassThru)
  if ($FilePath -eq 'powershell.exe') {
    $global:callLog += 'elevation'
    $child = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($ArgumentList[2]))
    $child = $child.Replace("[Security.Principal.SecurityIdentifier]::new('S-1-5-18')", "[pscustomobject]@{ Value = 'S-1-5-18' }")
    $child = $child.Replace('exit $code', '$global:childExitCode = $code')
    . ([scriptblock]::Create($child))
    return [pscustomobject]@{ ExitCode = $global:childExitCode }
  }
  $global:callLog += 'docker-install'
  [pscustomobject]@{ ExitCode = 0 }
}
function Invoke-Prerequisites { . $env:TEST_REGION_FILE }
try {
  Invoke-Prerequisites
} catch {
  if ($env:TEST_EXPECT_READ_ERROR -ne '1') { throw }
  $message = $_.Exception.Message
  if ($message -notmatch 'Could not read Docker Desktop installation files|PermissionDenied|denied') { throw }
  if ($env:TEST_DENY_PATH -and $message.Contains($env:TEST_DENY_PATH)) { throw 'Docker install path leaked in the error.' }
  $global:callLog += 'read-error'
}
Write-Output ('CALLS=' + ($global:callLog -join '|'))
Write-Output ('RUNONCE=' + $global:runOnceValue)
`;
  writeFileSync(runnerFile, source.replace(/\r?\n/g, '\r\n'), 'ascii');
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', runnerFile], {
    cwd: root,
    env: {
      ...process.env,
      TEST_ROOT: dir,
      TEST_REGION_FILE: regionFile,
      TEST_READY: options.wslReady ? '1' : '0',
      TEST_PENDING: options.pending ? '1' : '0',
      TEST_STATUS_ERROR: options.statusError ? '1' : '0',
      TEST_NOT_INSTALLED_ZERO: options.notInstalledZero ? '1' : '0',
      TEST_DOCKER_CUSTOM: options.dockerPath ? '1' : '0',
      TEST_CUSTOM_DOCKER: options.dockerPath ?? '',
      TEST_DENY_PATH: options.denyPath ?? '',
      TEST_EXPECT_READ_ERROR: options.denyPath ? '1' : '0',
    },
    encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
  });
}

test('Docker-only setup leaves a working WSL installation unchanged and still verifies the installer signature', { skip }, t => {
  const dir = scratch(t);
  const output = run(dir, { wslReady: true });
  assert.match(output, /CALLS=wsl-status\|download\|elevation\|signature\|docker-install/);
  assert.doesNotMatch(output, /dism|wsl:--update|wsl:--install|wsl:--set-default-version/);
});

test('the standard Docker executable short-circuits registry reads when WSL is also ready', { skip }, t => {
  const dir = scratch(t);
  const executable = path.join(dir, 'Program Files', 'Docker', 'Docker', 'Docker Desktop.exe');
  mkdirSync(path.dirname(executable), { recursive: true });
  writeFileSync(executable, 'existing Docker');
  const output = run(dir, { wslReady: true });
  assert.match(output, /CALLS=wsl-status/);
  assert.doesNotMatch(output, /registry-query|elevation|download|docker-install/);
});

test('WSL-only setup recognizes Docker in a customized install directory and does not touch it', { skip }, t => {
  const dir = scratch(t);
  const dockerPath = path.join(dir, 'custom docker location');
  mkdirSync(dockerPath, { recursive: true });
  const executable = path.join(dockerPath, 'Docker Desktop.exe');
  writeFileSync(executable, 'existing Docker');
  const output = run(dir, { dockerPath });
  assert.match(output, /CALLS=wsl-status\|elevation\|dism\|dism\|wsl:--update --web-download\|wsl:--set-default-version 2/);
  assert.doesNotMatch(output, /\|download|signature|docker-install/);
  assert.equal(readFileSync(executable, 'utf8'), 'existing Docker');
});

test('an unreadable custom Docker installation path is not mistaken for an absent installation', { skip }, t => {
  const dir = scratch(t);
  const dockerPath = path.join(dir, 'private docker location');
  mkdirSync(dockerPath, { recursive: true });
  const executable = path.join(dockerPath, 'Docker Desktop.exe');
  writeFileSync(executable, 'existing Docker');
  const output = run(dir, { dockerPath, denyPath: executable });
  assert.match(output, /CALLS=wsl-status\|read-error/);
  assert.doesNotMatch(output, new RegExp(executable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('a pending WSL feature restart still records the automatic Docker continuation', { skip }, t => {
  const dir = scratch(t);
  const output = run(dir, { pending: true });
  assert.match(output, /CALLS=wsl-status\|download\|elevation\|dism\|dism\|wsl:--update --web-download\|wsl:--set-default-version 2\|runonce/);
  assert.match(output, /RUNONCE=.*-Resume/);
  assert.doesNotMatch(output, /signature|docker-install/);
});

test('access denied while checking WSL does not start an elevated install', { skip }, t => {
  const dir = scratch(t);
  assert.throws(() => run(dir, { statusError: true }), (err: Error & { stderr?: string }) =>
    /Could not check WSL/.test(err.stderr ?? '') && /exit code 5/.test(err.stderr ?? ''));
});

test('WSL output saying not installed is treated as missing even when status exits zero', { skip }, t => {
  const dir = scratch(t);
  const output = run(dir, { notInstalledZero: true });
  assert.match(output, /CALLS=wsl-status\|download\|elevation\|dism\|dism\|wsl:--update --web-download/);
});
