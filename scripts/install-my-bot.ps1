# My-bot one-step install for Windows, run as:
#   irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
# Testing an unreleased branch: $env:MYBOT_BRANCH = 'dev' first, and the same URL with dev in place of main.
# Set $env:MYBOT_VERBOSE = '1' before running to show Git's normal progress and details.
# Installs Git (winget), the repository, then
# scripts\install-windows.ps1 (Node.js, Python, build, start). Running it again updates the checkout and rebuilds.
# A script block, so nothing it sets stays in the PowerShell session that ran it.
& {
  $ErrorActionPreference = 'Stop'
  function Protect-MyBotText([string]$Text) {
    $homePath = ([string]$HOME).TrimEnd([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar))
    if (!$homePath) { return $Text }
    foreach ($path in @($homePath, ($homePath -replace '\\', '/'))) {
      $Text = $Text -replace [regex]::Escape($path), '~'
    }
    return $Text
  }
  function Invoke-MyBotGit([string[]]$Arguments, [string]$Operation, [int[]]$AllowedExitCodes = @(0), [switch]$Capture) {
    $verbose = $env:MYBOT_VERBOSE -match '^(1|true|yes)$'
    # Windows PowerShell treats redirected native stderr as errors. Git's exit code
    # decides success; never rewrite output used for checkout safety checks.
    $output = & {
      $ErrorActionPreference = 'Continue'
      git @Arguments 2>&1 | ForEach-Object {
        if ($verbose -and !$Capture) { Write-Host (Protect-MyBotText ([string]$_)) }
        $_
      }
    }
    $exitCode = $LASTEXITCODE
    if ($AllowedExitCodes -notcontains $exitCode) {
      $detail = Protect-MyBotText ($output -join [Environment]::NewLine)
      throw "$Operation failed (exit code $exitCode). $detail"
    }
    if ($Capture) { return [pscustomobject]@{ ExitCode = $exitCode; Output = @($output | Where-Object { $_ -is [string] }) } }
  }
  function Write-MyBotCheckoutSummary([string]$Repo, [string]$Before, [string]$Action) {
    $after = (Invoke-MyBotGit @('-C', $Repo, 'rev-parse', '--short', 'HEAD') 'git rev-parse' -Capture).Output[0].Trim()
    $version = Get-MyBotCheckoutVersion $Repo
    $versionText = if ($version) { "v$version" } else { 'version unavailable' }
    if ($Before) {
      $fileDiff = Invoke-MyBotGit @('-C', $Repo, 'diff', '--name-only', $Before, 'HEAD') 'git diff' -Capture
      Write-Host "== Updated My-bot $versionText ($($Before.Substring(0, 7)) -> $after; $($fileDiff.Output.Count) files changed)"
    } else {
      Write-Host "== $Action My-bot $versionText ($after)"
    }
  }
  function Get-MyBotCheckoutVersion([string]$Repo) {
    $manifestPath = Join-Path $Repo 'package.json'
    if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) { return $null }
    try {
      $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
      if ($manifest.version -is [string] -and $manifest.version) { return $manifest.version }
    } catch { }
    return $null
  }
  function Update-MyBotCheckout([string]$Repo, [string]$Branch, [string]$Url) {
    if ($branch -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]*$') { throw 'Invalid MYBOT_BRANCH.' }
    $quiet = @(if ($env:MYBOT_VERBOSE -notmatch '^(1|true|yes)$') { '--quiet' })
    $progress = if ($quiet.Count) { '--quiet' } else { '--progress' }
    if (Test-Path -LiteralPath (Join-Path $repo '.git') -PathType Container) {
      Write-Host "== Updating My-bot ($branch)" -ForegroundColor Cyan
      $remoteResult = Invoke-MyBotGit @('-C', $Repo, 'remote', 'get-url', 'origin') 'git remote get-url' -Capture
      $remote = ($remoteResult.Output -join '').Trim()
      if ($remote -notmatch '^(https://([a-z0-9-]+@)?github\.com/|git@github\.com:)sj00c/my-agent(\.git)?/?$') {
        throw 'Unexpected origin in the My-bot checkout. Nothing was replaced. Check the repository before retrying.'
      }
      $changes = Invoke-MyBotGit @('-C', $Repo, 'status', '--porcelain', '--untracked-files=no') 'git status' -Capture
      if ($changes.Output.Count) { throw 'Local changes in the My-bot checkout. Save your work and check git status before retrying.' }
      $beforeResult = Invoke-MyBotGit @('-C', $Repo, 'rev-parse', '--verify', '--quiet', "refs/heads/$Branch") 'git rev-parse' @(0, 1) -Capture
      $before = if ($beforeResult.ExitCode -eq 0) { $beforeResult.Output[0].Trim() } else { $null }
      # Early installers embedded a GitHub user name. Fetch the public release without prompting for that account.
      $refs = @('refs/heads/main:refs/remotes/origin/main')
      if ($branch -cne 'main') { $refs += "refs/heads/${branch}:refs/remotes/origin/${branch}" }
      Invoke-MyBotGit (@('-C', $Repo, 'fetch', $progress, $Url) + $refs) 'git fetch'
      if ($before) {
        $ancestorResult = Invoke-MyBotGit @('-C', $Repo, 'merge-base', '--is-ancestor', "refs/heads/$Branch", "refs/remotes/origin/$Branch") 'git merge-base' @(0, 1) -Capture
        if ($ancestorResult.ExitCode -ne 0) { throw "Local commits on $branch cannot be updated safely. No changes were discarded." }
      }
      Invoke-MyBotGit (@('-C', $Repo, 'switch') + $quiet + @($Branch)) "git switch $Branch"
      Invoke-MyBotGit (@('-C', $Repo, 'merge') + $quiet + @('--ff-only', "refs/remotes/origin/$Branch")) 'git merge --ff-only'
      Write-MyBotCheckoutSummary $Repo $before 'Checked out'
    } else {
      if ((Test-Path -LiteralPath $repo) -and (!(Test-Path -LiteralPath $repo -PathType Container) -or (Get-ChildItem -LiteralPath $repo -Force))) {
        throw 'The install folder is not a standalone My-bot checkout. Preserve it at another location before installing.'
      }
      Write-Host '== Downloading My-bot' -ForegroundColor Cyan
      Invoke-MyBotGit @('clone', $progress, '-b', $Branch, $Url, $Repo) 'git clone'
      Write-MyBotCheckoutSummary $Repo $null 'Downloaded'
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
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
      if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Host '== winget (Windows package manager)' -ForegroundColor Cyan
        Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
        Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
        Repair-WinGetPackageManager -Latest -Force
        Refresh-Path
      }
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
    throw "Install stopped: $(Protect-MyBotText $_.Exception.Message)"
  } finally {
    if ($guard) { $guard.Dispose() }
    if ((Get-ExecutionPolicy -Scope Process) -ne $oldPolicy) { Set-ExecutionPolicy -Scope Process $oldPolicy -Force }
  }
}
