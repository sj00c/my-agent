# Installs or rebuilds My-bot on Windows from this checkout: Node.js and Python 3.12 (winget, when missing), the
# packages, the folder app in dist\native\My-bot-win32-x64 with Desktop and Start menu shortcuts, then WSL and Docker
# Desktop (one administrator prompt, then a restart) when missing. The bot images are made by the app's setup card.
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
Step 'Shortcuts (Desktop and Start menu)'
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  $link = $shell.CreateShortcut((Join-Path $folder 'My-bot.lnk'))
  $link.TargetPath = $exe; $link.WorkingDirectory = Split-Path $exe; $link.Save()
}

# WSL and Docker Desktop. Installed here, in this visible window, rather than from the app: their installers need an
# administrator, and a failure has to be readable. One elevated process does both, so there is one prompt.
$env:WSL_UTF8 = '1'
$wslReady = $false
if (Have wsl) { try { $status = (& wsl.exe --status 2>&1 | Out-String); $wslReady = ($LASTEXITCODE -eq 0) -and ($status -notmatch 'not installed') } catch { $wslReady = $false } }
$dockerReady = Test-Path (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe')
$restart = $false
if (-not $wslReady -or -not $dockerReady) {
  $dockerSetup = Join-Path $env:TEMP 'DockerDesktopInstaller.exe'
  if (-not $dockerReady) {
    Step 'Downloading Docker Desktop (about 600 MB)'
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing "https://desktop.docker.com/win/main/$arch/Docker%20Desktop%20Installer.exe" -OutFile $dockerSetup
  }
  Step 'Installing WSL and Docker Desktop (choose Yes in the administrator prompt)'
  $log = Join-Path $env:TEMP 'my-bot-wsl-docker.log'
  $user = "$env:USERDOMAIN\$env:USERNAME"
  # Values go in as literals; the elevated process shares no variables with this one.
  $elevated = @"
`$ErrorActionPreference = 'Continue'
Start-Transcript -Path '$log' -Force | Out-Null
`$code = 0
if (-not `$$wslReady) {
  wsl.exe --install --no-distribution
  if (`$LASTEXITCODE -ne 0) {
    # Older Windows: wsl.exe has no --install options; turn the two features on directly.
    dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
    `$a = `$LASTEXITCODE
    dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
    if (@(0, 3010) -notcontains `$a -or @(0, 3010) -notcontains `$LASTEXITCODE) { Write-Host 'Turning on WSL failed.'; `$code = 1 }
  }
}
if (-not `$$dockerReady) {
  `$p = Start-Process -FilePath '$dockerSetup' -ArgumentList 'install', '--quiet', '--accept-license', '--backend=wsl-2' -Wait -PassThru
  if (@(0, 3010) -notcontains `$p.ExitCode) { Write-Host "Docker Desktop installer failed (exit code `$(`$p.ExitCode))."; `$code = 2 }
  # The account that runs My-bot needs the docker-users group, also when the prompt was answered with another account.
  net.exe localgroup docker-users '$user' /add 2>&1 | Out-Null
}
Stop-Transcript | Out-Null
exit `$code
"@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($elevated))
  try { $process = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile', '-EncodedCommand', $encoded }
  catch { throw 'The administrator prompt was declined or is not allowed on this PC. WSL and Docker Desktop need an administrator; run this again and choose Yes, or ask IT to install them.' }
  if ($process.ExitCode -ne 0) {
    if (Test-Path $log) { Get-Content $log | Select-Object -Last 30 | Write-Host }
    throw "Installing WSL or Docker Desktop failed (exit code $($process.ExitCode)). The lines above are from $log."
  }
  Remove-Item $dockerSetup -ErrorAction SilentlyContinue
  $restart = $true
}

if ($restart) {
  Write-Host "`nAlmost done. Restart Windows now, then open My-bot from the Desktop icon. Its setup card's first button makes the bot images (10 to 30 minutes)." -ForegroundColor Green
} else {
  Step "Starting $exe"
  Start-Process -FilePath $exe
  Write-Host "`nMy-bot is starting. If the setup card asks, press its first button to make the bot images (10 to 30 minutes)." -ForegroundColor Green
}
