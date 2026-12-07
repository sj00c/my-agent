# Installs or rebuilds My-bot on Windows from this checkout: Node.js and Python 3.12 (winget, when missing), the
# packages, and the folder app in dist\native\My-bot-win32-x64, which it then starts. WSL, Docker Desktop and the bot
# images are not installed here: the app's own setup card does that (one administrator prompt, one restart).
# ASCII only: Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
# Safe to run again; it rebuilds the app from the current checkout.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Step([string]$text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Have([string]$command) { [bool](Get-Command $command -ErrorAction SilentlyContinue) }
function Run([string]$what) {
  # Native commands do not stop the script on failure by themselves.
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." }
}

if (-not (Have winget)) {
  Step 'winget (Windows package manager)'
  Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
  Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
  Repair-WinGetPackageManager -Latest -Force
  Refresh-Path
}

# `--source winget`: the Microsoft Store source (msstore) fails on many company networks and would abort the install.
$agree = '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements'
# package.json needs Node.js 22.18 or later; an older one already on the PC is upgraded, not skipped.
function NodeOk { if (-not (Have node)) { return $false }; try { [version]((& node -v).TrimStart('v')) -ge [version]'22.18' } catch { $false } }
if (-not (NodeOk)) {
  Step 'Node.js LTS'
  winget install -e --id OpenJS.NodeJS.LTS @agree
  if ($LASTEXITCODE -ne 0 -and (Have node)) { winget upgrade -e --id OpenJS.NodeJS.LTS @agree }
  Refresh-Path
  if (-not (NodeOk)) { throw 'Node.js 22.18 or later is required. Uninstall the old Node.js in Settings > Apps, then run this again.' }
}
# The build bundles a Python for the app and needs CPython 3.12 to fetch its packages.
$python = $null
# With ErrorActionPreference Stop, a native command's redirected stderr would end the script: py without 3.12 is expected.
if (Have py) { try { $python = (& py -3.12 -c 'import sys; print(sys.executable)' 2>$null) } catch { $python = $null } }
if (-not $python) {
  Step 'Python 3.12'
  winget install -e --id Python.Python.3.12 @agree; Run 'Installing Python 3.12'
  Refresh-Path
  $python = (& py -3.12 -c 'import sys; print(sys.executable)'); Run 'Finding Python 3.12'
}
$env:MYBOT_BUILD_PYTHON = $python
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $python, 'User')

Step 'Packages (npm ci)'
npm ci; Run 'npm ci'

Step 'Building the app (a few minutes)'
npm run desktop:package:win; Run 'Building the app'

$exe = Join-Path $repo 'dist\native\My-bot-win32-x64\My-bot.exe'
Step "Starting $exe"
Start-Process -FilePath $exe
Write-Host "`nMy-bot is starting. On first start, use the setup card's first button: it installs WSL and Docker Desktop (one administrator prompt, one restart) and then the bot images." -ForegroundColor Green
