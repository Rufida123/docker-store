# Looks for the REAL secrets of your .env inside the logs of every container
# (requirement 6, docs/logging.md). Prints only the NAME of each secret and
# whether it was found, never its value.
# Run from the project folder:   powershell -ExecutionPolicy Bypass -File docs\tools\check-no-secrets.ps1
$names = 'JWT_SECRET', 'APP_KEY', 'POSTGRES_PASSWORD', 'RABBITMQ_PASSWORD', 'REPLICATION_PASSWORD', 'INVENTORY_DB_PASSWORD', 'ADMIN_PASSWORD', 'GRAFANA_ADMIN_PASSWORD'

$secrets = @{}
foreach ($line in Get-Content .env) {
    if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$') { $secrets[$Matches[1]] = $Matches[2] }
}

$logs = (docker compose logs --no-color) -join "`n"
foreach ($name in $names) {
    if ($secrets.ContainsKey($name) -and $secrets[$name].Length -ge 8) {
        $hits = [regex]::Matches($logs, [regex]::Escape($secrets[$name])).Count
        $status = 'OK    (not in any log)'
        if ($hits -gt 0) { $status = "LEAK  ($hits times)" }
        '{0,-26} {1}' -f $name, $status
    }
}
