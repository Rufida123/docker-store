# Follows ONE order from the load balancer to the mail worker by its
# correlation ID (requirement 6, docs/logging.md).
# Run from the project folder:   powershell -ExecutionPolicy Bypass -File docs\tools\trace-order.ps1
$ErrorActionPreference = 'Stop'
$api = 'http://localhost:3000/api/v1'
$cid = 'demo-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$email = 'trace-' + (Get-Random) + '@example.test'
$password = 'Trace-' + (Get-Random) + '-pass'

Write-Host "Correlation ID of this run: $cid"
Write-Host ''
Write-Host '1) Registering a throw-away customer and logging in...'
$json = @{ email = $email; password = $password } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$api/auth/register" -ContentType 'application/json' -Body $json | Out-Null
$login = Invoke-RestMethod -Method Post -Uri "$api/auth/login" -ContentType 'application/json' -Body $json
$token = $login.token
if (-not $token) { $token = $login.data.token }

Write-Host '2) Placing an order with that correlation ID...'
$res = Invoke-RestMethod -Uri "$api/products"
$list = $res
if ($res.data) { $list = $res.data } elseif ($res.items) { $list = $res.items }
$headers = @{ Authorization = "Bearer $token"; 'X-Correlation-ID' = $cid }
$placed = $false
foreach ($p in (@($list) | Select-Object -First 10)) {
    $body = @{ items = @(@{ product_id = $p.id; quantity = 1 }) } | ConvertTo-Json -Depth 5
    try {
        $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$api/orders" -Headers $headers -ContentType 'application/json' -Body $body
        Write-Host ("   order created: HTTP {0}, response header X-Correlation-ID = {1}" -f $r.StatusCode, $r.Headers['X-Correlation-ID'])
        $placed = $true
        break
    } catch {
        Write-Host ("   product {0} refused ({1}), trying the next one" -f $p.id, $_.Exception.Message)
    }
}
if (-not $placed) { throw 'Could not place an order (is there a product with stock?).' }

Write-Host '3) Waiting 5 seconds for the worker...'
Start-Sleep -Seconds 5

Write-Host "4) Every log line that carries $cid :"
Write-Host ''
$lines = docker compose logs --no-log-prefix --no-color lb backend1 backend2 backend3 inventory worker | Where-Object { $_ -like "*$cid*" }
$rows = foreach ($line in $lines) {
    try {
        $j = "$line" | ConvertFrom-Json
        [pscustomobject]@{ time = $j.timestamp; service = $j.service; instance = $j.instance; message = $j.message }
    } catch { }
}
$rows | Sort-Object { [datetimeoffset]::Parse($_.time) } | Format-Table -AutoSize

$chain = ($rows | ForEach-Object { $_.service } | Select-Object -Unique) -join ' -> '
Write-Host "Services that handled this order: $chain"
