# scripts/prod-files.ps1: fills this step's two git-ignored production files
# from step 13's, for the step-14 Neon branch. Run it in your PRODUCTION
# PowerShell window, from the step folder (E:\learn-mcp\step-14-tasks):
#
#   .\scripts\prod-files.ps1
#
# A new Neon branch keeps its parent's roles and passwords, so the connector
# password is the same file, and the owner string is step 13's with the host
# changed to step 14's. It never prints either file. Safe to run again: it
# only checks once the files point at step 14.

$ErrorActionPreference = "Stop"
$OldHost = "ep-still-morning-bizdwfxf"   # step-13 branch
$NewHost = "ep-dry-pond-bicczug4"        # step-14 branch (made 12 Dec 2026)
$From = "..\step-13-cloudflare-workflows\.wrangler"

Write-Host "`n=== Checks ===" -ForegroundColor Cyan
if ((Split-Path -Leaf (Get-Location)) -ne "step-14-tasks" -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the step-14-tasks folder." }
New-Item -ItemType Directory -Force .wrangler | Out-Null

Write-Host "`n=== Connector password ===" -ForegroundColor Cyan
if (-not (Test-Path .wrangler\prod-app-password.txt)) {
  if (-not (Test-Path "$From\prod-app-password.txt")) { throw "Step 13's prod-app-password.txt is missing. Fill .wrangler\prod-app-password.txt yourself." }
  Copy-Item "$From\prod-app-password.txt" .wrangler\
  Write-Host "Copied from step 13 (not shown)."
} else { Write-Host "Already there: kept." }

Write-Host "`n=== Owner string ===" -ForegroundColor Cyan
if (-not (Test-Path .wrangler\prod-database-url.txt)) {
  if (-not (Test-Path "$From\prod-database-url.txt")) { throw "Step 13's prod-database-url.txt is missing. Fill .wrangler\prod-database-url.txt yourself (step-14 branch, pooling OFF)." }
  (Get-Content "$From\prod-database-url.txt" -Raw).Replace($OldHost, $NewHost) | Set-Content -NoNewline .wrangler\prod-database-url.txt
  Write-Host "Copied from step 13 with the step-14 host (not shown)."
} else { Write-Host "Already there: kept." }

$url = (Get-Content .wrangler\prod-database-url.txt -Raw).Trim()
$dbHost = ([Uri]$url).Host
if ($dbHost -like "*-pooler*") { throw "prod-database-url.txt is a POOLED string. Copy it again with connection pooling OFF." }
if (-not $dbHost.StartsWith("$NewHost.")) { throw "prod-database-url.txt points at $dbHost, not the step-14 branch ($NewHost). Fix it before going on." }
if (-not (Get-Content .wrangler\prod-app-password.txt -Raw).Trim()) { throw ".wrangler\prod-app-password.txt is empty." }
Write-Host "`n=== Done ===" -ForegroundColor Green
Write-Host "Both files point at the step-14 branch: $dbHost (passwords not shown)."
