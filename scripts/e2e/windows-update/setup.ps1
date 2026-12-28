# Windows in-app update E2E (run by .github/workflows/windows-update-e2e.yml on windows-latest), part 1.
# Makes a fake "GitHub": a bare origin under C:\e2e whose main is release A, a signing key trusted through
# .github/allowed_signers, and a gh.exe that reports both required CI checks as successful. Patches the release origin
# only in a work clone (not yet published), prepares the later releases there, then installs A at -Repo like
# scripts\install-windows.ps1 does: clone, npm ci,
# npm run desktop:package:win.
#   release-b: server code only            -> app layer swapped in place
#   release-c: app version only            -> app layer swapped in place, the app reports the new version
#   release-d: packaging script changed    -> whole folder app replaced by the PowerShell helper
# ASCII only: Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
param([Parameter(Mandatory)][string]$Repo)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$E = 'C:\e2e'
New-Item -ItemType Directory -Force $E, "$E\bin", "$E\data" | Out-Null

ssh-keygen -q -t ed25519 -N '' -C e2e -f "$E\key"
if ($LASTEXITCODE -ne 0) { throw 'Creating the test signing key failed' }
Set-Content -LiteralPath "$E\gh.cs" -Value 'class P { static void Main() { System.Console.Write("{\"check_runs\":[{\"id\":1,\"name\":\"check\",\"status\":\"completed\",\"conclusion\":\"success\",\"check_suite\":{\"id\":1},\"app\":{\"slug\":\"github-actions\"}},{\"id\":2,\"name\":\"check-windows\",\"status\":\"completed\",\"conclusion\":\"success\",\"check_suite\":{\"id\":1},\"app\":{\"slug\":\"github-actions\"}}]}"); } }'
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /out:"$E\bin\gh.exe" "$E\gh.cs"
if ($LASTEXITCODE -ne 0) { throw 'Compiling the test gh.exe failed' }

$work = "$E\work"
git clone -q --no-local $env:GITHUB_WORKSPACE $work
$releaseCheckout = Join-Path $work 'server\release-checkout.ts'
$source = [IO.File]::ReadAllText($releaseCheckout)
$oldOrigin = "const origin = 'https://github.com/sj00c/my-agent.git';"
$newOrigin = "const origin = 'C:/e2e/github.com/e2e/upd.git';"
if ([regex]::Matches($source, [regex]::Escape($oldOrigin)).Count -ne 1) { throw 'Expected exactly one production origin in the work clone' }
$source = $source.Replace($oldOrigin, $newOrigin)
if ([regex]::Matches($source, [regex]::Escape($newOrigin)).Count -ne 1) { throw 'The test origin was not installed in the work clone' }
[IO.File]::WriteAllText($releaseCheckout, $source, [System.Text.UTF8Encoding]::new($false))
$source = [IO.File]::ReadAllText($releaseCheckout)
if ([regex]::Matches($source, [regex]::Escape($newOrigin)).Count -ne 1) { throw 'The test origin replacement was not persisted' }
git -C $work config user.name e2e
git -C $work config user.email e2e@example.com
git -C $work config gpg.format ssh
git -C $work config user.signingkey "$E\key"
git -C $work config commit.gpgsign true
$pub = (Get-Content "$E\key.pub" -Raw).Trim() -replace ' e2e$', ''
Add-Content -LiteralPath "$work\.github\allowed_signers" -Value "e2e@example.com namespaces=`"git`" $pub"
git -C $work commit -q -am 'e2e release A'
git -C $work branch release-a
# A statement, not a comment: the bundler drops comments, and B must change dist/server.js.
Add-Content -LiteralPath "$work\server\index.ts" -Value "export const e2eRelease = 'B';"
git -C $work commit -q -am 'e2e release B'
git -C $work branch release-b
# Like a real release bump: package.json and both version fields of package-lock.json.
Push-Location $work
try {
  npm.cmd version prerelease --preid e2e --no-git-tag-version
  if ($LASTEXITCODE -ne 0) { throw 'Preparing release C version failed' }
} finally { Pop-Location }
git -C $work commit -q -am 'e2e release C'
git -C $work branch release-c
Add-Content -LiteralPath "$work\desktop\package.mjs" -Value '// e2e release D'
git -C $work commit -q -am 'e2e release D'
git -C $work branch release-d

# Keep the path's github.com/e2e/upd.git suffix for the update check's owner/repo lookup.
$origin = 'C:/e2e/github.com/e2e/upd.git'
git init -q --bare --initial-branch=main $origin
git -C $work push -q $origin release-a:refs/heads/main

New-Item -ItemType Directory -Force (Split-Path $Repo) | Out-Null
git clone -q -b main $origin $Repo
Set-Location $Repo
$python = (python -c 'import sys; print(sys.executable)').Trim()
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $python)) { throw 'Python 3.12 was not found for the Windows package build' }
$env:MYBOT_BUILD_PYTHON = $python
npm.cmd ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Installing release A dependencies failed' }
npm.cmd run desktop:package:win
if ($LASTEXITCODE -ne 0) { throw 'Building release A failed' }
if (-not (Test-Path (Join-Path $Repo 'dist\native\My-bot-win32-x64\My-bot.exe'))) { throw 'My-bot.exe was not packaged' }
$head = (git -C $Repo rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Cannot read release A HEAD' }
$sourceFile = Join-Path $Repo 'dist\native\My-bot-win32-x64\resources\app\source.json'
if (-not (Test-Path -LiteralPath $sourceFile)) { throw 'Release A source.json was not packaged' }
$base = (Get-Content -LiteralPath $sourceFile -Raw -Encoding UTF8 | ConvertFrom-Json).base
if ($base -cne $head) { throw "Release A source.json base $base does not match checkout HEAD $head" }
Write-Host "Release A checkout and packaged source.json agree at $head"
