# 启动 new-harness Web 壳：读本地 key、按需构建 studio、起 host、就绪后打开浏览器。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-web.ps1 [-Port 4173] [-NoBrowser]
#
# 桌面的「启动 New Harness Web」快捷方式就是调这个脚本：默认 4173 端口，起完开浏览器。
param(
  [int]$Port = 4173,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# 端口上是否已经有服务在听。
function Test-Port {
  param([int]$TargetPort)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $client.Connect('127.0.0.1', $TargetPort)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

# API key 只从仓库根的本地 env 文件读（该文件在 .gitignore 里）；进程环境里已有就不覆盖。
if (-not $env:DEEPSEEK_API_KEY) {
  $envFile = Join-Path $root 'env'
  if (Test-Path $envFile) {
    $raw = Get-Content -Path $envFile -Raw
    $match = [regex]::Match($raw, '(?m)^\s*deepseek-api-key\s*=\s*(\S+)\s*$')
    if ($match.Success) { $env:DEEPSEEK_API_KEY = $match.Groups[1].Value }
  }
}
if ($env:DEEPSEEK_API_KEY) {
  Write-Host '[key]   DEEPSEEK_API_KEY 已加载'
} else {
  Write-Warning '没有找到 DEEPSEEK_API_KEY（仓库根 env 文件或环境变量）：页面能打开，但对话会报缺 key'
}

try {
  $url = "http://127.0.0.1:$Port"

  # 已经在跑：不重复起，直接开浏览器。
  if (Test-Port $Port) {
    Write-Host "[skip]  $url 已经有服务在跑，直接打开浏览器"
    if (-not $NoBrowser) { Start-Process $url }
    exit 0
  }

  # 壳产物不存在、或比 studio 与共享运行时源码旧时重新构建（npm run build:studio 会先跑 tsc 再 vite 打包）。
  $distIndex = Join-Path $root 'apps/studio/dist/index.html'
  $needBuild = -not (Test-Path $distIndex)
  if (-not $needBuild) {
    $newestSource = Get-ChildItem -Path (Join-Path $root 'apps/studio/src'), (Join-Path $root 'packages/client-ui/core'), (Join-Path $root 'packages/client-ui/plugin-host') `
      -Recurse -File -Include *.ts,*.tsx,*.css,*.html,*.json -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($newestSource) {
      $needBuild = $newestSource.LastWriteTime -gt (Get-Item $distIndex).LastWriteTime
    }
  }
  if ($needBuild) {
    Write-Host '[build] studio 壳产物缺失或过期，正在构建…'
    & npm run build:studio
    if ($LASTEXITCODE -ne 0) { throw 'studio 构建失败，见上面的 tsc / vite 输出' }
  } else {
    Write-Host '[build] studio 壳产物已是最新，跳过构建'
  }

  # host 只伺服 HARNESS_DIST 指向的壳产物。
  $env:HARNESS_DIST = 'apps/studio/dist'

  # 浏览器在端口就绪后再开，不挡住 host 的前台运行。
  if (-not $NoBrowser) {
    Start-Job -ScriptBlock {
      param([int]$TargetPort, [string]$TargetUrl)
      for ($i = 0; $i -lt 240; $i++) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
          $client.Connect('127.0.0.1', $TargetPort)
          $client.Close()
          Start-Process $TargetUrl
          return
        } catch {
          $client.Close()
        }
        Start-Sleep -Milliseconds 250
      }
    } -ArgumentList $Port, $url | Out-Null
  }

  Write-Host "[serve] $url  （Ctrl+C 停止）"
  & node (Join-Path $root 'node_modules/tsx/dist/cli.mjs') 'apps/web/src/bin.ts' '--port' "$Port"
  if ($LASTEXITCODE -ne 0) { throw "host 退出码 $LASTEXITCODE" }
} catch {
  Write-Host ''
  Write-Host "启动失败：$($_.Exception.Message)" -ForegroundColor Red
  if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
    Read-Host '按回车关闭' | Out-Null
  }
  exit 1
}
