# 启动 Harness Studio：supervisor `up` 常驻、`web:serve` 只从 supervisor state 发现壳。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-studio.ps1
#
# 桌面的「启动 Harness Studio」快捷方式就是调这个脚本。脚本不设 HARNESS_DIST：
# 壳产物由 supervisor 的 current release artifact 决定，web 进程只负责发现和伺服。
# 两个进程都不带 --home：home 由 resolveHarnessHome 解析（HARNESS_HOME，缺省 <cwd>/.harness）。

$ErrorActionPreference = 'Stop'
$repo = 'G:\work\harness'
$studioUrl = 'http://127.0.0.1:4173/'
$controlStatus = 'http://127.0.0.1:4178/status'
$logDir = Join-Path $repo 'tmp'
$supervisorLog = Join-Path $logDir 'supervisor-up.log'
$supervisorErr = Join-Path $logDir 'supervisor-up.err.log'
$webLog = Join-Path $logDir 'studio-web.log'
$webErr = Join-Path $logDir 'studio-web.err.log'

# 4173 上是否已经有 Studio 在响应。
function Test-Studio {
  try {
    $response = Invoke-WebRequest $studioUrl -UseBasicParsing -TimeoutSec 2
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

# 控制面是否已经可用（supervisor up 已 boot 完 current）。
function Test-Control {
  try {
    $response = Invoke-WebRequest $controlStatus -UseBasicParsing -TimeoutSec 2
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

# 失败时把日志路径弹出来；两个日志分别对应 supervisor 与 web 进程。
function Show-Failure {
  param([string]$Message)
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show(
    "$Message`n`nsupervisor 日志：`n$supervisorLog`n$supervisorErr`n`nweb 日志：`n$webLog`n$webErr",
    'Harness Studio', 'OK', 'Warning') | Out-Null
}

# 从本地 env 读取模型配置；不把 key 写进快捷方式或本脚本。
$envFile = Join-Path $repo 'env'
if (Test-Path $envFile) {
  $raw = Get-Content $envFile -Raw
  $key = [regex]::Match($raw, '(?m)^\s*deepseek-api-key\s*=\s*(\S+)\s*$').Groups[1].Value
  $base = [regex]::Match($raw, '(?m)^\s*deepseek-base-url\s*=\s*(\S+)\s*$').Groups[1].Value
  $session = [regex]::Match($raw, '(?m)^\s*open-code-session\s*=\s*(\S+)\s*$').Groups[1].Value
  if ($key -ne '') { $env:DEEPSEEK_API_KEY = $key }
  if ($base -ne '') { $env:DEEPSEEK_BASE_URL = $base }
  if ($session -ne '') { $env:OPENCODE_SESSION_ID = $session }
}

# 已经在跑：不重复起，直接开浏览器。
if (Test-Studio) {
  Start-Process $studioUrl
  exit 0
}

if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

# 1) supervisor up 常驻：boot current release artifact，暴露控制面 4178。
$tsx = Join-Path $repo 'node_modules\.bin\tsx.cmd'
$supervisor = Start-Process -FilePath $tsx `
  -ArgumentList @('apps/supervisor/src/bin.ts', 'up', '--repo', $repo) `
  -WorkingDirectory $repo -WindowStyle Hidden `
  -RedirectStandardOutput $supervisorLog -RedirectStandardError $supervisorErr -PassThru

$deadline = (Get-Date).AddSeconds(120)
while (-not (Test-Control)) {
  if ($supervisor.HasExited) {
    Show-Failure "supervisor up 启动失败（退出码 $($supervisor.ExitCode)）。"
    exit 1
  }
  if ((Get-Date) -ge $deadline) {
    Show-Failure 'supervisor 没有在 120 秒内让控制面 4178 就绪。'
    exit 1
  }
  Start-Sleep -Milliseconds 500
}

# 2) web:serve 只发现：不设 HARNESS_DIST、不带 --home，壳从 supervisor state 里找。
$web = Start-Process -FilePath 'npm.cmd' `
  -ArgumentList @('run', 'web:serve', '--', '--port', '4173') `
  -WorkingDirectory $repo -WindowStyle Hidden `
  -RedirectStandardOutput $webLog -RedirectStandardError $webErr -PassThru

$deadline = (Get-Date).AddSeconds(90)
while (-not (Test-Studio)) {
  if ($web.HasExited) {
    Show-Failure "web:serve 启动失败（退出码 $($web.ExitCode)）。"
    exit 1
  }
  if ((Get-Date) -ge $deadline) {
    Show-Failure 'web:serve 没有在 90 秒内把 4173 服务起来。'
    exit 1
  }
  Start-Sleep -Milliseconds 500
}

Start-Process $studioUrl
