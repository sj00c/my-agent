# Dot-sourced by install-windows.ps1. Keep this file ASCII for Windows PowerShell 5.1.
function Assert-MyBotIdle([string]$Repo) {
  # The earliest releases have no authenticated status endpoint. Inspect only session state,
  # never send cookies or requests to a process that might have taken over the port.
  $root = if ($env:AGENT_DESK_DATA_DIR) { $env:AGENT_DESK_DATA_DIR } else { Join-Path $env:APPDATA 'My-bot\data' }
  $probe = @'
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
for (const dir of process.argv.slice(2)) {
  const file = path.join(dir, 'sessions.sqlite');
  try { fs.statSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sessions WHERE status = 'running' LIMIT 1").get()) console.log('busy');
  } finally { db.close(); }
}
'@
  $state = $probe | node --disable-warning=ExperimentalWarning - $root (Join-Path $Repo '.agent-desk')
  if ($LASTEXITCODE -ne 0) { throw 'Could not check running tasks. Quit My-bot from the tray, then retry.' }
  if ($state -contains 'busy') { throw 'A My-bot task is running. Let it finish, then run the same install command again.' }
}

function Assert-MyBotStartup($Report, [int]$DesktopId, [string]$Version, [int[]]$Listeners) {
  if ($Report.desktop -ne $DesktopId -or $Report.version -cne $Version) {
    throw "Unexpected My-bot process or version. Expected $Version (PID $DesktopId), got $($Report.version) (PID $($Report.desktop))."
  }
  if ($Report.ready -isnot [bool] -or !$Report.ready -or !$Report.server -or $Listeners -notcontains [int]$Report.server) {
    throw 'My-bot did not start its own server on 127.0.0.1:4318. Check the startup dialog and the process using port 4318.'
  }
}

function Start-InstalledMyBot([string]$Exe, [string]$Repo) {
  $version = (Get-Content -LiteralPath (Join-Path $Repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $app = Join-Path (Split-Path -Parent $Exe) 'resources\app'
  $installed = (Get-Content -LiteralPath (Join-Path $app 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  if (!$version -or $version -cne $installed) { throw "Installed version $installed does not match $version. Run the installation again." }
  $id = [Guid]::NewGuid().ToString('N')
  $folder = Join-Path ([IO.Path]::GetTempPath()) "my-bot-install-$id"
  $file = Join-Path $folder 'startup.json'
  $null = New-Item -ItemType Directory -Path $folder
  try {
    $previous = $env:MYBOT_INSTALL_CHECK
    try {
      $env:MYBOT_INSTALL_CHECK = $id
      $desktop = Start-Process -FilePath $Exe -WorkingDirectory $Repo -PassThru
    } finally { $env:MYBOT_INSTALL_CHECK = $previous }
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $file)) {
      if ($desktop.HasExited) { throw "My-bot exited (code $($desktop.ExitCode)). Close other copies, including the tray, and retry." }
      if ($elapsed.Elapsed.TotalMinutes -ge 10) {
        throw 'Startup is not confirmed. If My-bot is moving data, let it finish before retrying. Check the startup dialog.'
      }
      Start-Sleep -Milliseconds 500
    }
    $report = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {
      $_.LocalPort -eq 4318 -and $_.LocalAddress -eq '127.0.0.1'
    } | ForEach-Object { $_.OwningProcess })
    Assert-MyBotStartup $report $desktop.Id $version $listeners
    if ($desktop.HasExited) { throw 'My-bot exited during startup.' }
    Write-Host "My-bot v$version is ready." -ForegroundColor Green
    if ($env:MYBOT_VERBOSE -eq '1') { Write-Host "Desktop PID $($desktop.Id), server PID $($report.server), port 4318." }
  } finally {
    foreach ($name in 'startup.json', 'startup.json.tmp') {
      Remove-Item -LiteralPath (Join-Path $folder $name) -Force -ErrorAction SilentlyContinue
    }
    try { [IO.Directory]::Delete($folder) } catch { Write-Warning "Could not remove $folder" }
  }
}
