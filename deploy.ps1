<#
.SYNOPSIS
  Deploy static site (flight simulator) to remote server via SSH.
.DESCRIPTION
  Reads config from .env, packs public/ via tar, extracts it into a staging
  directory on the server (.deploy-new), checks the staged release and swaps
  it into the live webroot with mv (previous release kept in .deploy-prev).
  Then deploys the signaling backend the same way, installs the nginx config
  through the sudo helper (with nginx -t rollback) and runs a smoke check.
  A failed smoke check exits with a non-zero code and restores the previous
  release, so "Deploy complete" is never printed for a broken site.
.PARAMETER DryRun
  Show commands without executing.
.PARAMETER SkipChecks
  Skip the local preflight checks (syntax, encoding, levels, gates).
.PARAMETER SkipRelayZipCheck
  Do not abort when public/fly-relay.zip is stale (still warns in preflight).
.PARAMETER NoRollback
  Do not restore the previous release automatically if smoke check fails.
.PARAMETER SelfTest
  Verify SSH/SCP argument builders (-p vs -P) and exit; no network access.
.PARAMETER CheckOnly
  Run the local preflight checks and exit (no network, no deploy).
.EXAMPLE
  .\deploy.ps1
  .\deploy.ps1 -DryRun
  .\deploy.ps1 -SelfTest
#>

param(
  [switch]$DryRun,
  [switch]$SkipChecks,
  [switch]$SkipRelayZipCheck,
  [switch]$NoRollback,
  [switch]$SelfTest,
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

# ─── Argument builders (also covered by -SelfTest) ───
# ssh uses -p for the port, scp uses -P: OpenSSH treats `-P` for ssh as a tag
# and silently connects to 22 (OPS-01 in PROJECT_AUDIT.md).
function Quote-ProcessArg {
  param([string]$Value)
  if ($Value -match '[\s"]') {
    return '"' + $Value.Replace('"', '\"') + '"'
  }
  return $Value
}

function Get-SshArgumentString {
  param(
    [string]$RemoteCommand,
    [string]$Port,
    [string]$KeyPath,
    [string]$Target
  )
  $parts = @()
  if ($KeyPath) { $parts += @('-i', (Quote-ProcessArg $KeyPath)) }
  $parts += @('-p', $Port)
  $parts += @($Target, (Quote-ProcessArg $RemoteCommand))
  return ($parts -join ' ')
}

function Get-SshArgs {
  param(
    [string]$RemoteCommand,
    [string]$Port,
    [string]$KeyPath,
    [string]$Target
  )
  $argv = @()
  if ($KeyPath) { $argv += @('-i', $KeyPath) }
  $argv += @('-p', $Port, $Target, $RemoteCommand)
  return $argv
}

function Get-ScpArgs {
  param(
    [string]$Source,
    [string]$Destination,
    [string]$Port,
    [string]$KeyPath
  )
  $argv = @()
  if ($KeyPath) { $argv += @('-i', $KeyPath) }
  $argv += @('-P', $Port, $Source, $Destination)
  return $argv
}

# ─── SelfTest: no .env / network needed ───
if ($SelfTest) {
  $errors = 0
  function Assert-SelfTest {
    param([bool]$Condition, [string]$Message)
    if ($Condition) {
      Write-Host "  OK: $Message" -ForegroundColor Green
    } else {
      Write-Host "  FAIL: $Message" -ForegroundColor Red
      $script:errors++
    }
  }

  $sshStr = Get-SshArgumentString -RemoteCommand 'echo ok' -Port '2222' -KeyPath 'C:\keys\my key' -Target 'deploy@example.org'
  Assert-SelfTest ($sshStr -match '(^|\s)-p 2222(\s|$)') 'ssh получает -p 2222'
  Assert-SelfTest (-not ($sshStr -cmatch '(^|\s)-P 2222(\s|$)')) 'ssh не получает -P (это scp-опция)'
  Assert-SelfTest ($sshStr -match '"C:\\keys\\my key"') 'путь к ключу с пробелом экранирован'

  $scpArgs = Get-ScpArgs -Source 'C:\tmp\config' -Destination 'deploy@example.org:/tmp/config' -Port '2222' -KeyPath 'C:\keys\my key'
  Assert-SelfTest (($scpArgs[2] -eq '-P') -and ($scpArgs[3] -eq '2222')) 'scp получает -P 2222'
  Assert-SelfTest (-not ($scpArgs -ccontains '-p')) 'scp не получает -p'

  $sshArgs = Get-SshArgs -RemoteCommand 'echo ok' -Port '22' -KeyPath '' -Target 'deploy@example.org'
  Assert-SelfTest (($sshArgs[0] -eq '-p') -and ($sshArgs[1] -eq '22')) 'ssh всегда передаёт порт явно'

  if ($errors -gt 0) {
    Write-Host "SelfTest: $errors ошибок" -ForegroundColor Red
    exit 1
  }
  Write-Host "SelfTest: OK (ssh -p, scp -P, ключи с пробелами)" -ForegroundColor Green
  exit 0
}

# ─── 1. Load .env ───
$envFile = Join-Path $PSScriptRoot '.env'
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([^#=]+?)\s*=\s*(.+?)\s*$') {
      [Environment]::SetEnvironmentVariable($matches[1], $matches[2])
    }
  }
}

