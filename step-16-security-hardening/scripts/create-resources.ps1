# Production PowerShell from step-16-security-hardening. Create D1, KV and queues after approval.
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

function Step([string]$title) { Write-Host "`n=== $title ===" -ForegroundColor Cyan }
function Run([string]$what, [scriptblock]$command) {
  Write-Host "> $what" -ForegroundColor DarkGray
  & $command
  if ($LASTEXITCODE -ne 0) { throw "Stopped: '$what' failed (exit code $LASTEXITCODE). Fix it, then run this script again." }
}
# Runs a command and returns its output as text; Node's warnings on stderr are harmless, only the exit code decides.
function Capture([string]$what, [scriptblock]$command) {
  Write-Host "> $what" -ForegroundColor DarkGray
  $ErrorActionPreference = "Continue"
  $out = & $command 2>$null | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($code -ne 0) { throw "Stopped: '$what' failed (exit code $code)." }
  return $out
}

Step "Checks"
if ((Split-Path -Leaf $PWD) -ne "step-16-security-hardening" -or -not (Test-Path wrangler.jsonc)) { throw "Run this from the step folder (where wrangler.jsonc is)." }
$config = Get-Content wrangler.jsonc -Raw
$worker = [regex]::Match($config, '"name":\s*"(learn-mcp-step-\d+)"').Groups[1].Value
if ($worker -ne "learn-mcp-step-16") { throw "Couldn't read the Worker name from wrangler.jsonc." }
$authDb = "$worker-auth"
$cache = "$worker-cache"
$queues = @("$worker-order-imports", "$worker-order-imports-dlq", "$worker-events", "$worker-events-dlq")
Write-Host "Worker ${worker}: D1 $authDb, KV $cache, queues $($queues -join ', ')"

Step "Check local packages"
if (-not (Test-Path node_modules/.bin/wrangler.cmd)) { throw "Run dev setup first." }

Step "Cloudflare account"
Run "npx wrangler whoami" { npx wrangler whoami }
$answer = Read-Host "Create the resources above in THIS account? (y/n)"
if ($answer -ne "y") { throw "Stopped: nothing was created. Switch account with npx wrangler logout, then npx wrangler login." }

Step "D1 sign-in database"
$d1 = (Capture "npx wrangler d1 list --json" { npx wrangler d1 list --json }) | ConvertFrom-Json
if (-not ($d1 | Where-Object { $_.name -eq $authDb })) {
  Write-Host "Decline automatic edits to wrangler.jsonc." -ForegroundColor Yellow
  if (@($d1).Count -ge 10) { throw "D1 full. See docs/costs-and-cleanup.md." }
  Run "npx wrangler d1 create $authDb" { npx wrangler d1 create $authDb }
  $d1 = (Capture "npx wrangler d1 list --json" { npx wrangler d1 list --json }) | ConvertFrom-Json
} else { Write-Host "$authDb already exists: skipped." }
$d1Id = ($d1 | Where-Object { $_.name -eq $authDb }).uuid

Step "KV cache"
$kv = (Capture "npx wrangler kv namespace list" { npx wrangler kv namespace list }) | ConvertFrom-Json
if (-not ($kv | Where-Object { $_.title -eq $cache })) {
  Write-Host "Decline automatic edits to wrangler.jsonc." -ForegroundColor Yellow
  Run "npx wrangler kv namespace create $cache" { npx wrangler kv namespace create $cache }
  $kv = (Capture "npx wrangler kv namespace list" { npx wrangler kv namespace list }) | ConvertFrom-Json
} else { Write-Host "$cache already exists: skipped." }
$kvId = ($kv | Where-Object { $_.title -eq $cache }).id

Step "Queues"
$existing = Capture "npx wrangler queues list" { npx wrangler queues list }
foreach ($q in $queues) {
  if ($existing -match [regex]::Escape(" $q ")) { Write-Host "$q already exists: skipped."; continue }
  Run "npx wrangler queues create $q" { npx wrangler queues create $q }
}

if (-not $kvId -or -not $d1Id) { throw "Missing resource ID." }
[IO.File]::WriteAllText((Resolve-Path wrangler.jsonc).Path,$config.Replace("REPLACE_D1",$d1Id).Replace("REPLACE_KV",$kvId))
Step "Done"
Write-Host "Check these resource IDs in wrangler.jsonc:" -ForegroundColor Green
Write-Host "  D1 $authDb : $d1Id"
Write-Host "  KV $cache  : $kvId"
