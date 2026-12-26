# Production PowerShell from step-16-security-hardening. Validate only, never copy credentials.
$ErrorActionPreference = "Stop"
if ((Split-Path -Leaf $PWD) -ne "step-16-security-hardening" -or $PSScriptRoot -ne (Join-Path $PWD "scripts")) { throw "Wrong step folder." }
foreach ($file in ".wrangler\prod-database-url.txt", ".wrangler\prod-app-password.txt", ".wrangler\step-16-host.txt") {
  if (-not (Test-Path $file) -or -not (Get-Content $file -Raw).Trim()) { throw "Fill line 1 of $file manually." }
}
$expectedHost = (Get-Content .wrangler\step-16-host.txt -Raw).Trim()
if ($expectedHost -notmatch '^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$' -or $expectedHost -match '-pooler') { throw "Use the direct Step 16 hostname." }
try { $target = [uri](Get-Content .wrangler\prod-database-url.txt -Raw).Trim() } catch { throw "Invalid production URL." }
if ($target.Host -ne $expectedHost -or $target.AbsolutePath -ne "/neondb" -or $target.Port -notin -1,5432) { throw "Production target mismatch." }
Write-Host "Verified expected Step 16 host: $expectedHost"
