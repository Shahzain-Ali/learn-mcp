# scripts/git-push.ps1: commits and pushes THIS step, then (on a second run
# with -Tag) tags it. Run it in your DEV PowerShell window, from the step
# folder (E:\learn-mcp\step-15-events):
#
#   .\scripts\git-push.ps1          # stage, check the count, commit, push
#   (wait for the step-15 GitHub Actions run to be green)
#   .\scripts\git-push.ps1 -Tag     # create step-15-done on that commit and push it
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

# Filled in by Claude for this step.
$Step = "step-15-events"
$Workflow = "../.github/workflows/step-15.yml"
$TagName = "step-15-done"
$Message = "step-14: report tasks with the MCP Tasks extension (task handle = Workflow run, progress, input_required size confirmation, cancel, TaskStatus widget) with task isolation and run-time authority tests"
$ExpectedFiles = 0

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
if ((Split-Path -Leaf (Get-Location)) -ne $Step -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the $Step folder." }
if ($Expected -gt 0) { $ExpectedFiles = $Expected }
$branch = (git rev-parse --abbrev-ref HEAD).Trim()
Write-Host "Branch: $branch"

if ($Tag) {
  Step "Tag $TagName"
  $head = (git rev-parse --short HEAD).Trim()
  $existing = git tag --list $TagName
  if ($existing) { Write-Host "$TagName already exists locally: not created again." }
  else {
    $answer = Read-Host "Is the step-15 Actions run for commit $head green, and should $TagName point to it? (y/n)"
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
Run "git add -- . $Workflow" { git add -- . $Workflow }
$staged = @(git diff --cached --name-only)
Write-Host "Staged files: $($staged.Count) (expected $ExpectedFiles)"
$outside = $staged | Where-Object { -not ($_.StartsWith("$Step/") -or $_ -eq ".github/workflows/step-15.yml") }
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
Write-Host "Pushed. Wait for the step-15 run in GitHub Actions to be green, then run: .\scripts\git-push.ps1 -Tag" -ForegroundColor Green
