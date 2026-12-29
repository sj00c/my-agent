# Installs or rebuilds My-bot on Windows from this checkout: Node.js and Python 3.12 (winget, when missing), the
# packages, the folder app in dist\native\My-bot-win32-x64 with Desktop and Start menu shortcuts, then WSL and Docker
# Desktop (one administrator prompt, then a restart) when missing. The bot images are made by the app's setup card.
# ASCII only: Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
# A matching installation is kept unless MYBOT_REPAIR=1. -Resume (run by Windows after the restart that turns
# on the WSL features) skips the build and goes on with Docker Desktop.
param([switch]$Resume)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'windows-install-processes.ps1')
. (Join-Path $PSScriptRoot 'windows-install-start.ps1')

function Step([string]$text) { Write-Host "== $text" -ForegroundColor Cyan }
function Invoke-InstallNpm([string[]]$Arguments, [string]$Operation) {
  # Windows PowerShell wraps redirected native stderr in ErrorRecord. Keep errors
  # and warnings, but omit npm script echoes and esbuild file inventories.
  $details = $env:MYBOT_VERBOSE -match '^(1|true|yes)$'
  & {
    $ErrorActionPreference = 'Continue'
    npm.cmd @Arguments 2>&1 | ForEach-Object {
      $line = ([string]$_).TrimEnd()
      if (!$details -and (!$line -or $line.TrimStart() -match '^(> |dist[\\/].*\s+[0-9.]+[km]b|.*Done in \d+ms$|added \d+ packages? in )')) { return }
      Write-Host ($line -replace [regex]::Escape($HOME), '~' -replace [regex]::Escape($HOME.Replace('\','/')), '~')
    }
  }
  Run $Operation
}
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
$exe = Join-Path $repo 'dist\native\My-bot-win32-x64\My-bot.exe'
$version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$current = $false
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
if (Test-Path -LiteralPath $exe) { Step 'Checking installed files' }
$state = 'install'
if ($env:MYBOT_REPAIR -ne '1' -and !(Test-Path -LiteralPath "$(Split-Path -Parent $exe).install-backup")) {
  $state = & node scripts/windows-install-state.mjs
  Run 'Checking the installed app'
}
$current = $state -eq 'current'
}
if (!$Resume -and !$current) {
# The build bundles a Python for the app and needs CPython 3.12 to fetch its packages.
$python = $null
# With ErrorActionPreference Stop, a native command's redirected stderr would end the script: py without 3.12 is expected.
if ($env:MYBOT_BUILD_PYTHON -and (Test-Path -LiteralPath $env:MYBOT_BUILD_PYTHON -PathType Leaf)) {
  try { $python = & $env:MYBOT_BUILD_PYTHON -c 'import sys,pip; print(sys.executable) if sys.version_info[:2] == (3,12) else None' 2>$null } catch { $python = $null }
}
if (!$python -and (Have py)) { try { $python = (& py -3.12 -c 'import sys,pip; print(sys.executable)' 2>$null) } catch { $python = $null } }
if (-not $python) {
  Ensure-Winget
  Step 'Python 3.12'
  winget install -e --id Python.Python.3.12 @agree; Run 'Installing Python 3.12'
  Refresh-Path
  $python = (& py -3.12 -c 'import sys; print(sys.executable)'); Run 'Finding Python 3.12'
}
Step 'Checking for running tasks and port conflicts'
Stop-MyBotForInstall -Repo $repo
$env:MYBOT_BUILD_PYTHON = $python
if ([Environment]::GetEnvironmentVariable('MYBOT_BUILD_PYTHON', 'User') -ne $python) {
  [Environment]::SetEnvironmentVariable('MYBOT_BUILD_PYTHON', $python, 'User')
}
$reuse = $false
if ($state -eq 'check-packages') {
  & { $ErrorActionPreference = 'Continue'; npm.cmd ls --all --include=dev --silent 2>&1 | Out-Null }
  $reuse = $LASTEXITCODE -eq 0
}
if (!$reuse) {
  Step 'Installing build dependencies'
  Invoke-InstallNpm @('ci','--include=dev','--no-audit','--no-fund') 'Installing build dependencies'
}

Step "Building My-bot v$version"
$oldMode = $env:MYBOT_INSTALL_REBUILD
try {
  $env:MYBOT_INSTALL_REBUILD = '1'
  Invoke-InstallNpm @('run','desktop:package:win') 'Building My-bot'
} finally { $env:MYBOT_INSTALL_REBUILD = $oldMode }
}

if (-not (Test-Path $exe)) { throw "$exe is missing; run the install again without -Resume." }
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  $link = $shell.CreateShortcut((Join-Path $folder 'My-bot.lnk'))
  if ($link.TargetPath -eq $exe -and $link.WorkingDirectory -eq $repo) { continue }
  $link.TargetPath = $exe; $link.WorkingDirectory = $repo; $link.Save()
}

# WSL 2 (WSL and Virtual Machine Platform features, the WSL package) and Docker Desktop. Install only what is missing;
# the elevated process handles the requested items together, so there is one administrator prompt.
$env:WSL_UTF8 = '1'
function Test-DockerDesktopFile([string]$path) {
  try { return -not (Get-Item -LiteralPath $path -ErrorAction Stop).PSIsContainer }
  catch {
    if ($_.CategoryInfo.Category -eq [Management.Automation.ErrorCategory]::ObjectNotFound) { return $false }
    $cause = $_.Exception.GetBaseException(); $detail = $cause.Message -replace [regex]::Escape($path), '<path>'
    throw "Could not read Docker Desktop installation ($($cause.GetType().Name)): $detail"
  }
}
function Get-DockerDesktopPath {
  $path = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
  if (Test-DockerDesktopFile $path) { return $path }
  if ($env:LOCALAPPDATA) {
    $path = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\Docker Desktop.exe'
    if (Test-DockerDesktopFile $path) { return $path }
  }
  foreach ($key in 'HKLM:\SOFTWARE\Docker Inc.\Docker Desktop', 'HKCU:\SOFTWARE\Docker Inc.\Docker Desktop', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Docker Desktop', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Docker Desktop') {
    try { $registration = Get-ItemProperty -LiteralPath $key -ErrorAction Stop }
    catch {
      if ($_.CategoryInfo.Category -eq [Management.Automation.ErrorCategory]::ObjectNotFound) { continue }
      throw "Could not read Docker Desktop registration ($($_.Exception.GetBaseException().GetType().Name))."
    }
    $location = [string]$registration.InstallPath
    if (-not $location) { $location = [string]$registration.InstallLocation }
    if ($location) { $path = Join-Path $location 'Docker Desktop.exe'; if (Test-DockerDesktopFile $path) { return $path } }
  }
  return $null
}

$needsWsl = $true
if (Have wsl) {
  $status = & { $ErrorActionPreference = 'Continue'; wsl.exe --status 2>&1 | Out-String }
  if ($LASTEXITCODE -notin 0, 1, -1) { throw "Could not check WSL (exit code $LASTEXITCODE). Run wsl --status and retry." }
  $needsWsl = $LASTEXITCODE -ne 0 -or $status -match 'not installed'
}
$needsDocker = -not (Get-DockerDesktopPath)
$restart = $false
if ($needsWsl -or $needsDocker) {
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
  if ($needsDocker -and !($Resume -and (Test-Path -LiteralPath $dockerSetup -PathType Leaf))) {
    Step 'Downloading Docker Desktop (about 600 MB)'
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing "https://desktop.docker.com/win/main/$arch/Docker%20Desktop%20Installer.exe" -OutFile "$dockerSetup.part" -TimeoutSec 1800
    Move-Item -LiteralPath "$dockerSetup.part" -Destination $dockerSetup -Force
  }
  $tasks = @()
  if ($needsWsl) { $tasks += 'WSL' }
  if ($needsDocker) { $tasks += 'Docker Desktop' }
  Step "Setting up $($tasks -join ' and ') (choose Yes in the administrator prompt)"
  $log = Join-Path $env:TEMP 'my-bot-wsl-docker.log'
  # Single-quoted literals in the elevated script: a ' in a user name or path is doubled.
  function Lit([string]$value) { "'" + $value.Replace("'", "''") + "'" }
  $needsWslValue = if ($needsWsl) { 1 } else { 0 }
  $needsDockerValue = if ($needsDocker) { 1 } else { 0 }
  # Values go in as literals; the elevated process shares no variables with this one.
  $elevated = @"
`$ErrorActionPreference = 'Continue'
Start-Transcript -Path $(Lit $log) -Force | Out-Null
`$code = 0
`$failure = ''
`$needsWsl = $needsWslValue
`$needsDocker = $needsDockerValue
`$pending = `$false
if (`$needsWsl -eq 1) {
  # Docker Desktop's WSL 2 backend needs both Windows features. Do not touch them when WSL already works.
  foreach (`$feature in 'Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform') {
    dism.exe /online /enable-feature /featurename:`$feature /all /norestart
    if (`$LASTEXITCODE -eq 3010) { `$pending = `$true }
    elseif (`$LASTEXITCODE -ne 0) {
      `$failure = "Windows feature enablement failed (DISM exit code `$LASTEXITCODE)."
      `$code = 1
      break
    }
  }
  if (`$code -eq 0) {
    # The WSL package and its Linux kernel, from GitHub rather than the Microsoft Store (blocked on many company networks).
    wsl.exe --update --web-download
    if (`$LASTEXITCODE -ne 0) { wsl.exe --update }
    if (`$LASTEXITCODE -ne 0) { wsl.exe --install --no-distribution --web-download }
    # Some Windows versions take the package only after restart; My-bot's setup card can offer the update again.
    if (`$LASTEXITCODE -ne 0) { Write-Host "WSL package setup is still pending (exit code `$LASTEXITCODE); My-bot offers it again after restart." }
    wsl.exe --set-default-version 2 2>&1 | Out-Null
  }
}
# Docker Desktop's installer also enables Windows features and fails while they wait for a restart. Resume after reboot.
if (`$code -eq 0 -and `$pending -and `$needsDocker -eq 1) { `$code = 10 }
elseif (`$code -eq 0 -and `$needsDocker -eq 1) {
  `$env:PSModulePath = "`$env:ProgramFiles\WindowsPowerShell\Modules;`$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
  # Copy to an administrator-only location and verify Docker Inc.'s signature before running the downloaded file.
  `$setup = Join-Path `$env:ProgramData 'My-bot\DockerDesktopInstaller.exe'
  New-Item -ItemType Directory -Force (Split-Path `$setup) | Out-Null
  Copy-Item -LiteralPath $(Lit $dockerSetup) -Destination `$setup -Force
  `$sig = Get-AuthenticodeSignature -LiteralPath `$setup
  if (`$sig.Status -ne 'Valid' -or `$sig.SignerCertificate.Subject -notmatch 'O=Docker Inc') {
    `$failure = "Docker Desktop installer signature was not valid (`$(`$sig.Status))."
    `$code = 3
  } else {
    `$p = Start-Process -FilePath `$setup -ArgumentList 'install', '--quiet', '--accept-license', '--backend=wsl-2' -Wait -PassThru
    if (@(0, 3010) -notcontains `$p.ExitCode) {
      `$failure = "Docker Desktop installer failed (exit code `$(`$p.ExitCode))."
      `$code = 2
    } else {
      # The account that runs My-bot needs the docker-users group, also when another account answered the prompt.
      try {
        `$member = [Security.Principal.SecurityIdentifier]::new($(Lit $sid))
        if (-not (Get-LocalGroupMember -Group 'docker-users' -ErrorAction Stop | Where-Object { `$_.SID -eq `$member })) {
          Add-LocalGroupMember -Group 'docker-users' -Member `$member.Value -ErrorAction Stop
        }
      } catch {
        `$cause = `$_.Exception.GetBaseException()
        `$detail = [string]`$cause.Message
        foreach (`$path in `$env:TEMP, `$env:ProgramData, `$env:USERPROFILE, `$env:LOCALAPPDATA) {
          if (`$path) { `$detail = `$detail -replace [regex]::Escape(`$path), '<path>' }
        }
        `$failure = "Could not add the original Windows user to docker-users (`$(`$cause.GetType().Name)): `$detail"
        `$code = 4
      }
    }
  }
  Remove-Item -LiteralPath `$setup -ErrorAction SilentlyContinue
}
if (`$failure) { Write-Host "MYBOT_FAILURE: `$failure" }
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
    Write-Host 'Restart Windows. Docker Desktop setup will resume when you sign in.' -ForegroundColor Green
    return
  }
  if ($process.ExitCode -ne 0) {
    $reason = 'The administrator step did not report a specific cause.'
    try {
      $line = Get-Content -LiteralPath $log -ErrorAction Stop | Where-Object { $_ -match 'MYBOT_FAILURE: ' } | Select-Object -Last 1
      if ($line) { $reason = ($line -replace '^.*MYBOT_FAILURE: ', '') }
    } catch { }
    throw "Installing Windows prerequisites failed (exit code $($process.ExitCode)): $reason"
  }
  if ($needsDocker) { Remove-Item -LiteralPath $dockerSetup -ErrorAction SilentlyContinue }
  $restart = $true
}

if ($restart) {
  Write-Host "My-bot v$version installed. Restart Windows, then open My-bot." -ForegroundColor Green
} elseif (($current -or $Resume) -and (Test-InstalledMyBotRunning -Repo $repo -Sid $sid)) {
  Write-Host "My-bot v$version is up to date and already running." -ForegroundColor Green
} else {
  if ($current) { Step "My-bot v$version is up to date. Starting the app" }
  else { Step 'Starting My-bot' }
  # A process that appeared during the build is not the old installation. Never close it.
  Assert-MyBotPortFree
  Start-InstalledMyBot -Exe $exe -Repo $repo
}
} finally {
  Pop-Location
  $guard.Dispose()
}
