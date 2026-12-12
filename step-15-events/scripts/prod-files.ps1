# scripts/prod-files.ps1: fills this step's two git-ignored production files
# from step 14's, for the step-15 Neon branch. Run it in your PRODUCTION
# PowerShell window, from the step folder (E:\learn-mcp\step-15-events):
#
#   .\scripts\prod-files.ps1
#
# A new Neon branch keeps its parent's roles and passwords, so the connector
# password is the same file, and the owner string is step 14's with the host
# changed to step 15's. It never prints either file. Safe to run again: it
# only checks once the files point at step 15.

$ErrorActionPreference = "Stop"
$OldHost = "ep-dry-pond-bicczug4"       # step-14 branch
$NewHost = "ep-summer-rice-bixycwmz"    # step-15 branch (made 12 Dec 2026)
$From = "..\step-14-tasks\.wrangler"

Write-Host "`n=== Checks ===" -ForegroundColor Cyan
if ((Split-Path -Leaf (Get-Location)) -ne "step-15-events" -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the step-15-events folder." }
New-Item -ItemType Directory -Force .wrangler | Out-Null

Write-Host "`n=== Connector password ===" -ForegroundColor Cyan
if (-not (Test-Path .wrangler\prod-app-password.txt)) {
  if (-not (Test-Path "$From\prod-app-password.txt")) { throw "Step 14's prod-app-password.txt is missing. Fill .wrangler\prod-app-password.txt yourself." }
  Copy-Item "$From\prod-app-password.txt" .wrangler\
  Write-Host "Copied from step 14 (not shown)."
} else { Write-Host "Already there: kept." }

Write-Host "`n=== Owner string ===" -ForegroundColor Cyan
if (-not (Test-Path .wrangler\prod-database-url.txt)) {
  if (-not (Test-Path "$From\prod-database-url.txt")) { throw "Step 14's prod-database-url.txt is missing. Fill .wrangler\prod-database-url.txt yourself (step-15 branch, pooling OFF)." }
  (Get-Content "$From\prod-database-url.txt" -Raw).Replace($OldHost, $NewHost) | Set-Content -NoNewline .wrangler\prod-database-url.txt
  Write-Host "Copied from step 14 with the step-15 host (not shown)."
} else { Write-Host "Already there: kept." }

$url = (Get-Content .wrangler\prod-database-url.txt -Raw).Trim()
$dbHost = ([Uri]$url).Host
if ($dbHost -like "*-pooler*") { throw "prod-database-url.txt is a POOLED string. Copy it again with connection pooling OFF." }
if (-not $dbHost.StartsWith("$NewHost.")) { throw "prod-database-url.txt points at $dbHost, not the step-15 branch ($NewHost). Fix it before going on." }
if (-not (Get-Content .wrangler\prod-app-password.txt -Raw).Trim()) { throw ".wrangler\prod-app-password.txt is empty." }
Write-Host "`n=== Done ===" -ForegroundColor Green
Write-Host "Both files point at the step-15 branch: $dbHost (passwords not shown)."
