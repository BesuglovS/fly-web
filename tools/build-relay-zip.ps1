# ============================================================
# Сборка public/fly-relay.zip — архива с игрой и LAN-релеем для раздачи
# (ссылка /fly-relay.zip используется при переходе из NetcDrone).
#
#   .\tools\build-relay-zip.ps1          # пересобрать из текущего дерева
#   .\tools\build-relay-zip.ps1 -Check   # проверить, не устарел ли архив
#
# Архив содержит public/ и relay/ (вместе с relay/node_modules/ws, чтобы
# распакованный релей запускался без npm install). Исключаются рабочие данные
# (relay/data), тесты (relay/test) и сам архив.
# ============================================================
param(
  [switch]$Check
)

$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$zip  = Join-Path $root 'public\fly-relay.zip'

# Файлы, которые чаще всего меняются: по ним и определяем «протух ли» архив.
$keyFiles = @(
  'public/app.js',
  'public/index.html',
  'public/style.css',
  'public/tracks.js',
  'public/ui-format.js',
  'public/records.html',
  'public/records.js',
  'public/records.css',
  'public/results.html',
  'public/results.js',
  'public/results.css',
  'public/results-admin.html',
  'public/results-admin.js',
  'public/results-admin.css',
  'public/pair-race.html',
  'public/pair-race.css',
  'public/station.html',
  'public/station.js',
  'public/favicon.svg',
  'public/academy-logo.png',
  'relay/server.js',
  'relay/results.js'
)

function Test-RelayZip {
  if (-not (Test-Path $zip)) {
    Write-Host "fly-relay.zip отсутствует: $zip" -ForegroundColor Red
    return 1
  }
  $tmp = Join-Path $env:TEMP ("relayzip-check-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  $stale = @()
  try {
    & tar -xf $zip -C $tmp
    if ($LASTEXITCODE -ne 0) {
      Write-Host "Не удалось прочитать $zip" -ForegroundColor Red
      return 1
    }
    foreach ($rel in $keyFiles) {
      $cur = Join-Path $root ($rel -replace '/', '\')
      $in  = Join-Path $tmp  ($rel -replace '/', '\')
      if (-not (Test-Path $cur)) { continue }
      if (-not (Test-Path $in)) { $stale += "$rel (нет в архиве)"; continue }
      $a = (Get-FileHash $cur -Algorithm SHA256).Hash
      $b = (Get-FileHash $in  -Algorithm SHA256).Hash
      if ($a -ne $b) { $stale += $rel }
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
  if ($stale.Count -gt 0) {
    Write-Host "fly-relay.zip устарел: отличаются $($stale -join ', ')" -ForegroundColor Yellow
    Write-Host "Пересоберите: .\tools\build-relay-zip.ps1" -ForegroundColor Yellow
    return 1
  }
  Write-Host "fly-relay.zip актуален" -ForegroundColor Green
  return 0
}

if ($Check) {
  exit (Test-RelayZip)
}

# --- сборка ---
$tmpZip = Join-Path $env:TEMP ("fly-relay-" + [guid]::NewGuid().ToString('N') + ".zip")
Push-Location $root
try {
  # bsdtar (tar.exe в Windows 10+) умеет zip по расширению (-a).
  & tar -a -c -f $tmpZip `
      --exclude='relay/data' `
      --exclude='relay/data/*' `
      --exclude='relay/test' `
      --exclude='relay/test/*' `
      --exclude='public/fly-relay.zip' `
      public relay
  if ($LASTEXITCODE -ne 0) {
    throw "tar завершился с кодом $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

Move-Item -Force $tmpZip $zip
$size = [math]::Round((Get-Item $zip).Length / 1KB, 1)
Write-Host "Собран $zip ($size КБ)" -ForegroundColor Green
exit (Test-RelayZip)
