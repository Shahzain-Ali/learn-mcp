# Dev PowerShell from step-16-security-hardening. Disposable loopback PostgreSQL only.
param([switch]$Smoke, [switch]$InjectionOnly)
if ($Smoke -and $InjectionOnly) { throw "Choose either -Smoke or -InjectionOnly." }
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
if ((Split-Path -Leaf $PWD) -ne "step-16-security-hardening" -or $PSScriptRoot -ne (Join-Path $PWD "scripts")) { throw "Wrong folder." }
function Invoke-LocalCommand([string]$title, [scriptblock]$action) {
  Write-Host "=== $title ==="
  & $action
  if ($LASTEXITCODE -ne 0) { throw "$title failed." }
}
$env:WRANGLER_LOG_PATH="$PWD/.wrangler/logs"
if (-not (Test-Path node_modules/.bin/vitest.cmd)) { Invoke-LocalCommand "Install dependencies" { npm.cmd install --no-audit --no-fund } }
Invoke-LocalCommand "Typecheck" { npm.cmd run typecheck }
if ($Smoke) {
  $env:STEP16_SMOKE = "1"
  try { Invoke-LocalCommand "Workers tests without PostgreSQL" { npm.cmd test } } finally { $env:STEP16_SMOKE=$null }
  return
}
Invoke-LocalCommand "Docker engine" { docker version --format '{{.Server.Version}}' }
if ((Read-Host "Create a temporary PostgreSQL container and remove just this container after tests? (y/n)") -ne "y") { throw "Stopped." }
$name = "stockroom16-" + [guid]::NewGuid().ToString("N")
Invoke-LocalCommand "Start isolated pgvector" { docker run --rm -d --name $name -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=ci-only-superuser pgvector/pgvector:pg17 }
try {
  Write-Host "Waiting for PostgreSQL"
  for ($i=0; $i -lt 60; $i++) {
    docker exec $name pg_isready -h 127.0.0.1 -U postgres *> $null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 1
  }
  if ($i -eq 60) { throw "PostgreSQL did not start." }
  Write-Host "Read loopback port"
  $binding = docker port $name 5432/tcp
  if ($LASTEXITCODE -ne 0 -or $binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw "Expected loopback only." }
  $port = $Matches[1]
  Invoke-LocalCommand "Prepare test owner" { docker exec $name psql -U postgres -c "CREATE ROLE neondb_owner LOGIN CREATEROLE BYPASSRLS PASSWORD 'ci-only-owner'" }
  foreach ($db in 'neondb','stockroom_enterprise') {
    Invoke-LocalCommand "Create $db" { docker exec $name psql -U postgres -c "CREATE DATABASE $db OWNER neondb_owner" }
    Invoke-LocalCommand "Add vector to $db" { docker exec $name psql -U postgres -d $db -c "CREATE EXTENSION vector" -c "GRANT ALL ON SCHEMA public TO neondb_owner" }
  }
  $env:STEP16_SMOKE=$null
  $env:TEST_DATABASE_URL="postgresql://neondb_owner:ci-only-owner@127.0.0.1:$port/neondb?sslmode=disable"
  if ($InjectionOnly) {
    Invoke-LocalCommand "Prompt injection test only" {
      npm.cmd test '--' test/tenancy/injection.test.ts --reporter=verbose
    }
  } else {
    Invoke-LocalCommand "Full suite" { npm.cmd test }
  }
} finally {
  $env:TEST_DATABASE_URL=$null
  Invoke-LocalCommand "Stop this temporary container" { docker stop $name }
}
