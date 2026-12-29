# My-bot one-step install for Windows, run as:
#   irm https://raw.githubusercontent.com/sj00c/my-agent/main/scripts/install-my-bot.ps1 | iex
# Testing an unreleased branch: $env:MYBOT_BRANCH = 'dev' first, and the same URL with dev in place of main.
# Set $env:MYBOT_VERBOSE = '1' before running to show Git's normal progress and details.
# Installs Git (winget), the repository, then
# scripts\install-windows.ps1 checks the installed files before rebuilding. MYBOT_REPAIR=1 forces a rebuild.
& {
  $ErrorActionPreference = 'Stop'
  function Protect-MyBotText([string]$Text) {
    $homePath = ([string]$HOME).TrimEnd([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar))
    if (!$homePath) { return $Text }
    # Git for Windows can mix slash styles within a single path.
    $pattern = ($homePath -split '[\\/]' | ForEach-Object { [regex]::Escape($_) }) -join '[\\/]'
    return $Text -replace $pattern, '~'
  }
  function Test-MyBotVerbose { return ($env:MYBOT_VERBOSE -match '^(1|true|yes)$') }
  function Invoke-MyBotGit([string[]]$Arguments, [string]$Operation, [int[]]$AllowedExitCodes = @(0), [switch]$Capture) {
    $verbose = Test-MyBotVerbose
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
      $detail = Protect-MyBotText (($output | ForEach-Object { [string]$_ }) -join [Environment]::NewLine)
      throw "$Operation failed (exit code $exitCode). $detail"
    }
    if ($Capture) { return [pscustomobject]@{ ExitCode = $exitCode; Output = @($output | Where-Object { $_ -is [string] }) } }
  }
  function Write-MyBotCheckoutSummary([string]$Repo, [string]$Before, [string]$Action) {
    $fileDiff = if ($Before) { Invoke-MyBotGit @('-C', $Repo, 'diff', '--name-only', $Before, 'HEAD') 'git diff' -Capture }
    if (-not (Test-MyBotVerbose)) {
      if ($Before) { Write-Host "Update downloaded ($($fileDiff.Output.Count) files changed)." }
      return
    }
    $after = (Invoke-MyBotGit @('-C', $Repo, 'rev-parse', '--short', 'HEAD') 'git rev-parse' -Capture).Output[0].Trim()
    $version = Get-MyBotCheckoutVersion $Repo
    $versionText = if ($version) { "v$version" } else { 'version unavailable' }
    if ($Before) {
      Write-Host "My-bot source updated: $versionText ($($Before.Substring(0, 7)) -> $after; $($fileDiff.Output.Count) files changed)"
    } else {
      Write-Host "My-bot source $($Action.ToLowerInvariant()): $versionText ($after)"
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
    $quiet = @(if (-not (Test-MyBotVerbose)) { '--quiet' })
    $progress = if ($quiet.Count) { '--quiet' } else { '--progress' }
    if (Test-Path -LiteralPath (Join-Path $repo '.git') -PathType Container) {
      Write-Host 'Checking for My-bot updates...' -ForegroundColor Cyan
      $remoteResult = Invoke-MyBotGit @('-C', $Repo, 'remote', 'get-url', 'origin') 'git remote get-url' -Capture
      $remote = ($remoteResult.Output -join '').Trim()
      if ($remote -notmatch '^(https://([a-z0-9-]+@)?github\.com/|git@github\.com:)sj00c/my-agent(\.git)?/?$') {
        throw 'Unexpected origin in the My-bot checkout. Nothing was replaced. Check the repository before retrying.'
      }
      $changes = Invoke-MyBotGit @('-C', $Repo, 'status', '--porcelain', '--untracked-files=no') 'git status' -Capture
      if ($changes.Output.Count) { throw 'Local changes in the My-bot checkout. Save your work and check git status before retrying.' }
      $beforeBranchResult = Invoke-MyBotGit @('-C', $Repo, 'rev-parse', '--verify', '--quiet', "refs/heads/$Branch") 'git rev-parse' @(0, 1) -Capture
      $beforeBranch = if ($beforeBranchResult.ExitCode -eq 0) { $beforeBranchResult.Output[0].Trim() } else { $null }
      $beforeHead = (Invoke-MyBotGit @('-C', $Repo, 'rev-parse', '--verify', '--quiet', 'HEAD') 'git rev-parse' -Capture).Output[0].Trim()
      # Early installers embedded a GitHub user name. Fetch the public release without prompting for that account.
      $refs = @('refs/heads/main:refs/remotes/origin/main')
      if ($branch -cne 'main') { $refs += "refs/heads/${branch}:refs/remotes/origin/${branch}" }
      Invoke-MyBotGit (@('-C', $Repo, 'fetch', $progress, $Url) + $refs) 'git fetch'
      $remoteHead = (Invoke-MyBotGit @('-C', $Repo, 'rev-parse', '--verify', '--quiet', "refs/remotes/origin/$Branch") 'git rev-parse' -Capture).Output[0].Trim()
      if ($beforeHead -eq $remoteHead -and $beforeBranch -eq $remoteHead) { return }
      if ($beforeBranch) {
        $ancestorResult = Invoke-MyBotGit @('-C', $Repo, 'merge-base', '--is-ancestor', "refs/heads/$Branch", "refs/remotes/origin/$Branch") 'git merge-base' @(0, 1) -Capture
        if ($ancestorResult.ExitCode -ne 0) { throw "Local commits on $branch cannot be updated safely. No changes were discarded." }
      }
      Invoke-MyBotGit (@('-C', $Repo, 'switch') + $quiet + @($Branch)) "git switch $Branch"
      Invoke-MyBotGit (@('-C', $Repo, 'merge') + $quiet + @('--ff-only', "refs/remotes/origin/$Branch")) 'git merge --ff-only'
      Write-MyBotCheckoutSummary $Repo $beforeHead 'Updated'
    } else {
      if ((Test-Path -LiteralPath $repo) -and (!(Test-Path -LiteralPath $repo -PathType Container) -or (Get-ChildItem -LiteralPath $repo -Force))) {
        throw 'The install folder is not a standalone My-bot checkout. Preserve it at another location before installing.'
      }
      Write-Host 'Downloading My-bot source...' -ForegroundColor Cyan
      Invoke-MyBotGit @('clone', $progress, '-b', $Branch, $Url, $Repo) 'git clone'
      Write-MyBotCheckoutSummary $Repo $null 'downloaded'
    }
  }

  $guard = $null
  $oldPath = $env:Path
  $oldPython = $env:MYBOT_BUILD_PYTHON
  $oldWslUtf8 = $env:WSL_UTF8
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
        Write-Host 'Installing winget...' -ForegroundColor Cyan
        Install-PackageProvider -Name NuGet -Force -Scope CurrentUser | Out-Null
        Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery -Scope CurrentUser
        Repair-WinGetPackageManager -Latest -Force
        Refresh-Path
      }
      Write-Host 'Installing Git...' -ForegroundColor Cyan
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
    $message = Protect-MyBotText ([string]$_.Exception.Message)
    throw "My-bot installation stopped: $message"
  } finally {
    if ($guard) { $guard.Dispose() }
    $env:Path = $oldPath
    $env:MYBOT_BUILD_PYTHON = $oldPython
    $env:WSL_UTF8 = $oldWslUtf8
    if ((Get-ExecutionPolicy -Scope Process) -ne $oldPolicy) { Set-ExecutionPolicy -Scope Process $oldPolicy -Force }
  }
}