$sshHost    = [Environment]::GetEnvironmentVariable('DEPLOY_SSH_HOST')
$sshPort    = [Environment]::GetEnvironmentVariable('DEPLOY_SSH_PORT')
if (-not $sshPort) { $sshPort = '22' }
$sshUser    = [Environment]::GetEnvironmentVariable('DEPLOY_SSH_USER')
$remotePath = [Environment]::GetEnvironmentVariable('DEPLOY_REMOTE_PATH')
if ($remotePath) { $remotePath = $remotePath.TrimEnd('/') }

if (-not $sshHost -or -not $sshUser -or -not $remotePath) {
  Write-Host "ERROR: Set DEPLOY_SSH_HOST, DEPLOY_SSH_USER and DEPLOY_REMOTE_PATH in .env" -ForegroundColor Red
  exit 1
}

# Guard: the deploy replaces the live webroot, allow only this project webroot.
# The same path is re-checked inside the remote script.
$expectedPath = '/var/www/fly.nayanovaacademy.ru/public'
if ($remotePath -ne $expectedPath) {
  Write-Host ("ERROR: wrong DEPLOY_REMOTE_PATH=$remotePath, expected=$expectedPath. Deploy aborted.") -ForegroundColor Red
  exit 1
}
if ($sshPort -notmatch '^\d+$') {
  Write-Host "ERROR: DEPLOY_SSH_PORT must be numeric, got '$sshPort'" -ForegroundColor Red
  exit 1
}

$identityFile = [Environment]::GetEnvironmentVariable('DEPLOY_SSH_KEY')
if ($identityFile -and (Test-Path $identityFile)) {
  $identityFile = (Resolve-Path $identityFile).Path
}
$remote = "${sshUser}@${sshHost}"

# ─── Fix SSH key permissions (Windows OpenSSH requires restrictive ACLs) ───
if ($identityFile -and (Test-Path $identityFile) -and -not $DryRun -and -not $CheckOnly) {
  icacls $identityFile /reset          | Out-Null
  icacls $identityFile /inheritance:r  | Out-Null
  icacls $identityFile /grant "${env:USERNAME}:(R)" | Out-Null
}

# ─── SSH helpers ───
function Invoke-SshCommand {
  param([string]$RemoteCommand)
  $argv = Get-SshArgs -RemoteCommand $RemoteCommand -Port $sshPort -KeyPath $identityFile -Target $remote
  & ssh @argv
  return $LASTEXITCODE
}

# Загружает скрипт на сервер через base64 (никаких проблем с кавычками и
# переводами строк), возвращает путь к нему или $null при ошибке.
function New-RemoteScript {
  param([string]$Content)
  # deploy.ps1 — CRLF-файл, поэтому here-string тоже CRLF. Linux sh на строке
  # `case ... in\r` падает с syntax error: перед base64 нормализуем в LF.
  $Content = $Content -replace "`r`n", "`n"
  $Content = $Content -replace "`r", "`n"
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($Content)
  $b64 = [Convert]::ToBase64String($bytes)
  $name = '/tmp/fly-deploy-' + [guid]::NewGuid().ToString('N') + '.sh'
  $code = Invoke-SshCommand -RemoteCommand "printf %s $b64 | base64 -d > $name"
  if ($code -ne 0) {
    Write-Host "  Не удалось загрузить серверный скрипт (exit $code)" -ForegroundColor Red
    return $null
  }
  return $name
}

