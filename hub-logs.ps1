<#
  Affiche les derniers logs du backend du Hub (lecture seule, via Portainer).
  hub-logs.ps1 [-Tail 200] [-Match 'motif']
#>
param([int]$Tail = 200, [string]$Match = '')
$ErrorActionPreference = 'Stop'
$Portainer = 'https://192.168.1.15:9443'
$EndpointId = 3
$skipCert = @{ SkipCertificateCheck = $true }
$line = Select-String -Path 'C:\Users\david\.secrets.txt' -Pattern '^PORTAINER_ADMIN_PASS=' | Select-Object -First 1
$pwd2 = ($line.Line -replace '^PORTAINER_ADMIN_PASS=', '').Trim()
$jwt = (Invoke-RestMethod @skipCert -Method Post -Uri "$Portainer/api/auth" -ContentType 'application/json' `
  -Body (@{ username = 'admin'; password = $pwd2 } | ConvertTo-Json)).jwt
$logs = Invoke-RestMethod @skipCert -Uri "$Portainer/api/endpoints/$EndpointId/docker/containers/hub-mediacenter-backend/logs?stdout=true&stderr=true&timestamps=true&tail=$Tail" `
  -Headers @{ Authorization = "Bearer $jwt" }
# Le flux docker préfixe chaque ligne de 8 octets d'en-tête.
$lines = ($logs -split "`n") | ForEach-Object { ($_ -replace '^[\x00-\x1f]{1,8}.{0,1}', '' -replace '[\x00-\x08]', '').TrimEnd() }
if ($Match) { $lines = $lines | Where-Object { $_ -match $Match } }
$lines
