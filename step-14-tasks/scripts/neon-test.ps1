# scripts/neon-test.ps1: runs ONLY this step's new isolation test,
# test/tenancy/task-isolation.test.ts, against the Neon TEST branch
# (stockroom-2 / test). Run it in your DEV PowerShell window, from the step
# folder (E:\learn-mcp\step-14-tasks):
#
#   .\scripts\neon-test.ps1
#
# The test database string lives in the git-ignored .db.vars. If this folder
# has none yet, the script copies step 13's (it already points at the test
# branch). It never prints the string. The test setup re-creates the test
# branch's tables, which is what the test branch is for; it never touches a
# step's production branch. Safe to run again.

$ErrorActionPreference = "Stop"
$TestHost = "ep-curly-scene-bi7j66g5"   # stockroom-2 test branch

function Step([string]$title) { Write-Host "`n=== $title ===" -ForegroundColor Cyan }
function Run([string]$what, [scriptblock]$command) {
  Write-Host "> $what" -ForegroundColor DarkGray
  # Node and npm write harmless warnings to stderr; only the exit code decides.
  $ErrorActionPreference = "Continue"
  & $command 2>&1 | Out-Host
  $code = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($code -ne 0) { throw "Stopped: '$what' failed (exit code $code)." }
}

Step "Checks"
if ((Split-Path -Leaf (Get-Location)) -ne "step-14-tasks" -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the step-14-tasks folder." }
if (-not (Test-Path .db.vars)) {
  if (-not (Test-Path ..\step-13-cloudflare-workflows\.db.vars)) { throw "No .db.vars here or in step 13. Copy .db.vars.example to .db.vars and fill TEST_DATABASE_URL with the test branch's owner string." }
  Copy-Item ..\step-13-cloudflare-workflows\.db.vars .db.vars
  Write-Host "Copied .db.vars from step 13 (not shown)."
}
$line = Get-Content .db.vars | Where-Object { $_ -match '^\s*TEST_DATABASE_URL\s*=' } | Select-Object -First 1
if (-not $line) { throw ".db.vars has no TEST_DATABASE_URL line. Fill it with the test branch's owner string." }
$dbHost = ([Uri](($line -split '=', 2)[1].Trim())).Host
if (-not $dbHost.StartsWith("$TestHost")) { throw "TEST_DATABASE_URL points at $dbHost, not the test branch ($TestHost). Fix .db.vars before going on." }
Write-Host "Test database: $dbHost (password not shown)"

Step "Network to Neon"
$net = Test-NetConnection $dbHost -Port 5432 -WarningAction SilentlyContinue
if (-not $net.TcpTestSucceeded) { throw "Can't reach $dbHost on port 5432. Switch network (for example a mobile hotspot) and run again." }
Write-Host "OK"

Step "Packages and widgets"
if (-not (Test-Path node_modules)) { Run "npm ci" { npm ci } }
Run "npm run build:widgets" { npm run build:widgets }

Step "task-isolation.test.ts on Neon (a few minutes)"
Run "npx vitest run test/tenancy/task-isolation.test.ts" { npx vitest run test/tenancy/task-isolation.test.ts }

Step "Done"
Write-Host "Send Claude the 'Tests' line above (for example: Tests 6 passed (6))." -ForegroundColor Green
