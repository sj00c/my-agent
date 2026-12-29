# Installs or rebuilds My-bot on Windows from this checkout: Node.js and Python 3.12 (winget, when missing), the
# packages, the folder app in dist\native\My-bot-win32-x64 with Desktop and Start menu shortcuts, then WSL and Docker
# Desktop (one administrator prompt, then a restart) when missing. The bot images are made by the app's setup card.
# ASCII only: Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
# Safe to run again; it rebuilds the app from the current checkout. -Resume (run by Windows after the restart that turns
# on the WSL features) skips the build and goes on with Docker Desktop.
param([switch]$Resume)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'windows-install-processes.ps1')
. (Join-Path $PSScriptRoot 'windows-install-start.ps1')

function Step([string]$text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Have([string]$command) { [bool](Get-Command $command -ErrorAction SilentlyContinue) }
function Run([string]$what) {
  # Native commands do not stop the script on failure by themselves.
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." }
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$created = $false
$guard = [Threading.Mutex]::new($false, "Global\My-bot-install-$sid", [ref]$created)
Push-Location -LiteralPath $repo
try {
if (!$created) { throw 'Another My-bot installation or update is in progress. Try again when it finishes.' }
if (-not $Resume) {
function Ensure-Winget {
  if (Have winget) { return }
  Step 'winget (Windows package manager)'
  Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
  Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
  Repair-WinGetPackageManager -Latest -Force
  Refresh-Path
}

# `--source winget`: the Microsoft Store source (msstore) fails on many company networks and would abort the install.
$agree = '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements'
# package.json needs Node.js 24.11 or later; an older one already on the PC is upgraded, not skipped.
function NodeOk { if (-not (Have node)) { return $false }; try { [version]((& node -v).TrimStart('v')) -ge [version]'24.11' } catch { $false } }
if (-not (NodeOk)) {
  Ensure-Winget
  Step 'Node.js LTS'
  winget install -e --id OpenJS.NodeJS.LTS @agree
  if ($LASTEXITCODE -ne 0 -and (Have node)) { winget upgrade -e --id OpenJS.NodeJS.LTS @agree }
  Refresh-Path
  if (-not (NodeOk)) { throw 'Node.js 24.11 or later is required. Uninstall the old Node.js in Settings > Apps, then run this again.' }
}
# The build bundles a Python for the app and needs CPython 3.12 to fetch its packages.
$python = $null
# With ErrorActionPreference Stop, a native command's redirected stderr would end the script: py without 3.12 is expected.
if (Have py) { try { $python = (& py -3.12 -c 'import sys; print(sys.executable)' 2>$null) } catch { $python = $null } }
if (-not $python) {
  Ensure-Winget
  Step 'Python 3.12'
  winget install -e --id Python.Python.3.12 @agree; Run 'Installing Python 3.12'
  Refresh-Path
  $python = (& py -3.12 -c 'import sys; print(sys.executable)'); Run 'Finding Python 3.12'
}
$env:MYBOT_BUILD_PYTHON = $python

Step 'Checking port 4318 and closing the previous My-bot'
Stop-MyBotForInstall -Repo $repo
[Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $python, 'User')
Step 'Packages (npm ci)'
npm.cmd ci --no-audit --no-fund; Run 'npm ci'

Step 'Building the app (a few minutes)'
$oldMode = $env:MYBOT_INSTALL_REBUILD
try {
  $env:MYBOT_INSTALL_REBUILD = '1'
  npm.cmd run desktop:package:win; Run 'Building the app'
} finally { $env:MYBOT_INSTALL_REBUILD = $oldMode }
}

$exe = Join-Path $repo 'dist\native\My-bot-win32-x64\My-bot.exe'
if (-not (Test-Path $exe)) { throw "$exe is missing; run the install again without -Resume." }
Step 'Shortcuts (Desktop and Start menu)'
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  $link = $shell.CreateShortcut((Join-Path $folder 'My-bot.lnk'))
  $link.TargetPath = $exe; $link.WorkingDirectory = $repo; $link.Save()
}

# WSL 2 (WSL and Virtual Machine Platform features, the WSL package) and Docker Desktop. Installed here, in this visible
# window, rather than from the app: they need an administrator, and a failure has to be readable. One elevated process
# does all of it, so there is one prompt.
$env:WSL_UTF8 = '1'
$wslReady = $false
if (Have wsl) { try { $status = (& wsl.exe --status 2>&1 | Out-String); $wslReady = ($LASTEXITCODE -eq 0) -and ($status -notmatch 'not installed') } catch { $wslReady = $false } }
$dockerReady = Test-Path (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe')
$restart = $false
if (-not $wslReady -or -not $dockerReady) {
  # WSL 2 runs a virtual machine: the CPU's virtualization (Intel VT-x / AMD SVM) must be on in the BIOS/UEFI. When a
  # hypervisor already runs, Windows reports the firmware flag as off, so that case counts as on.
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  $hypervisor = (Get-CimInstance Win32_ComputerSystem).HypervisorPresent
  if (-not $hypervisor -and -not $cpu.VirtualizationFirmwareEnabled) {
    throw 'CPU virtualization is turned off in the BIOS/UEFI, and WSL 2 and Docker need it. Restart into the BIOS/UEFI setup (usually F2 or Del at power-on), turn on Intel VT-x / Intel Virtualization Technology or AMD SVM, save, then run this again.'
  }
  $dockerSetup = Join-Path $env:TEMP 'My-bot-DockerDesktopInstaller.exe'
  # RunOnce resumes after DISM. Reuse the completed download across that reboot;
  # the elevated process still checks the signature on its private copy before running it.
  if (-not $dockerReady -and !($Resume -and (Test-Path -LiteralPath $dockerSetup -PathType Leaf))) {
    Step 'Downloading Docker Desktop (about 600 MB)'
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing "https://desktop.docker.com/win/main/$arch/Docker%20Desktop%20Installer.exe" -OutFile "$dockerSetup.part" -TimeoutSec 1800
    Move-Item -LiteralPath "$dockerSetup.part" -Destination $dockerSetup -Force
  }
  Step 'Installing WSL and Docker Desktop (choose Yes in the administrator prompt)'
  $log = Join-Path $env:TEMP 'my-bot-wsl-docker.log'
  # Single-quoted literals in the elevated script: a ' in a user name or path is doubled.
  function Lit([string]$value) { "'" + $value.Replace("'", "''") + "'" }
  # Values go in as literals; the elevated process shares no variables with this one.
  $elevated = @"
`$ErrorActionPreference = 'Continue'
Start-Transcript -Path $(Lit $log) -Force | Out-Null
`$code = 0
# Docker Desktop's WSL 2 backend needs both Windows features: WSL and Virtual Machine Platform. Turned on explicitly
# (idempotent; 3010 = on after the restart) rather than trusting `wsl --install` to do it on every Windows version.
`$pending = `$false
foreach (`$feature in 'Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform') {
  dism.exe /online /enable-feature /featurename:`$feature /all /norestart
  if (`$LASTEXITCODE -eq 3010) { `$pending = `$true }
  elseif (`$LASTEXITCODE -ne 0) { Write-Host "Turning on `$feature failed (dism exit code `$LASTEXITCODE)."; `$code = 1 }
}
# The WSL package and its Linux kernel, from GitHub rather than the Microsoft Store (blocked on many company networks).
wsl.exe --update --web-download
if (`$LASTEXITCODE -ne 0) { wsl.exe --update }
if (`$LASTEXITCODE -ne 0) { wsl.exe --install --no-distribution --web-download }
# Not fatal: some Windows versions only take it after the restart, and My-bot's setup card then offers the WSL update.
if (`$LASTEXITCODE -ne 0) { Write-Host "The WSL package was not installed yet (exit code `$LASTEXITCODE); My-bot offers it again after the restart." }
wsl.exe --set-default-version 2 2>&1 | Out-Null
# Docker Desktop's installer turns the same features on itself (Enable-WindowsOptionalFeature) and fails while they
# still wait for a restart: it runs after the restart instead (exit 10 = restart, then -Resume).
if (`$code -eq 0 -and `$pending -and -not `$$dockerReady) { `$code = 10 }
elseif (`$code -eq 0 -and -not `$$dockerReady) {
  # The installer runs Windows PowerShell for that step; a PowerShell 7 module path breaks its Dism module.
  `$env:PSModulePath = "`$env:ProgramFiles\WindowsPowerShell\Modules;`$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
  # Run the installer from an administrator-only copy, and only when Docker Inc. signed it: the download sat in the
  # user's TEMP, which any program of this user can change before the prompt is answered.
  `$setup = Join-Path `$env:ProgramData 'My-bot\DockerDesktopInstaller.exe'
  New-Item -ItemType Directory -Force (Split-Path `$setup) | Out-Null
  Copy-Item -LiteralPath $(Lit $dockerSetup) -Destination `$setup -Force
  `$sig = Get-AuthenticodeSignature -LiteralPath `$setup
  if (`$sig.Status -ne 'Valid' -or `$sig.SignerCertificate.Subject -notmatch 'O=Docker Inc') { Write-Host "The Docker Desktop installer is not signed by Docker Inc. (`$(`$sig.Status))."; Stop-Transcript | Out-Null; exit 3 }
  `$p = Start-Process -FilePath `$setup -ArgumentList 'install', '--quiet', '--accept-license', '--backend=wsl-2' -Wait -PassThru
  if (@(0, 3010) -notcontains `$p.ExitCode) { Write-Host "Docker Desktop installer failed (exit code `$(`$p.ExitCode))."; `$code = 2 }
  # The account that runs My-bot needs the docker-users group, also when the prompt was answered with another account.
  Remove-Item -LiteralPath `$setup -ErrorAction SilentlyContinue
  try {
    `$member = [Security.Principal.SecurityIdentifier]::new($(Lit $sid))
    if (-not (Get-LocalGroupMember -Group 'docker-users' -ErrorAction Stop | Where-Object { `$_.SID -eq `$member })) {
      Add-LocalGroupMember -Group 'docker-users' -Member `$member.Value -ErrorAction Stop
    }
  } catch {
    Write-Host "Could not add the original Windows user to docker-users. Ask IT to check group membership: `$_"
    `$code = 4
  }
}
Stop-Transcript | Out-Null
exit `$code
"@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($elevated))
  try { $process = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile', '-EncodedCommand', $encoded }
  catch { throw 'The administrator prompt was declined or is not allowed on this PC. WSL and Docker Desktop need an administrator; run this again and choose Yes, or ask IT to install them.' }
  if ($process.ExitCode -eq 10) {
    # Windows runs this script again at the next sign-in, which then installs Docker Desktop (one more prompt).
    $again = "powershell.exe -NoProfile -ExecutionPolicy Bypass -NoExit -File `"$PSCommandPath`" -Resume"
    Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce' -Name 'My-bot install' -Value $again
    Write-Host "`nWSL is turned on. Restart Windows now: after signing in, this install continues by itself with Docker Desktop (choose Yes in the administrator prompt again)." -ForegroundColor Green
    return
  }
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
  Step 'Starting My-bot'
  # A process that appeared during the build is not the old installation. Never close it.
  Assert-MyBotPortFree
  Start-InstalledMyBot -Exe $exe -Repo $repo
  Write-Host "`nIf the setup card asks, press its first button to make the bot images (10 to 30 minutes)." -ForegroundColor Green
}
} finally {
  Pop-Location
  $guard.Dispose()
}
