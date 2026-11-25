// Restart-to-update for the self-contained Windows folder app. Windows keeps a running program's folder locked, so the
// rebuilt folder can only replace it after My-bot exits: a detached PowerShell helper waits for the process, swaps
// the folders (keeping the old one until the new one is in place), carries the loaded bot images over and starts the
// new My-bot.exe. Any failure puts the old folder back and starts it, so the PC is never left without the app.

/** The helper. Parameters arrive as separate process arguments, so paths need no quoting inside the script. */
export const WINDOWS_SWAP_SCRIPT = String.raw`param(
  [Parameter(Mandatory)][int]$WaitPid,
  [Parameter(Mandatory)][string]$Install,
  [Parameter(Mandatory)][string]$Staged,
  [Parameter(Mandatory)][string]$Staging,
  [Parameter(Mandatory)][string]$Log
)
$ErrorActionPreference = 'Stop'
function Note([string]$text) { Add-Content -LiteralPath $Log -Value ("{0:u} {1}" -f (Get-Date), $text) }
function Retry([scriptblock]$action, [string]$what) {
  for ($i = 1; $i -le 60; $i++) {
    try { & $action; return } catch { if ($i -eq 60) { throw "$what failed: $($_.Exception.Message)" }; Start-Sleep -Milliseconds 500 }
  }
}
$exe = Join-Path $Install 'My-bot.exe'
$backup = "$Install.previous"
try { Wait-Process -Id $WaitPid -Timeout 120 -ErrorAction SilentlyContinue } catch {}
Note "My-bot ($WaitPid) exited; installing $Staged into $Install"
try {
  if (Test-Path -LiteralPath $backup) { Retry { Remove-Item -LiteralPath $backup -Recurse -Force } 'Removing the previous backup' }
  # Helper processes and antivirus scans can hold the folder for a moment after My-bot exits.
  Retry { Rename-Item -LiteralPath $Install -NewName (Split-Path -Leaf $backup) } 'Moving the running app aside'
} catch { Note $_.Exception.Message; Start-Process -FilePath $exe; exit 1 }
try {
  if ([IO.Path]::GetPathRoot($Staged) -eq [IO.Path]::GetPathRoot($Install)) { Retry { Move-Item -LiteralPath $Staged -Destination $Install } 'Moving the new app in' }
  else { Copy-Item -LiteralPath $Staged -Destination $Install -Recurse }
  if (-not (Test-Path -LiteralPath $exe)) { throw 'The new app has no My-bot.exe.' }
  # Bot images exported by npm run desktop:package:win:full are not rebuilt by an update.
  $oldImages = Join-Path $backup 'resources\app\images'
  $newImages = Join-Path $Install 'resources\app\images'
  if ((Test-Path -LiteralPath $oldImages) -and -not (Test-Path -LiteralPath $newImages)) { Move-Item -LiteralPath $oldImages -Destination $newImages }
} catch {
  Note "Update failed, restoring the previous app: $($_.Exception.Message)"
  if (Test-Path -LiteralPath $Install) { Remove-Item -LiteralPath $Install -Recurse -Force -ErrorAction SilentlyContinue }
  Rename-Item -LiteralPath $backup -NewName (Split-Path -Leaf $Install)
  Start-Process -FilePath $exe
  exit 1
}
Start-Process -FilePath $exe -WorkingDirectory $Install
Note 'Updated and restarted.'
Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue
`;

export interface WindowsSwap { waitPid: number; install: string; staged: string; staging: string; log: string; script: string }

/** powershell.exe arguments that run the helper script file with these values. */
export function windowsSwapArguments(swap: WindowsSwap): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', swap.script,
    '-WaitPid', String(swap.waitPid), '-Install', swap.install, '-Staged', swap.staged, '-Staging', swap.staging, '-Log', swap.log];
}
