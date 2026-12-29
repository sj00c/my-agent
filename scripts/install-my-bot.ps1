# My-bot one-step install for Windows, run as:
#   irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
# Testing an unreleased branch: $env:MYBOT_BRANCH = 'dev' first, and the same URL with dev in place of main.
# Installs Git (winget), the repository, then
# scripts\install-windows.ps1 (Node.js, Python, build, start). Running it again updates the checkout and rebuilds.
# A script block, so nothing it sets stays in the PowerShell session that ran it.
& {
  $ErrorActionPreference = 'Stop'
  function Update-MyBotCheckout([string]$Repo, [string]$Branch, [string]$Url) {
    if ($branch -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]*$') { throw 'Invalid MYBOT_BRANCH.' }
    if (Test-Path -LiteralPath (Join-Path $repo '.git') -PathType Container) {
      Write-Host "== Updating $repo ($branch)" -ForegroundColor Cyan
      $remote = git -C $repo remote get-url origin
      if ($LASTEXITCODE -ne 0 -or $remote -notmatch '^(https://([a-z0-9-]+@)?github\.com/|git@github\.com:)sj00c/my-agent(\.git)?/?$') {
        throw "Unexpected origin in $repo. Nothing was replaced. Check the repository before retrying."
      }
      $changes = git -C $repo status --porcelain --untracked-files=no
      if ($LASTEXITCODE -ne 0 -or $changes) { throw "Local changes or a Git error in $repo. Save your work and check git status before retrying." }
      # Early installers embedded a GitHub user name. Fetch the public release without prompting for that account.
      $refs = @('refs/heads/main:refs/remotes/origin/main')
      if ($branch -cne 'main') { $refs += "refs/heads/${branch}:refs/remotes/origin/${branch}" }
      git -C $repo fetch $url @refs
      if ($LASTEXITCODE -ne 0) { throw 'git fetch failed.' }
      git -C $repo show-ref --verify --quiet "refs/heads/$branch"
      if ($LASTEXITCODE -eq 0) {
        git -C $repo merge-base --is-ancestor "refs/heads/$branch" "refs/remotes/origin/$branch"
        if ($LASTEXITCODE -ne 0) { throw "Local commits on $branch cannot be updated safely. No changes were discarded." }
      }
      git -C $repo switch $branch
      if ($LASTEXITCODE -ne 0) { throw "Switching to $branch failed (uncommitted changes in $repo?)." }
      git -C $repo merge --ff-only "refs/remotes/origin/$branch"
      if ($LASTEXITCODE -ne 0) { throw 'Updating the checkout failed. Preserve local files before retrying.' }
    } else {
      if ((Test-Path -LiteralPath $repo) -and (!(Test-Path -LiteralPath $repo -PathType Container) -or (Get-ChildItem -LiteralPath $repo -Force))) {
        throw "$repo is not a standalone My-bot checkout. Preserve it at another location before installing."
      }
      Write-Host '== Downloading My-bot' -ForegroundColor Cyan
      git clone -b $branch $url $repo
      if ($LASTEXITCODE -ne 0) { throw 'git clone failed. Check the internet connection.' }
    }
  }

  $guard = $null
  $oldPolicy = Get-ExecutionPolicy -Scope Process
  try {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $new = $false
    $guard = [Threading.Mutex]::new($false, "Global\My-bot-bootstrap-$sid", [ref]$new)
    if (!$new) { throw 'Another My-bot install is running. Wait for it to finish.' }
    if ((Get-ExecutionPolicy) -eq 'Restricted') {
      Set-ExecutionPolicy -Scope Process RemoteSigned -Force
    }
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
    Update-MyBotCheckout $repo $branch 'https://github.com/sj00c/my-agent.git'
    Push-Location -LiteralPath $HOME
    try { & (Join-Path $repo 'scripts\install-windows.ps1') }
    finally { Pop-Location }
  } catch {
    Write-Host 'Fix the cause below, then run the same command again.' -ForegroundColor Yellow
    throw "Install stopped: $($_.Exception.Message)"
  } finally {
    if ($guard) { $guard.Dispose() }
    if ((Get-ExecutionPolicy -Scope Process) -ne $oldPolicy) { Set-ExecutionPolicy -Scope Process $oldPolicy -Force }
  }
}