function Invoke-RemoteScript {
  param([string]$Content)
  $remoteScript = New-RemoteScript -Content $Content
  if (-not $remoteScript) { return 1 }
  return (Invoke-SshCommand -RemoteCommand (Get-RemoteRunCommand $remoteScript))
}

# Скрипт сам удаляется через trap, но при обрыве ssh файл остался бы в /tmp:
# удаляем его в той же команде после выполнения.
function Get-RemoteRunCommand {
  param([string]$Path)
  return ('sh ' + $Path + '; rc=$?; rm -f ' + $Path + '; exit $rc')
}

# Передаёт локальный tar в stdin ssh-команды (безопасно для бинарных данных).
function Send-TarToRemote {
  param([string]$Targz, [string]$RemoteCommand)
  $sshArgs = Get-SshArgumentString -RemoteCommand $RemoteCommand -Port $sshPort -KeyPath $identityFile -Target $remote
  $bytes = [System.IO.File]::ReadAllBytes($Targz)
  $psi = New-Object System.Diagnostics.ProcessStartInfo('ssh', $sshArgs)
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $proc = [System.Diagnostics.Process]::Start($psi)

  # Читатели stdout/stderr запускаем до записи tar: иначе большой вывод ssh
  # может заполнить пайп и заблокировать отправку stdin.
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  try {
    $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $proc.StandardInput.Close()
  } catch [System.IO.IOException] {
    $proc.WaitForExit()
    $stderr = $stderrTask.Result
    Write-Host "  Deploy failed: $($_.Exception.Message)" -ForegroundColor Red
    if ($stderr) { Write-Host "  SSH: $stderr" -ForegroundColor Red }
    return 1
  }

  $proc.WaitForExit()
  $stdout = $stdoutTask.Result
  $stderr = $stderrTask.Result

  if ($stdout -and $stdout.Trim()) { Write-Host ("  " + $stdout.Trim()) -ForegroundColor Gray }
  if ($proc.ExitCode -ne 0) {
    Write-Host "  Deploy failed (exit code: $($proc.ExitCode))" -ForegroundColor Red
    if ($stderr -and $stderr.Trim()) { Write-Host ("  SSH: " + $stderr.Trim()) -ForegroundColor Red }
    return $proc.ExitCode
  }
  if ($stderr -and $stderr.Trim()) { Write-Host ("  ssh: " + $stderr.Trim()) -ForegroundColor DarkGray }
  return 0
}

# ─── Remote release scripts ───
# Целевой каталог проверяется дважды: локальным guard и внутри скрипта.
# Распаковка идёт в скрытый .deploy-new (nginx не отдаёт dotfiles), старый
# релиз целиком уезжает в .deploy-prev, затем staged-файлы переезжают в
# целевой каталог через mv (атомарная замена имён в пределах одной ФС).
$swapTemplate = @'
set -eu
trap 'rm -f "$0"' EXIT

TARGET='__TARGET__'
STAGE="$TARGET/.deploy-new"
PREV="$TARGET/.deploy-prev"
FAILED="$TARGET/.deploy-failed"
DATA='__DATA__'
CHECKS='__CHECKS__'

case "$TARGET" in
  __GUARD__) ;;
  *) echo "ERROR: unexpected target: $TARGET" >&2; exit 1 ;;
esac

rm -rf "$STAGE"
rm -rf "$FAILED"
mkdir -p "$TARGET" "$STAGE"
tar -xzf - -C "$STAGE" --no-overwrite-dir --no-same-owner

for f in $CHECKS; do
  if [ ! -s "$STAGE/$f" ]; then
    echo "ERROR: staged file $f is missing or empty" >&2
    rm -rf "$STAGE"
    exit 1
  fi
done

