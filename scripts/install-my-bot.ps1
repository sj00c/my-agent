# My-bot one-step install for Windows, run as: irm <public URL of this file> | iex
# Installs Git (winget), the private repository (GitHub sign-in once), then
# scripts\install-windows.ps1 (Node.js, Python, build, start). Running it again updates the checkout and rebuilds.
# Published as a public gist (the repository is private): npm run installers:publish.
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
      winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements
      if ($LASTEXITCODE -ne 0) { throw "Installing Git failed (exit code $LASTEXITCODE)." }
      Refresh-Path
    }
    $repo = Join-Path $HOME 'my-agent'
    if (Test-Path (Join-Path $repo '.git')) {
      Write-Host "== Updating $repo" -ForegroundColor Cyan
      git -C $repo pull --ff-only
      if ($LASTEXITCODE -ne 0) { throw 'git pull failed.' }
    } else {
      $user = (Read-Host 'GitHub username (the invited account)').Trim()
      if (-not $user) { throw 'A GitHub username is required.' }
      Write-Host '== Downloading My-bot (a GitHub sign-in window opens once)' -ForegroundColor Cyan
      git clone -b main "https://$user@github.com/sj00c/my-agent.git" $repo
      if ($LASTEXITCODE -ne 0) { throw 'git clone failed. Check that you accepted the invitation and signed in with the invited account.' }
    }
    & (Join-Path $repo 'scripts\install-windows.ps1')
  } catch {
    Write-Host "`nInstall stopped: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'Fix the cause above, then run the same command again. Finished steps are skipped.'
  }
}
