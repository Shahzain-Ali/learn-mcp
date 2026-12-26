# Dev PowerShell from step-16-security-hardening. Run only the read-only isolation check on Neon.
$ErrorActionPreference = "Stop"
if ((Split-Path -Leaf $PWD) -ne "step-16-security-hardening" -or $PSScriptRoot -ne (Join-Path $PWD "scripts")) { throw "Wrong step folder." }
Write-Host "Checking the Step 16 test connection"
$line = @(Get-Content .db.vars | Where-Object { $_ -match '^NEON_ISOLATION_URL=' })
if ($line.Count -ne 1) { throw "Fill NEON_ISOLATION_URL in .db.vars once." }
try { $url = [Uri]($line[0].Substring(19).Trim()) } catch { throw "Invalid isolation URL." }
if ($url.Host -notmatch '^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$' -or $url.Host -match '-pooler\.' -or $url.UserInfo -notmatch '^stockroom_app:' -or $url.Port -notin -1,5432 -or $url.Query -notin '?sslmode=require','?sslmode=require&channel_binding=require') { throw "Use a direct stockroom_app URL with sslmode=require." }
if (-not (Test-NetConnection $url.Host -Port 5432 -InformationLevel Quiet)) { throw "Neon unreachable." }
Write-Host "Running only Step 16 read-only RLS isolation"
$env:STEP16_CHECK_HOST=$url.Host
try {
  node --experimental-strip-types scripts/isolation.ts
  if ($LASTEXITCODE -ne 0) { throw "Isolation failed." }
} finally { $env:STEP16_CHECK_HOST=$null }
