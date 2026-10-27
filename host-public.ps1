<#
  KUHU — publish this computer's copy of KUHU to the internet through Tailscale Funnel.

    Website & member area : https://<this-pc>.<tailnet>.ts.net
    Staff ERP             : https://<this-pc>.<tailnet>.ts.net:8443

  It runs in production mode (secure cookies, no developer tools, staff two-step verification)
  with DEMO_MODE on (sandbox payments, new accounts verified instantly because no email
  provider is connected). On first run it replaces every well-known demo password and saves
  the new ones to data\public-credentials.json.

  Run:   powershell -ExecutionPolicy Bypass -File host-public.ps1     (or: npm run host)
  Stop:  close this window, then:  tailscale funnel reset
#>
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
Set-Location $root
$data = Join-Path $root "data"
New-Item -ItemType Directory -Force $data | Out-Null
$ts = "C:\Program Files\Tailscale\tailscale.exe"
if (-not (Test-Path $ts)) { throw "Tailscale is not installed: https://tailscale.com/download" }

$status = & $ts status --json | ConvertFrom-Json
if ($status.BackendState -ne "Running") { throw "Tailscale is not signed in. Open Tailscale and sign in first." }
$dns = $status.Self.DNSName.TrimEnd(".")
$site = "https://$dns"
$erp = "https://${dns}:8443"

function New-Secret([int]$bytes) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return ([Convert]::ToBase64String($b) -replace "[+/=]", "")
}

# --- first run: secrets and new passwords for every seeded @kuhu.local account ---
$credFile = Join-Path $data "public-credentials.json"
if (-not (Test-Path $credFile)) {
  $cred = [ordered]@{ appSecret = (New-Secret 48); adminPassword = (New-Secret 18); demoPassword = (New-Secret 12) }
  $env:KUHU_ADMIN_PASSWORD = $cred.adminPassword
  $env:KUHU_DEMO_PASSWORD = $cred.demoPassword
  node src/db/secure-demo.ts
  if ($LASTEXITCODE -ne 0) { throw "Could not secure the demo accounts." }
  Remove-Item Env:KUHU_ADMIN_PASSWORD, Env:KUHU_DEMO_PASSWORD
  $cred | ConvertTo-Json | Set-Content -Encoding UTF8 $credFile
}
$cred = Get-Content $credFile -Raw | ConvertFrom-Json

# --- free the ports, then publish them (Funnel allows public ports 443, 8443 and 10000) ---
Get-NetTCPConnection -LocalPort 3000, 3001 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
& $ts funnel --bg --https=443 http://127.0.0.1:3000
& $ts funnel --bg --https=8443 http://127.0.0.1:3001

# --- production settings for this window only ---
$env:NODE_ENV = "production"
$env:APP_SECRET = $cred.appSecret
$env:DEMO_MODE = "true"
$env:TRUST_PROXY = "true"
$env:PAYMENT_PROVIDER = "mock"
$env:HOST = "127.0.0.1"
$env:PORT = "3000"
$env:ERP_PORT = "3001"
$env:BASE_URL = $site
$env:ERP_BASE_URL = $erp

"Website & member area : $site`r`nStaff ERP             : $erp`r`nAdmin                 : admin@kuhu.local / $($cred.adminPassword)`r`nOther demo accounts   : $($cred.demoPassword)" |
  Set-Content -Encoding UTF8 (Join-Path $data "public-urls.txt")

$host.UI.RawUI.WindowTitle = "KUHU — public (close this window to stop)"
Write-Host ""
Write-Host "  KUHU is going live" -ForegroundColor Cyan
Write-Host "  Website & member area : $site"
Write-Host "  Staff ERP             : $erp"
Write-Host "  Admin sign-in         : admin@kuhu.local / $($cred.adminPassword)  (two-step verification set-up on first sign-in)"
Write-Host "  Other demo accounts   : password $($cred.demoPassword)"
Write-Host "  Keep this window open. To unpublish afterwards run:  tailscale funnel reset"
Write-Host ""
node src/server.ts
