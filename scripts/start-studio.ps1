$ErrorActionPreference = 'Stop'
$repo = 'G:\work\harness'
$studio = 'http://127.0.0.1:4173/'

function Test-Studio {
  try {
    $response = Invoke-WebRequest $studio -UseBasicParsing -TimeoutSec 2
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

if (Test-Studio) {
  Start-Process $studio
  exit 0
}

# 从本地 env 读取 OpenCode Go 配置；不把 key 写进快捷方式或本脚本。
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

$log = Join-Path $repo 'tmp\studio-launch.log'
$errLog = Join-Path $repo 'tmp\studio-launch.err.log'
$tsx = Join-Path $repo 'node_modules\.bin\tsx.cmd'
$tsxArgs = @('scripts/start-current-studio.mts')
Start-Process -FilePath $tsx -ArgumentList $tsxArgs -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errLog

$deadline = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $deadline) {
  if (Test-Studio) {
    Start-Process $studio
    exit 0
  }
  Start-Sleep -Milliseconds 500
}

Add-Type -AssemblyName PresentationFramework
[System.Windows.MessageBox]::Show("Harness Studio 没有在 90 秒内启动。`n日志：$log", 'Harness Studio', 'OK', 'Warning') | Out-Null
