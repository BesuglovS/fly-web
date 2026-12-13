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
#
# Проверка — кросс-платформенный tools/check-relay-zip.mjs: полный манифест
# public/** и relay/** + SHA256, обязательные файлы, bundled ws и его версия
# против relay/package-lock.json. Тот же checker запускают CI и deploy.ps1.
# ============================================================
param(
  [switch]$Check
)

$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$zip  = Join-Path $root 'public\fly-relay.zip'
$checker = Join-Path $PSScriptRoot 'check-relay-zip.mjs'

function Invoke-ZipChecker {
  param([string]$ZipPath)
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "Node.js не найден: проверка манифеста ZIP невозможна." -ForegroundColor Red
    return 1
  }
  & node $checker --root $root --zip $ZipPath | Out-Host
  return $LASTEXITCODE
}

# Архив должен собираться из уже установленных зависимостей: если ws в
# relay/node_modules старее package-lock (забыли `npm ci` после обновления),
# упаковывать нельзя — в ZIP уедет уязвимая копия.
function Assert-RelayDependencies {
  $wsPkg = Join-Path $root 'relay\node_modules\ws\package.json'
  $lockFile = Join-Path $root 'relay\package-lock.json'

  if (-not (Test-Path $wsPkg)) {
    Write-Host "В relay/ не установлен ws. Выполните:" -ForegroundColor Red
    Write-Host "  cd relay; npm ci --omit=dev" -ForegroundColor Yellow
    return $false
  }
  try {
    # Windows PowerShell 5.1 ConvertFrom-Json не умеет пакетный lockfile с
    # пустым ключом корневого пакета (""), поэтому читаем JSON через Node.
    $js = "const fs=require('fs');" +
      "const w=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));" +
      "const l=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));" +
      "console.log(w.version);console.log(((l.packages||{})['node_modules/ws']||{}).version||'');"
    $versions = @(& node -e $js $wsPkg $lockFile)
    if ($LASTEXITCODE -ne 0 -or $versions.Count -lt 2) {
      throw "node не прочитал версии ($LASTEXITCODE)"
    }
    $installed = $versions[0]
    $locked = $versions[1]
  } catch {
    Write-Host "Не удалось прочитать версии ws: $($_.Exception.Message)" -ForegroundColor Red
    return $false
  }
  if ($locked -and $installed -ne $locked) {
    Write-Host "Установлен ws $installed, а package-lock требует $locked." -ForegroundColor Red
    Write-Host "Обновите зависимости: cd relay; npm ci --omit=dev" -ForegroundColor Yellow
    return $false
  }
  Write-Host "ws $installed совпадает с package-lock; relay/node_modules готов к упаковке." -ForegroundColor Green
  return $true
}

if ($Check) {
  exit (Invoke-ZipChecker $zip)
}

if (-not (Assert-RelayDependencies)) {
  exit 1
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
      --exclude='relay/node_modules/.package-lock.json' `
      --exclude='public/fly-relay.zip' `
      public relay
  if ($LASTEXITCODE -ne 0) {
    throw "tar завершился с кодом $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

# Проверяем ещё не опубликованный архив: при ошибке старый ZIP остаётся целым.
$checkCode = Invoke-ZipChecker $tmpZip
if ($checkCode -ne 0) {
  Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
  Write-Host "Сборка отменена: новый архив не прошёл проверку манифеста." -ForegroundColor Red
  exit 1
}

Move-Item -Force $tmpZip $zip
$size = [math]::Round((Get-Item $zip).Length / 1KB, 1)
Write-Host "Собран $zip ($size КБ)" -ForegroundColor Green
exit 0
