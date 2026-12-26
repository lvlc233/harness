# 从脚本位置确定工作目录，交给正式入口 new-harness up 启动。
param(
  [int]$Port = 4173,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

# up 不读仓库根的 env，脚本将本地密钥传给子进程。
if (-not $env:DEEPSEEK_API_KEY) {
  $envFile = Join-Path $root 'env'
  if (Test-Path -LiteralPath $envFile) {
    $raw = Get-Content -LiteralPath $envFile -Raw
    $match = [regex]::Match($raw, '(?m)^[ \t]*deepseek-api-key[ \t]*=[ \t]*(\S+)[ \t]*\r?$')
    if ($match.Success) { $env:DEEPSEEK_API_KEY = $match.Groups[1].Value }
  }
}
if (-not $env:DEEPSEEK_API_KEY) {
  Write-Warning 'DEEPSEEK_API_KEY is missing. DeepSeek chat requires a key.'
}

$tsx = Join-Path $root 'node_modules/tsx/dist/cli.mjs'
$entry = Join-Path $root 'apps/cli/src/bin.ts'
$browserArg = @()
if ($NoBrowser) { $browserArg = @('--no-browser') }

Write-Host "[up] $root  (port $Port; Ctrl+C to stop)"
& node $tsx $entry up --port "$Port" @browserArg
if ($LASTEXITCODE -ne 0) {
  Write-Host "Launch failed (exit $LASTEXITCODE)."
}
exit $LASTEXITCODE
