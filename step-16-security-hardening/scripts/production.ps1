# Production PowerShell from step-16-security-hardening. Review each prompt.
param([switch]$Hyperdrive, [switch]$Secret, [switch]$SkipDeploy, [string[]]$Seed=@())
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
if ((Split-Path -Leaf $PWD) -ne "step-16-security-hardening" -or $PSScriptRoot -ne (Join-Path $PWD "scripts")) { throw "Wrong folder." }
function Invoke-ProductionAction([string]$title,[scriptblock]$action) {
  Write-Host "=== $title ==="
  if ((Read-Host "$title (y/n)") -ne "y") { throw "Stopped." }
  & $action
  if ($LASTEXITCODE -ne 0) { throw "$title failed." }
}
function Assert-NeonReachable {
  Write-Host "Checking Step 16 direct PostgreSQL host"
  if (-not (Test-NetConnection $dbHost -Port 5432 -InformationLevel Quiet)) { throw "Neon unreachable." }
}
function Invoke-StepDatabaseNpm([string]$task, [string[]]$extra = @()) {
  Assert-NeonReachable
  # Windows PowerShell 5.1 turns redirected stderr into error records.
  # Keep raw database output private and use npm's exit code for success.
  $previous = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    npm.cmd run $task @extra 2>&1 | Out-Null
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  if ($code -ne 0) { throw "npm run $task failed (exit code $code). Stopped before the next action." }
  Write-Host "npm run $task succeeded."
}
& "$PSScriptRoot/prod-files.ps1"
$config=Get-Content wrangler.jsonc -Raw
if ($config -match "REPLACE_D1|REPLACE_KV" -or (-not $Hyperdrive -and $config -match "REPLACE_") -or $config -notmatch '"name": "learn-mcp-step-16"' -or $config -notmatch '"database_name": "learn-mcp-step-16-auth"') { throw "Check the Step 16 bindings first." }
Write-Host "Check Cloudflare account"
npx.cmd wrangler whoami
if ($LASTEXITCODE -ne 0) { throw "Account check failed." }
$dbHost=(Get-Content .wrangler/step-16-host.txt -Raw).Trim()
if ($Seed.Count -eq 0) {
  Invoke-ProductionAction "Apply Step 16 D1 migrations" { npx.cmd wrangler d1 migrations apply learn-mcp-step-16-auth --remote }
}
try {
  $env:DATABASE_URL=(Get-Content .wrangler/prod-database-url.txt -Raw).Trim()
  $env:APP_DB_PASSWORD=(Get-Content .wrangler/prod-app-password.txt -Raw).Trim()
  if ($Seed.Count -eq 0) {
    Invoke-ProductionAction "Migrate Step 16 on $dbHost and set connector password" { Invoke-StepDatabaseNpm "db:migrate" }
  }
  if ($Hyperdrive) {
    if ($Seed.Count) { throw "Run seeding separately." }
    Invoke-ProductionAction "Create missing Step 16 Hyperdrive configurations with caching off" { Assert-NeonReachable; npm.cmd run hyperdrive:create }
    return
  }
  foreach ($id in $Seed) {
    if ($id -notmatch '^[a-zA-Z0-9_-]{8,64}$') { throw "Invalid company ID." }
    Invoke-ProductionAction "Seed demo orders for $id on $dbHost" { Invoke-StepDatabaseNpm "db:seed" @("--", $id) }
  }
} finally {
  $env:DATABASE_URL=$null
  $env:APP_DB_PASSWORD=$null
}
if ($Seed.Count -gt 0) { return }
if ($Secret) {
  foreach ($key in "BETTER_AUTH_SECRET","CONFIRMATION_SECRET") {
    Invoke-ProductionAction "Set $key via Wrangler (may publish a new version)" { npx.cmd wrangler secret put $key --name learn-mcp-step-16 }
  }
}
if (-not $SkipDeploy) {
  Invoke-ProductionAction "Publish learn-mcp-step-16 on workers.dev" { npm.cmd run deploy }
}
