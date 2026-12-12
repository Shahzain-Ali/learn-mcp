# scripts/neon-test.ps1: runs ONLY this step's new isolation test
# (test/tenancy/event-isolation.test.ts) against your Neon TEST branch, the
# one TEST_DATABASE_URL in .db.vars points at. Run it in your DEV PowerShell
# window, from the step folder (E:\learn-mcp\step-15-events):
#
#   .\scripts\neon-test.ps1
#
# If this step has no .db.vars yet, it copies step 14's (your git-ignored file;
# never printed). It checks that the test branch answers on port 5432 before
# running anything, and installs the packages if they are missing. The test
# rebuilds the business tables on the TEST branch only (never dev or
# production: the setup refuses if TEST_DATABASE_URL equals DATABASE_URL).
# Safe to run again.

$ErrorActionPreference = "Stop"
$TestHost = "ep-curly-scene-bi7j66g5"   # stockroom-2 test branch
function Step([string]$title) { Write-Host "`n=== $title ===" -ForegroundColor Cyan }
function Run([string]$what, [scriptblock]$command) {
  Write-Host "> $what" -ForegroundColor DarkGray
  # npm and Node write warnings to stderr; only the exit code decides.
  $ErrorActionPreference = "Continue"
  & $command 2>&1 | Out-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($code -ne 0) { throw "Stopped: '$what' failed (exit code $code)." }
}

Step "Checks"
if ((Split-Path -Leaf (Get-Location)) -ne "step-15-events" -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the step-15-events folder." }
if (-not (Test-Path .db.vars)) {
  if (-not (Test-Path ..\step-14-tasks\.db.vars)) { throw "No .db.vars here or in step-14-tasks. Copy .db.vars.example to .db.vars and fill TEST_DATABASE_URL (your Neon test branch)." }
  Copy-Item ..\step-14-tasks\.db.vars .db.vars
  Write-Host "Copied .db.vars from step 14 (not shown)."
}
$line = (Get-Content .db.vars | Where-Object { $_ -match '^TEST_DATABASE_URL=' } | Select-Object -First 1)
if (-not $line) { throw ".db.vars has no TEST_DATABASE_URL line. Add your Neon test branch's owner string there." }
$urlHost = ([Uri]($line -replace '^TEST_DATABASE_URL=', '').Trim()).Host
if (-not $urlHost.StartsWith("$TestHost.")) { throw "TEST_DATABASE_URL points at $urlHost, not the test branch ($TestHost). The test rebuilds tables, so it only runs on the test branch." }
Write-Host "Test branch host: $urlHost"

Step "Neon reachable on port 5432"
$net = Test-NetConnection $urlHost -Port 5432 -WarningAction SilentlyContinue
if (-not $net.TcpTestSucceeded) { throw "Can't reach $urlHost on port 5432. Switch networks (or wait for the branch to wake) and run this again." }
Write-Host "Reachable."

Step "Packages"
if (-not (Test-Path node_modules)) { Run "npm ci" { npm ci } } else { Write-Host "node_modules is there: skipped." }

Step "Event isolation test on Neon (a few minutes)"
Run "npx vitest run test/tenancy/event-isolation.test.ts" { npx vitest run test/tenancy/event-isolation.test.ts }

Write-Host "`n=== Done ===" -ForegroundColor Green
Write-Host "event-isolation.test.ts passed on the Neon test branch. Send Claude the pass count and the time it took."
