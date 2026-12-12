# scripts/production.ps1: the production steps of a bootcamp step, in order, in
# ONE run. Run it in your separate "production" PowerShell window, from the
# step folder:
#
#   .\scripts\production.ps1                      # migrations + deploy
#   .\scripts\production.ps1 -Hyperdrive          # first time: also create the 2 Hyperdrive configs
#   .\scripts\production.ps1 -Secret              # also set BETTER_AUTH_SECRET (you type it)
#   .\scripts\production.ps1 -Seed id1,id2        # also copy demo data into these companies
#   .\scripts\production.ps1 -SkipDeploy -Seed id1   # only seed (after you signed up)
#
# It stops at the first error and never prints a secret. Secrets stay yours:
# the database string and the connector password are read from the two
# git-ignored files you filled in (.wrangler\prod-database-url.txt and
# .wrangler\prod-app-password.txt), and Wrangler asks you to type the auth secret.
# Every command it runs is safe to run again (migrations skip what is applied).

param(
  [switch]$Hyperdrive,
  [switch]$Secret,
  [switch]$SkipDeploy,
  [string[]]$Seed = @()
)
$ErrorActionPreference = "Stop"

function Step([string]$title) { Write-Host "`n=== $title ===" -ForegroundColor Cyan }
function Run([string]$what, [scriptblock]$command) {
  Write-Host "> $what" -ForegroundColor DarkGray
  & $command
  if ($LASTEXITCODE -ne 0) { throw "Stopped: '$what' failed (exit code $LASTEXITCODE). Fix it, then run this script again." }
}

# ---- 0. Where are we? ----
Step "Checks"
if (-not (Test-Path wrangler.jsonc)) { throw "Run this from the step folder (where wrangler.jsonc is)." }
$config = Get-Content wrangler.jsonc -Raw
$worker = [regex]::Match($config, '"name":\s*"(learn-mcp-step-\d+)"').Groups[1].Value
$authDb = [regex]::Match($config, '"database_name":\s*"([^"]+)"').Groups[1].Value
$url = [regex]::Match($config, '"BETTER_AUTH_URL":\s*"([^"]+)"').Groups[1].Value
if (-not $worker -or -not $authDb -or -not $url) { throw "Couldn't read the Worker name, D1 name or BETTER_AUTH_URL from wrangler.jsonc." }
# -Hyperdrive runs before its two ids exist, so only the other runs need every id filled in.
if (-not $Hyperdrive -and $config -match 'FILL-IN') { throw "wrangler.jsonc still has a FILL-IN id. Fill it in first." }
Write-Host "Worker $worker, D1 $authDb, URL $url/mcp"

# Which Cloudflare account Wrangler will change.
Run "npx wrangler whoami" { npx wrangler whoami }
$answer = Read-Host "Is the account above the one for $worker? (y/n)"
if ($answer -ne "y") { throw "Stopped: switch account with npx wrangler logout, then npx wrangler login." }

# The production strings, from YOUR files, into THIS window only.
foreach ($file in ".wrangler\prod-database-url.txt", ".wrangler\prod-app-password.txt") {
  if (-not (Test-Path $file) -or -not (Get-Content $file -Raw).Trim()) { throw "$file is missing or empty. Fill it in first." }
}
$env:DATABASE_URL = (Get-Content .wrangler\prod-database-url.txt -Raw).Trim()
$env:APP_DB_PASSWORD = (Get-Content .wrangler\prod-app-password.txt -Raw).Trim()
$dbHost = ([Uri]$env:DATABASE_URL).Host
if ($dbHost -like "*-pooler*") { throw "prod-database-url.txt is a POOLED string. Copy it again with connection pooling OFF." }
Write-Host "Neon host: $dbHost (password not shown)"

# Neon from Pakistan sometimes drops: test the network before any Neon command.
$net = Test-NetConnection $dbHost -Port 5432 -WarningAction SilentlyContinue
if (-not $net.TcpTestSucceeded) { throw "Can't reach $dbHost on port 5432. Switch network (for example a mobile hotspot) and run again." }
Write-Host "Network to Neon: OK"

# ---- 1. Resources made once per step ----
if ($Hyperdrive) {
  Step "Hyperdrive (first time only)"
  # Step 13: on a NEW Neon project the connector role, its password and the
  # stockroom_enterprise database exist only after the migrations, and
  # Hyperdrive logs in with them, so migrate first (safe to repeat).
  Run "npm run db:migrate" { npm run db:migrate }
  Run "npm run hyperdrive:create" { npm run hyperdrive:create }
  Write-Host "Send Claude the two ids above. Nothing else runs until they are in wrangler.jsonc." -ForegroundColor Yellow
  return
}

# ---- 2. Databases (safe to repeat) ----
Step "Sign-in tables (D1, remote)"
Run "npx wrangler d1 migrations apply $authDb --remote" { npx wrangler d1 migrations apply $authDb --remote }

Step "Business tables (Neon, every tenant database)"
Run "npm run db:migrate" { npm run db:migrate }

# ---- 3. The auth secret (you type it; it is never shown or saved here) ----
if ($Secret) {
  Step "BETTER_AUTH_SECRET"
  Write-Host "Make a fresh value in ANOTHER window with:"
  Write-Host "  node -e `"console.log(require('crypto').randomBytes(32).toString('base64'))`""
  Run "npx wrangler secret put BETTER_AUTH_SECRET" { npx wrangler secret put BETTER_AUTH_SECRET }
}

# ---- 4. Deploy ----
if (-not $SkipDeploy) {
  Step "Deploy"
  $answer = Read-Host "Deploy $worker to $url now? This publishes the public URL. (y/n)"
  if ($answer -ne "y") { throw "Stopped before deploy, as you asked." }
  Run "npm run deploy" { npm run deploy }
}

# ---- 5. Demo data for companies you signed up ----
foreach ($company in $Seed) {
  Step "Seed company $company"
  # db:seed prints "Seeding <host>/<database>": it must be THIS step's host.
  # Node writes harmless warnings to stderr; with "Stop", Windows PowerShell would
  # treat the first one as a failure. The exit code below decides instead.
  $ErrorActionPreference = "Continue"
  npm run db:seed -- $company 2>&1 | Tee-Object -Variable seedLog | Out-Host
  $seedExit = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($seedExit -ne 0) { throw "Stopped: seeding $company failed." }
  if (-not ($seedLog -match [regex]::Escape($dbHost))) { throw "Stopped: seeding did not go to $dbHost. Check the Seeding line above." }
}

Step "Done"
Write-Host "Live MCP URL: $url/mcp" -ForegroundColor Green
