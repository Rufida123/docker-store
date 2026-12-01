# Proof C: the 3 workers share the mail queue (competing consumers).
param([int]$Orders = 30)
$ErrorActionPreference = 'Stop'

$base = 'http://localhost:3000/api/v1'
$mgmt = 'http://localhost:15672'
$cfg = @{}
Get-Content .env | ForEach-Object { if ($_ -match '^([A-Z0-9_]+)=(.*)$') { $cfg[$matches[1]] = $matches[2] } }
$auth = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("$($cfg.RABBITMQ_USER):$($cfg.RABBITMQ_PASSWORD)")) }

function Api($method, $path, $token, $body) {
  $h = @{}
  if ($token) { $h.Authorization = "Bearer $token" }
  Invoke-RestMethod -Method $method -Uri "$base$path" -Headers $h -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 5)
}

# Acknowledged messages per consumer channel (one channel per worker).
function ConsumerAcks {
  $r = @{}
  $channels = Invoke-RestMethod -Uri "$mgmt/api/channels" -Headers $auth
  foreach ($c in $channels) {
    if ($c.consumer_count -gt 0) {
      $r[$c.connection_details.peer_host] = [int]$c.message_stats.ack
    }
  }
  return $r
}

Write-Host "Which container has which IP:"
docker compose ps -q worker | ForEach-Object {
  docker inspect -f '{{.Name}}  {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $_
}

$before = ConsumerAcks

$admin = (Api 'POST' '/auth/login' $null @{ email = $cfg.ADMIN_EMAIL; password = $cfg.ADMIN_PASSWORD }).token
$product = Api 'POST' '/products' $admin @{ name = "Workers proof $(Get-Date -Format HHmmss)"; price = '10.00'; stock = 1000 }
$email = "workers.$(Get-Date -Format HHmmss)@example.com"
Api 'POST' '/auth/register' $null @{ email = $email; password = 'Password123!' } | Out-Null
$customer = (Api 'POST' '/auth/login' $null @{ email = $email; password = 'Password123!' }).token

Write-Host "Creating $Orders orders..."
1..$Orders | ForEach-Object {
  Api 'POST' '/orders' $customer @{ items = @(@{ product_id = $product.id; quantity = 1 }) } | Out-Null
}

Write-Host 'Waiting 12 s for RabbitMQ statistics...'
Start-Sleep -Seconds 12
$after = ConsumerAcks

Write-Host "`nMessages handled by each worker (by IP) during this run:"
$total = 0
foreach ($k in $after.Keys) {
  $d = $after[$k] - [int]$before[$k]
  $total += $d
  Write-Host ("  {0,-16} {1}" -f $k, $d)
}
Write-Host "Total: $total of $Orders"
$q = Invoke-RestMethod -Uri "$mgmt/api/queues/%2F/mail.order_events" -Headers $auth
Write-Host "Queue now: ready=$($q.messages_ready) unacked=$($q.messages_unacknowledged) consumers=$($q.consumers)"