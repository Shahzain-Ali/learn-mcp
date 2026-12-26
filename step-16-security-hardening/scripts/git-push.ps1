# scripts/git-push.ps1: commits and pushes THIS step, then (on a second run
# with -Tag) tags it. Run it in your DEV PowerShell window, from the step
# folder (E:\learn-mcp\step-16-security-hardening):
#
#   .\scripts\git-push.ps1          # stage, check the count, commit, push
#   (wait for the step-16 GitHub Actions run to be green)
#   .\scripts\git-push.ps1 -Tag     # create step-16-done on that commit and push it
#
# It stages ONLY this step's folder and its workflow file, stops if the number
# of staged files isn't the expected one, and asks y/n before pushing and
# before tagging. Safe to run again: it skips a commit with nothing new and a
# tag that already exists. It never prints a secret (git ignores .dev.vars,
# .db.vars and .wrangler/ in this folder).

param(
  [switch]$Tag,
  [int]$Expected = 0
)
$ErrorActionPreference = "Stop"

$PSNativeCommandUseErrorActionPreference = $false
$Step = "step-16-security-hardening"
$Workflow = "../.github/workflows/step-16.yml"
$TagName = "step-16-done"
$Message = "step-16: harden MCP scopes, approvals, tenant isolation and audit logging"
$ExpectedFiles = 163

function Step([string]$title) { Write-Host "`n=== $title ===" -ForegroundColor Cyan }
function Run([string]$what, [scriptblock]$command) {
  Write-Host "> $what" -ForegroundColor DarkGray
  # git writes progress to stderr; only the exit code decides.
  $ErrorActionPreference = "Continue"
  & $command 2>&1 | Out-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($code -ne 0) { throw "Stopped: '$what' failed (exit code $code)." }
}

Step "Checks"
$origin = git remote get-url --push origin
if ($LASTEXITCODE -ne 0 -or $origin -notmatch '^(https://github.com/|git@github.com:)Shahzain-Ali/learn-mcp(\.git)?$') { throw "Unexpected push remote." }
foreach ($proof in "NOTES.md","claude.png","chatgpt.png") { if (-not (Test-Path $proof)) { throw "Missing $proof" } }
if ((Split-Path -Leaf (Get-Location)) -ne $Step -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the $Step folder." }
if ($Expected -gt 0) { $ExpectedFiles = $Expected }
$branch = (git rev-parse --abbrev-ref HEAD).Trim()
  if ($LASTEXITCODE -ne 0) { throw "Git inspection failed." }
Write-Host "Branch: $branch"

if ($Tag) {
  Step "Tag $TagName"
  $head = (git rev-parse --short HEAD).Trim()
  if ($LASTEXITCODE -ne 0) { throw "Git inspection failed." }
  Write-Host "Verify pushed HEAD and Step 16 commit"
  $remote = git ls-remote origin "refs/heads/$branch"
  if ($LASTEXITCODE -ne 0 -or -not $remote -or -not $remote.StartsWith($head)) { throw "Push and verify Actions before tagging." }
  $subject = git log -1 --format=%s
  if ($LASTEXITCODE -ne 0 -or $subject -notlike "step-16:*") { throw "HEAD is not a Step 16 commit." }
  $existing = git tag --list $TagName
  if ($LASTEXITCODE -ne 0) { throw "Git inspection failed." }
  if ($existing) {
    $target = git rev-parse --short "$TagName^{commit}"
    if ($LASTEXITCODE -ne 0 -or $target -ne $head) { throw "Existing tag points elsewhere." }
    Write-Host "$TagName already exists locally: not created again." }
  else {
    $answer = Read-Host "Is the step-16 Actions run for commit $head green, and should $TagName point to it? (y/n)"
    if ($answer -ne "y") { throw "Stopped: no tag created." }
    Run "git tag $TagName" { git tag $TagName }
  }
  $answer = Read-Host "Push $TagName to origin? (y/n)"
  if ($answer -ne "y") { throw "Stopped: the tag was not pushed." }
  Run "git push origin $TagName" { git push origin $TagName }
  Step "Done"
  Write-Host "Tagged and pushed. Tell Claude, who checks it on origin." -ForegroundColor Green
  return
}

Step "Stage this step only"
if ((Get-Content wrangler.jsonc -Raw) -match "REPLACE_") { throw "Complete bindings first." }
Run "git add -- . $Workflow" { git add -- . $Workflow }
$staged = @(git diff --cached --name-only)
  if ($LASTEXITCODE -ne 0) { throw "Git inspection failed." }
Write-Host "Staged files: $($staged.Count) (expected $ExpectedFiles)"
$outside = $staged | Where-Object { -not ($_.StartsWith("$Step/") -or $_ -eq ".github/workflows/step-16.yml") }
if ($outside) { $outside | ForEach-Object { Write-Host "  outside this step: $_" -ForegroundColor Yellow }; throw "Stopped: files outside this step are staged. Unstage them (git restore --staged <file>) and run again." }

if ($staged.Count -eq 0) {
  Write-Host "Nothing new to commit: skipping the commit."
} else {
  if ($staged.Count -ne $ExpectedFiles) { throw "Stopped: $($staged.Count) files are staged but $ExpectedFiles were expected. Tell Claude before going on." }
  Step "Commit"
  Run "git commit" { git commit -m $Message }
}

Step "Push"
$answer = Read-Host "Push branch $branch to origin? (y/n)"
if ($answer -ne "y") { throw "Stopped: nothing was pushed." }
Run "git push origin $branch" { git push origin $branch }

Step "Done"
Write-Host "Pushed. Wait for the step-16 run in GitHub Actions to be green, then run: .\scripts\git-push.ps1 -Tag" -ForegroundColor Green
