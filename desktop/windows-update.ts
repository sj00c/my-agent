// Restart-to-update for the self-contained Windows folder app. Windows keeps a running program's folder locked, so the
// rebuilt folder can only replace it after My-bot exits: a PowerShell helper (see startWindowsSwap) waits for it, swaps
// the folders (keeping the old one until the new one is in place), carries the loaded bot images over and starts the
// new My-bot.exe. Any failure starts the old app again with UPDATE_FAILED_FLAG, so the PC is never left without the
// app and the user is told why nothing changed.

import { spawn, type ChildProcess } from 'node:child_process';

/** Passed to the app the helper starts when the update was not installed: the app shows the reason from the log. */
export const UPDATE_FAILED_FLAG = '--update-failed';

/**
 * The helper. It runs as a command, not as a script file: an execution policy set by Group Policy (common on company PCs)
 * overrides `-ExecutionPolicy Bypass` and refuses an unsigned .ps1, but does not apply to commands. Parameters arrive
 * through environment variables, so paths need no quoting.
 */
export const WINDOWS_SWAP_SCRIPT = String.raw`param(
  [Parameter(Mandatory)][int]$WaitPid,
  [Parameter(Mandatory)][string]$Install,
  [Parameter(Mandatory)][string]$Staged,
  [Parameter(Mandatory)][string]$Staging,
  [Parameter(Mandatory)][string]$Log,
  [Parameter(Mandatory)][string]$Ready,
  [int]$WaitSeconds = 120
)
$ErrorActionPreference = 'Stop'
# A one-line repair install and the in-app swap must never replace the same folder at once.
# If the install owns this guard, do not signal Ready: the running app should not quit for this swap.
$guard = $null
try {
if ($env:OS -eq 'Windows_NT') {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $created = $false
  $guard = [Threading.Mutex]::new($false, "Global\My-bot-install-$sid", [ref]$created)
  if (!$created) { throw 'My-bot installation already in progress.' }
}
# My-bot quits only after this file appears: a PC that does not run the helper keeps the app it has.
Set-Content -LiteralPath $Ready -Value $PID
# UTF-8, which the app reads back (Korean folder names and Windows messages). A log that cannot be written must not stop the swap.
function Note([string]$text) { try { Add-Content -LiteralPath $Log -Encoding UTF8 -Value ("{0:u} {1}" -f (Get-Date), $text) } catch {} }
function Retry([scriptblock]$action, [string]$what) {
  for ($i = 1; $i -le 60; $i++) {
    try { & $action; return } catch { if ($i -eq 60) { throw "$what failed: $($_.Exception.Message)" }; Start-Sleep -Milliseconds 500 }
  }
}
$exe = Join-Path $Install 'My-bot.exe'
$backup = "$Install.previous"
# Starts the app that is still in place and has it tell the user the update did not happen.
function Fail([string]$text, [string]$app = $exe) { Note $text; Start-Process -FilePath $app -ArgumentList '${UPDATE_FAILED_FLAG}'; exit 1 }
for ($i = 0; $i -lt $WaitSeconds -and (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue); $i++) {
  if (!(Test-Path -LiteralPath $Ready)) { exit 1 }
  Wait-Process -Id $WaitPid -Timeout 1 -ErrorAction SilentlyContinue
}
if (!(Test-Path -LiteralPath "$Ready.apply")) { exit 1 }
Note "Installing $Staged into $Install after My-bot ($WaitPid)"
# Its folder cannot be moved while it runs; the running app shows this when the second start reaches it.
if (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) { Fail "My-bot did not quit within $WaitSeconds seconds, so nothing was changed." }
# Electron children can outlive the parent. A path merely inside the installation is not proof of ownership.
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$helpers = @($exe, (Join-Path $Install 'crashpad_handler.exe'), (Join-Path $Install 'crashpad_handler'))
function Holders {
  Get-Process -ErrorAction SilentlyContinue | Where-Object {
    # A Windows session identifies the logged-in desktop. POSIX session IDs instead change on detach.
    try { $_.Id -ne $PID -and ($env:OS -ne 'Windows_NT' -or $_.SessionId -eq $session) -and $_.Path -in $helpers } catch { $false }
  }
}
for ($i = 0; $i -lt 20 -and @(Holders).Count; $i++) { Start-Sleep -Milliseconds 500 }
$left = @(Holders)
if ($left.Count) {
  Note "Stopping processes still running from the app folder: $(($left | ForEach-Object { "$($_.ProcessName) ($($_.Id))" }) -join ', ')"
  $left | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
}
try {
  if (Test-Path -LiteralPath $backup) { Retry { Remove-Item -LiteralPath $backup -Recurse -Force } 'Removing the previous backup' }
  # Helper processes and antivirus scans can hold the folder for a moment after My-bot exits.
  Retry { Rename-Item -LiteralPath $Install -NewName (Split-Path -Leaf $backup) } 'Moving the running app aside'
} catch { Fail $_.Exception.Message }
try {
  if ([IO.Path]::GetPathRoot($Staged) -eq [IO.Path]::GetPathRoot($Install)) { Retry { Move-Item -LiteralPath $Staged -Destination $Install } 'Moving the new app in' }
  else { Copy-Item -LiteralPath $Staged -Destination $Install -Recurse }
  if (-not (Test-Path -LiteralPath $exe)) { throw 'The new app has no My-bot.exe.' }
  # Bot images exported by npm run desktop:package:win:full are not rebuilt by an update.
  $oldImages = Join-Path $backup 'resources\app\images'
  $newImages = Join-Path $Install 'resources\app\images'
  if ((Test-Path -LiteralPath $oldImages) -and -not (Test-Path -LiteralPath $newImages)) { Move-Item -LiteralPath $oldImages -Destination $newImages }
} catch {
  $reason = "Update failed, restoring the previous app: $($_.Exception.Message)"
  try {
    if (Test-Path -LiteralPath $Install) { Remove-Item -LiteralPath $Install -Recurse -Force }
    Rename-Item -LiteralPath $backup -NewName (Split-Path -Leaf $Install)
  } catch { Fail "$reason The previous app could not be moved back ($($_.Exception.Message)); it runs from $backup." (Join-Path $backup 'My-bot.exe') }
  Fail $reason
}
# Not started in $Install: a process holds its working directory open, and so does every helper the app starts from
# it, which is what kept the next update from moving this folder aside.
Start-Process -FilePath $exe
Note 'Updated and restarted.'
Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
try {
  # The staged build's node_modules is a junction to the checkout's: the link itself is removed, never what it points to.
  $link = Get-Item -LiteralPath (Join-Path $Staging 'node_modules') -Force -ErrorAction SilentlyContinue
  if ($link -and ($link.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $link.Delete() }
  Remove-Item -LiteralPath $Staging -Recurse -Force
} catch { Note "Left the staged build $Staging in place: $($_.Exception.Message)" }
} finally { if ($guard) { $guard.Dispose() } }
`;