stage_count=$(find "$STAGE" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')

rm -rf "$PREV"
mkdir -p "$PREV"
for entry in "$TARGET"/* "$TARGET"/.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  case "$(basename "$entry")" in
    .deploy-new|.deploy-prev|.deploy-failed) continue ;;
  esac
  mv "$entry" "$PREV/" || { echo "ERROR: backup of $entry failed" >&2; exit 1; }
done

moved=0
ok=1
for entry in "$STAGE"/* "$STAGE"/.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  if mv "$entry" "$TARGET/"; then
    moved=$((moved + 1))
  else
    echo "ERROR: install of $entry failed" >&2
    ok=0
    break
  fi
done
[ "$moved" -eq "$stage_count" ] || ok=0
for f in $CHECKS; do
  [ -s "$TARGET/$f" ] || ok=0
done

if [ "$ok" -ne 1 ]; then
  echo "ERROR: live verification failed, rolling back" >&2
  rm -rf "$FAILED"
  mkdir -p "$FAILED"
  for entry in "$TARGET"/* "$TARGET"/.[!.]*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    case "$(basename "$entry")" in
      .deploy-prev|.deploy-failed) continue ;;
    esac
    mv "$entry" "$FAILED/" 2>/dev/null || true
  done
  for entry in "$PREV"/* "$PREV"/.[!.]*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    mv "$entry" "$TARGET/" 2>/dev/null || true
  done
  rm -rf "$FAILED"
  exit 1
fi

rm -rf "$STAGE"

if [ -n "$DATA" ]; then
  mkdir -p "$DATA" "$DATA/backups" 2>/dev/null || true
  # Снимок SQLite перед первым запросом после деплоя. Для строго
  # транзакционного бэкапа используйте sqlite3 .backup от www-data; этот tar
  # нужен как быстрый откат при редкой ошибке миграции в тихое окно.
  stamp=$(date +%Y%m%d-%H%M%S)
  (cd "$DATA" && tar -czf "backups/predeploy-$stamp.tgz" signaling.db signaling.db-wal signaling.db-shm 2>/dev/null || true)
  (chown -R www-data:www-data "$DATA" 2>/dev/null || sudo -n chown -R www-data:www-data "$DATA" 2>/dev/null || true)
  (chmod 775 "$DATA" "$DATA/backups" 2>/dev/null || sudo -n chmod 775 "$DATA" "$DATA/backups" 2>/dev/null || true)
fi

echo "release installed: $TARGET"
'@

$restoreTemplate = @'
set -eu
trap 'rm -f "$0"' EXIT

TARGET='__TARGET__'
PREV="$TARGET/.deploy-prev"
FAILED="$TARGET/.deploy-failed"

case "$TARGET" in
  __GUARD__) ;;
  *) echo "ERROR: unexpected target: $TARGET" >&2; exit 1 ;;
esac

if [ ! -d "$PREV" ]; then
  echo "ERROR: no previous release in $PREV" >&2
  exit 1
fi

rm -rf "$FAILED"
mkdir -p "$FAILED"
restore_ok=1
for entry in "$TARGET"/* "$TARGET"/.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  case "$(basename "$entry")" in
    .deploy-prev|.deploy-failed) continue ;;
  esac
  mv "$entry" "$FAILED/" 2>/dev/null || restore_ok=0
done
for entry in "$PREV"/* "$PREV"/.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  mv "$entry" "$TARGET/" 2>/dev/null || restore_ok=0
done
if [ "$restore_ok" -ne 1 ]; then
  echo "ERROR: previous release restore incomplete; files preserved in $FAILED and $PREV" >&2
  exit 1
fi
rm -rf "$FAILED" "$PREV"
echo "previous release restored: $TARGET"
'@

function New-ReleaseScript {
  param([string]$Target, [string]$Guard, [string]$Checks, [string]$DataPath)
  return $swapTemplate.Replace('__TARGET__', $Target).Replace('__GUARD__', $Guard).Replace('__CHECKS__', $Checks).Replace('__DATA__', $DataPath)
}

function New-RestoreScript {
  param([string]$Target, [string]$Guard)
  return $restoreTemplate.Replace('__TARGET__', $Target).Replace('__GUARD__', $Guard)
}

# ─── 2. Preflight: fast local checks before touching the server ───
# Синтаксис, кодировка, реестр уровней, зачёт ворот, манифест ZIP, полный
# набор PHP-тестов и изолированные тесты релея. Любая ошибка блокирует
# сетевую часть деплоя.
function Invoke-Preflight {
  $failed = @()
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) {
    Write-Host "  WARNING: node не найден — проверки JS, кодировки, уровней и ZIP пропущены" -ForegroundColor Yellow
    return $failed
  }

  $checks = @(
    @{ label = 'синтаксис public/app.js';    args = @('--check', (Join-Path $PSScriptRoot 'public\app.js')) },
    @{ label = 'синтаксис public/results.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\results.js')) },
    @{ label = 'синтаксис public/records.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\records.js')) },
    @{ label = 'синтаксис public/replays.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\replays.js')) },
    @{ label = 'синтаксис public/replay-player.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\replay-player.js')) },
    @{ label = 'синтаксис public/replay-api.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\replay-api.js')) },
    @{ label = 'синтаксис public/race-line.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\race-line.js')) },
    @{ label = 'синтаксис public/npc-pilots.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\npc-pilots.js')) },
    @{ label = 'синтаксис public/npc-race.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\npc-race.js')) },
    @{ label = 'синтаксис public/fpv-utils.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\fpv-utils.js')) },
    @{ label = 'синтаксис public/net-clock.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\net-clock.js')) },
    @{ label = 'синтаксис public/asset-library.js'; args = @('--check', (Join-Path $PSScriptRoot 'public\asset-library.js')) },
    @{ label = 'синтаксис relay/server.js';  args = @('--check', (Join-Path $PSScriptRoot 'relay\server.js')) },
    @{ label = 'синтаксис relay/supervisor.js'; args = @('--check', (Join-Path $PSScriptRoot 'relay\supervisor.js')) },
    @{ label = 'синтаксис relay/results.js'; args = @('--check', (Join-Path $PSScriptRoot 'relay\results.js')) },
    @{ label = 'синтаксис relay/replays.js'; args = @('--check', (Join-Path $PSScriptRoot 'relay\replays.js')) },
    @{ label = 'кодировка';                  args = @((Join-Path $PSScriptRoot 'tools\check-encoding.mjs')) },
    @{ label = 'реестр уровней';             args = @((Join-Path $PSScriptRoot 'tools\check-levels.mjs')) },
    @{ label = 'зачёт ворот';                args = @((Join-Path $PSScriptRoot 'tools\test-gates.mjs')) },
    @{ label = 'клиентская логика';          args = @((Join-Path $PSScriptRoot 'tools\test-client-logic.mjs')) },
    @{ label = 'идеальная траектория';       args = @((Join-Path $PSScriptRoot 'tools\test-race-line.mjs')) },
    @{ label = 'логика NPC';                 args = @((Join-Path $PSScriptRoot 'tools\test-npc-pilots.mjs')) },
    @{ label = 'логика гоночных NPC';        args = @((Join-Path $PSScriptRoot 'tools\test-npc-race.mjs')) },
    @{ label = 'проверка GLB-ассетов';       args = @((Join-Path $PSScriptRoot 'tools\check-assets.mjs')) },
    @{ label = 'браузерный smoke';           args = @((Join-Path $PSScriptRoot 'tools\test-browser-smoke.mjs')) },
    @{ label = 'LAN browser E2E';            args = @((Join-Path $PSScriptRoot 'tools\test-browser-lan-e2e.mjs')) },
    @{ label = 'браузерный повтор';          args = @((Join-Path $PSScriptRoot 'tools\test-browser-replay.mjs')) },
    @{ label = 'браузерная студия';          args = @((Join-Path $PSScriptRoot 'tools\test-browser-studio.mjs')) },
    @{ label = 'браузерные NPC';             args = @((Join-Path $PSScriptRoot 'tools\test-browser-npc.mjs')) },
    @{ label = 'браузерные гоночные NPC';    args = @((Join-Path $PSScriptRoot 'tools\test-browser-npc-race.mjs')) },
    @{ label = 'браузерная траектория';      args = @((Join-Path $PSScriptRoot 'tools\test-browser-raceline.mjs')) },
    @{ label = 'коллайдеры помех';           args = @((Join-Path $PSScriptRoot 'tools\test-browser-dyn-colliders.mjs')) },
    @{ label = 'браузерные GLB-ассеты';      args = @((Join-Path $PSScriptRoot 'tools\test-browser-assets.mjs')) },
    @{ label = 'манифест fly-relay.zip';     args = @((Join-Path $PSScriptRoot 'tools\check-relay-zip.mjs')); optional = [bool]$SkipRelayZipCheck }
  )

  foreach ($check in $checks) {
    Write-Host "  → $($check.label)" -ForegroundColor Gray
    $nodeArgs = @($check.args)
    & node $nodeArgs | Out-Host
    if ($LASTEXITCODE -ne 0) {
      if ($check.optional) {
        Write-Host "  WARNING: $($check.label): проверка не пройдена, продолжено по -SkipRelayZipCheck" -ForegroundColor Yellow
      } else {
        Write-Host "  FAIL: $($check.label) (exit $LASTEXITCODE)" -ForegroundColor Red
        $failed += $check.label
      }
    }
  }

  $php = Get-Command php -ErrorAction SilentlyContinue
  if ($php) {
    $phpTests = @(
      'test-rating.php', 'test-signals.php', 'test-results.php', 'test-records.php',
      'test-report.php', 'test-maintenance.php', 'test-migration.php', 'test-replays.php',
      'test-progress.php', 'test-pilot-admin.php'
    )
    foreach ($name in $phpTests) {
      $path = Join-Path $PSScriptRoot ('tools\' + $name)
      if (-not (Test-Path $path)) { continue }
      Write-Host "  → PHP $name" -ForegroundColor Gray
      & php $path | Out-Host
      if ($LASTEXITCODE -ne 0) {
        Write-Host "  FAIL: PHP $name (exit $LASTEXITCODE)" -ForegroundColor Red
        $failed += "PHP $name"
      }
    }
  } else {
    Write-Host "  WARNING: php не найден — серверные тесты пропущены" -ForegroundColor Yellow
  }

  $npm = Get-Command npm -ErrorAction SilentlyContinue
  $relayDir = Join-Path $PSScriptRoot 'relay'
  if ($npm -and (Test-Path (Join-Path $relayDir 'node_modules'))) {
    Write-Host "  → relay npm test (изолированные FLY_DATA_DIR внутри тестов)" -ForegroundColor Gray
    Push-Location $relayDir
    try {
      & npm test | Out-Host
      if ($LASTEXITCODE -ne 0) {
        Write-Host "  FAIL: relay npm test (exit $LASTEXITCODE)" -ForegroundColor Red
        $failed += 'relay npm test'
      }
    } finally {
      Pop-Location
    }
  } else {
    Write-Host "  WARNING: relay/node_modules отсутствует — npm test пропущен" -ForegroundColor Yellow
  }
  return $failed
}

# ─── 3. Paths and sources ───
$srcPath = Join-Path $PSScriptRoot 'public'
if (-not (Test-Path $srcPath)) {
  Write-Host "ERROR: public/ not found." -ForegroundColor Red
  exit 1
}

$serverPath = Join-Path $PSScriptRoot 'server'
$projectRoot = $remotePath -replace '/public$',''
$appPath  = "$projectRoot/app"
$dataPath = "$projectRoot/data"
if (-not $appPath.EndsWith('/app')) {
  Write-Host "ERROR: cannot derive app path from $remotePath" -ForegroundColor Red
  exit 1
}

$nginxSite = 'fly.nayanovaacademy.ru'
$nginxLocal = Join-Path $PSScriptRoot $nginxSite
$nginxRemote = "/tmp/nginx-$nginxSite"
$publicGuard = $remotePath
$appGuard = $appPath

if (-not $DryRun -and -not $SkipChecks -and -not $CheckOnly) {
  Write-Host "`n==> Preflight checks..." -ForegroundColor Cyan
  $failedChecks = @(Invoke-Preflight)
  if ($failedChecks.Count -gt 0) {
    Write-Host ("  Preflight failed: " + ($failedChecks -join ', ') + ". Deploy aborted before any remote change.") -ForegroundColor Red
    exit 1
  }
  Write-Host "  Preflight OK." -ForegroundColor Green
}

if ($CheckOnly) {
  Write-Host "`n==> Preflight checks (-CheckOnly)..." -ForegroundColor Cyan
  $failedChecks = @(Invoke-Preflight)
  if ($failedChecks.Count -gt 0) {
    Write-Host ("  Preflight failed: " + ($failedChecks -join ', ')) -ForegroundColor Red
    exit 1
  }
  Write-Host "  Preflight OK. Ничего не отправлено на сервер (-CheckOnly)." -ForegroundColor Green
  exit 0
}

# ─── 4. Deploy public/ ───
Write-Host "`n==> Deploying files to ${remote}:${remotePath} ..." -ForegroundColor Cyan

if ($DryRun) {
  Write-Host "  [DryRun] tar public/ | ssh -> $remotePath/.deploy-new" -ForegroundColor Yellow
  Write-Host "  [DryRun] verify staged files -> backup to .deploy-prev -> swap (mv)" -ForegroundColor Yellow
} else {
  Write-Host "  Archiving and transferring..." -ForegroundColor Gray
  $targz = Join-Path $env:TEMP "deploy-fly-$(Get-Random).tar.gz"
  try {
    & tar -czf $targz -C $srcPath .
    if ($LASTEXITCODE -ne 0) {
      Write-Host "  Archive creation failed" -ForegroundColor Red
      exit 1
    }

    $publicScript = New-ReleaseScript -Target $remotePath -Guard $publicGuard -Checks 'index.html app.js style.css three.module.min.js' -DataPath ''
    $remoteScript = New-RemoteScript -Content $publicScript
    if (-not $remoteScript) { exit 1 }
    $code = Send-TarToRemote -Targz $targz -RemoteCommand (Get-RemoteRunCommand $remoteScript)
    if ($code -ne 0) {
      Write-Host "  Public deploy failed; live webroot was not switched (stage may remain in .deploy-new)." -ForegroundColor Red
      exit $code
    }
  } finally {
    Remove-Item $targz -ErrorAction SilentlyContinue
  }

  Write-Host "  Done." -ForegroundColor Green
}

# ─── 5. Deploy signaling backend (server/ -> ../app) ───
# Код сигналинга лежит ВНЕ webroot (../app), БД — в ../data (её переживает
# деплой, как сохранённая БД auth-web). Каталоги на проде создаются один раз
# root'ом и принадлежат deploy/www-data — у пользователя deploy нет прав
# создавать каталоги в /var/www.
if (-not (Test-Path $serverPath)) {
  Write-Host "`n==> No server/ directory, skipping backend deploy." -ForegroundColor Yellow
  $backendDeployed = $false
} elseif ($DryRun) {
  Write-Host "  [DryRun] tar server/ | ssh -> $appPath/.deploy-new -> verify -> swap" -ForegroundColor Yellow
  Write-Host "  [DryRun] ensure $dataPath (chown www-data:www-data, 775)" -ForegroundColor Yellow
  $backendDeployed = $false
} else {
  Write-Host "`n==> Deploying signaling backend to ${remote}:${appPath} ..." -ForegroundColor Cyan

  $targz2 = Join-Path $env:TEMP "deploy-fly-server-$(Get-Random).tar.gz"
  try {
    & tar -czf $targz2 -C $serverPath .
    if ($LASTEXITCODE -ne 0) {
      Write-Host "  Archive creation failed" -ForegroundColor Red
      exit 1
    }

    $backendScript = New-ReleaseScript -Target $appPath -Guard $appGuard -Checks 'lib/http.php lib/Db.php api/exchange.php api/results/report.php' -DataPath $dataPath
    $remoteScript2 = New-RemoteScript -Content $backendScript
    if (-not $remoteScript2) { exit 1 }
    $code2 = Send-TarToRemote -Targz $targz2 -RemoteCommand (Get-RemoteRunCommand $remoteScript2)
    if ($code2 -ne 0) {
      Write-Host "  Backend deploy failed; previous backend release is still live (stage may remain in .deploy-new)." -ForegroundColor Red
      exit $code2
    }
  } finally {
    Remove-Item $targz2 -ErrorAction SilentlyContinue
  }

  $backendDeployed = $true
  Write-Host "  Done." -ForegroundColor Green
}

# ─── 6. Deploy nginx config ───
# Порядок критичен: конфиг устанавливается ТОЛЬКО после успешного nginx -t;
# хелпер сам откатывает конфиг при ошибке.
if ($DryRun) {
  Write-Host "`n==> [DryRun] Deploy nginx config: $nginxSite" -ForegroundColor Yellow
} elseif (Test-Path $nginxLocal) {
  Write-Host "`n==> Deploying nginx config ($nginxSite) ..." -ForegroundColor Cyan
  $scpArgs = Get-ScpArgs -Source $nginxLocal -Destination "${remote}:$nginxRemote" -Port $sshPort -KeyPath $identityFile
  & scp @scpArgs
  if ($LASTEXITCODE -ne 0) { Write-Host "  Nginx config scp failed" -ForegroundColor Red; exit 1 }

  $sshNginxArgs = Get-SshArgs -RemoteCommand "sudo -n /usr/local/sbin/deploy-nginx.sh $nginxSite" -Port $sshPort -KeyPath $identityFile -Target $remote
  & ssh @sshNginxArgs
  if ($LASTEXITCODE -ne 0) {
    Write-Host "  nginx deploy failed (config not applied). Deploy aborted." -ForegroundColor Red
    exit 1
  }
  Write-Host "  Done." -ForegroundColor Green
}

# ─── 7. Smoke check: failure now aborts the deploy and rolls back ───
if (-not $DryRun) {
  Write-Host "`n==> Smoke check..." -ForegroundColor Cyan
  $smoke = @(
    @{ url = "https://$nginxSite/";                         code = 200; name = 'index.html' },
    @{ url = "https://$nginxSite/app.js";                   code = 200; name = 'app.js' },
    @{ url = "https://$nginxSite/three.module.min.js";      code = 200; name = 'three.js' },
    @{ url = "https://$nginxSite/fly-relay.zip";            code = 200; name = 'fly-relay.zip' },
    @{ url = "https://$nginxSite/api/results/records.php";  code = 401; name = 'records (без входа)' }
  )
  $failedSmoke = @()
  foreach ($s in $smoke) {
    $got = 0
    $attempts = 3
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
      $got = 0
      try {
        $resp = Invoke-WebRequest -Uri $s.url -Method Get -TimeoutSec 30 -UseBasicParsing
        $got = [int] $resp.StatusCode
      } catch {
        try { $got = [int] $_.Exception.Response.StatusCode } catch { $got = 0 }
      }
      if ($got -eq $s.code) { break }
      if ($attempt -lt $attempts) { Start-Sleep -Seconds 2 }
    }
    if ($got -eq $s.code) {
      Write-Host "  $($s.name): HTTP $got" -ForegroundColor Green
    } else {
      Write-Host "  FAIL: $($s.name) -> HTTP $got, ожидался $($s.code)" -ForegroundColor Red
      $failedSmoke += $s.name
    }
  }

  if ($failedSmoke.Count -gt 0) {
    Write-Host ("  Smoke check failed: " + ($failedSmoke -join ', ')) -ForegroundColor Red
    if ($NoRollback) {
      Write-Host "  -NoRollback: предыдущий релиз оставлен без восстановления." -ForegroundColor Yellow
    } else {
      Write-Host "  Rolling back to the previous release..." -ForegroundColor Yellow
      $publicRestore = New-RestoreScript -Target $remotePath -Guard $publicGuard
      $rollbackCode = Invoke-RemoteScript -Content $publicRestore
      if ($rollbackCode -eq 0) {
        Write-Host "  webroot: previous release restored." -ForegroundColor Yellow
      } else {
        Write-Host "  webroot: ROLLBACK FAILED (exit $rollbackCode), нужна ручная проверка." -ForegroundColor Red
      }
      if ($backendDeployed) {
        $appRestore = New-RestoreScript -Target $appPath -Guard $appGuard
        $rollbackCode2 = Invoke-RemoteScript -Content $appRestore
        if ($rollbackCode2 -eq 0) {
          Write-Host "  app: previous release restored." -ForegroundColor Yellow
        } else {
          Write-Host "  app: ROLLBACK FAILED (exit $rollbackCode2), нужна ручная проверка." -ForegroundColor Red
        }
      }
    }
    exit 1
  }
}

Write-Host "`n==> Deploy complete" -ForegroundColor Green
