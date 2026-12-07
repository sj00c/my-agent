# My-bot one-step install for Windows, run as:
#   irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
# Testing an unreleased branch: $env:MYBOT_BRANCH = 'dev' first, and the same URL with dev in place of main.
# Installs Git (winget), the repository, then
# scripts\install-windows.ps1 (Node.js, Python, build, start). Running it again updates the checkout and rebuilds.
# A script block, so nothing it sets stays in the PowerShell session that ran it.
& {
  $ErrorActionPreference = 'Stop'
  try {
    Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force -ErrorAction SilentlyContinue
    function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
      Write-Host '== winget (Windows package manager)' -ForegroundColor Cyan
      Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
      Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
      Repair-WinGetPackageManager -Latest -Force
      Refresh-Path
    }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
      Write-Host '== Git' -ForegroundColor Cyan
      winget install -e --id Git.Git --source winget --accept-package-agreements --accept-source-agreements
      if ($LASTEXITCODE -ne 0) { throw "Installing Git failed (exit code $LASTEXITCODE)." }
      Refresh-Path
    }
    $repo = Join-Path $HOME 'my-agent'
    $branch = if ($env:MYBOT_BRANCH) { $env:MYBOT_BRANCH } else { 'main' }
    if (Test-Path (Join-Path $repo '.git')) {
      Write-Host "== Updating $repo ($branch)" -ForegroundColor Cyan
      git -C $repo fetch origin $branch
      if ($LASTEXITCODE -ne 0) { throw 'git fetch failed.' }
      git -C $repo switch $branch
      if ($LASTEXITCODE -ne 0) { throw "Switching to $branch failed (uncommitted changes in $repo?)." }
      git -C $repo pull --ff-only origin $branch
      if ($LASTEXITCODE -ne 0) { throw 'git pull failed.' }
    } else {
      Write-Host '== Downloading My-bot' -ForegroundColor Cyan
      git clone -b $branch https://github.com/sj00c/my-agent.git $repo
      if ($LASTEXITCODE -ne 0) { throw 'git clone failed. Check the internet connection.' }
    }
    & (Join-Path $repo 'scripts\install-windows.ps1')
  } catch {
    Write-Host "`nInstall stopped: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'Fix the cause above, then run the same command again. Finished steps are skipped.'
  }
}