export interface WindowsSwap { waitPid: number; install: string; staged: string; staging: string; log: string; ready: string; script: string; waitSeconds?: number }

const SWAP_PARAMETERS = { WaitPid: 'MYBOT_UPDATE_PID', Install: 'MYBOT_UPDATE_INSTALL', Staged: 'MYBOT_UPDATE_STAGED', Staging: 'MYBOT_UPDATE_STAGING', Log: 'MYBOT_UPDATE_LOG', Ready: 'MYBOT_UPDATE_READY', WaitSeconds: 'MYBOT_UPDATE_WAIT' } as const;

/**
 * powershell.exe arguments and environment for the helper script (the file at `script`) with these values: `helper` runs
 * it in that PowerShell, `relay` starts it in a new hidden PowerShell and returns at once (see startWindowsSwap).
 */
export function windowsSwapLaunch(swap: WindowsSwap): { helper: string[]; relay: string[]; env: Record<string, string> } {
  const values = { WaitPid: String(swap.waitPid), Install: swap.install, Staged: swap.staged, Staging: swap.staging, Log: swap.log, Ready: swap.ready, WaitSeconds: String(swap.waitSeconds ?? 120) };
  const command = `& ([scriptblock]::Create([IO.File]::ReadAllText($env:MYBOT_UPDATE_SCRIPT)))${Object.entries(SWAP_PARAMETERS).map(([name, variable]) => ` -${name} $env:${variable}`).join('')}`;
  const helper = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
  // The started PowerShell inherits this one's environment (the parameters) and working directory.
  const relay = `Start-Process -FilePath (Get-Process -Id $PID).Path -WorkingDirectory (Get-Location).ProviderPath -WindowStyle Hidden -ArgumentList ${helper.map(arg => `'${arg}'`).join(',')}`;
  return {
    helper,
    relay: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', relay],
    env: { MYBOT_UPDATE_SCRIPT: swap.script, ...Object.fromEntries(Object.entries(SWAP_PARAMETERS).map(([name, variable]) => [variable, values[name as keyof typeof values]])) },
  };
}

/**
 * Starts the helper so that it outlives My-bot. Not as a detached process: powershell.exe started without a console
 * (Node's `detached` on Windows) exits 0 without running anything. A plain child process ends with My-bot (Node keeps
 * its children in a job that closes with it), so that child only relays: Start-Process starts the helper outside the
 * job and the relay exits 0. A nonzero exit means the relay itself was refused. The helper writes its process id to
 * `ready` once it runs.
 */
export function startWindowsSwap(powershell: string, swap: WindowsSwap, cwd: string): ChildProcess {
  const launch = windowsSwapLaunch(swap);
  return spawn(powershell, launch.relay, { cwd, env: { ...process.env, ...launch.env }, stdio: 'ignore', windowsHide: true });
}

/** What the helper noted in its last run (update.log), without the timestamps: the reason an update was not installed. */
export function lastSwapNotes(log: string): string {
  const lines = log.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const start = lines.findLastIndex(line => / Installing .* after My-bot \(\d+\)$/.test(line));
  return lines.slice(start + 1).map(line => line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ /, '')).join('\n');
}
