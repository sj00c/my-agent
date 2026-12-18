# Windows in-app update E2E (run by .github/workflows/windows-update-e2e.yml on windows-latest), part 1.
# Makes a fake "GitHub": a bare origin under C:\e2e whose main is release A, a signing key trusted through
# .github/allowed_signers, and a gh.exe that reports CI success for every commit. Prepares the later releases in a work
# clone (not yet published), then installs A at -Repo the way scripts\install-windows.ps1 does: clone, npm ci,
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
Set-Content -LiteralPath "$E\gh.cs" -Value 'class P { static void Main() { System.Console.Write("{\"check_runs\":[{\"status\":\"completed\",\"conclusion\":\"success\",\"name\":\"check\"}]}"); } }'
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /out:"$E\bin\gh.exe" "$E\gh.cs"

$work = "$E\work"
git clone -q --no-local $env:GITHUB_WORKSPACE $work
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
Push-Location $work; npm version prerelease --preid e2e --no-git-tag-version; Pop-Location
git -C $work commit -q -am 'e2e release C'
git -C $work branch release-c
Add-Content -LiteralPath "$work\desktop\package.mjs" -Value '// e2e release D'
git -C $work commit -q -am 'e2e release D'
git -C $work branch release-d

# The update check reads owner/repo from the origin URL (github.com/<owner>/<repo>); the fake gh answers for any of them.
$origin = 'C:/e2e/github.com/e2e/upd.git'
git init -q --bare --initial-branch=main $origin
git -C $work push -q $origin release-a:refs/heads/main

New-Item -ItemType Directory -Force (Split-Path $Repo) | Out-Null
git clone -q -b main $origin $Repo
Set-Location $Repo
npm ci --no-audit --no-fund
$env:MYBOT_BUILD_PYTHON = (python -c 'import sys; print(sys.executable)')
npm run desktop:package:win
if (-not (Test-Path (Join-Path $Repo 'dist\native\My-bot-win32-x64\My-bot.exe'))) { throw 'My-bot.exe was not packaged' }
