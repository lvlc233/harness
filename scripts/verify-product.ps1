<#
.SYNOPSIS
  在临时 home 上把产品路径真跑一遍，断言成功路径与两条失败路径。

.DESCRIPTION
  产品路径：supervisor up（hostd 4375 / candidate 4376 / 控制面 4378，boot
  current release artifact）→ npm run web:serve -- --port 4373（不设 HARNESS_DIST，
  壳从 supervisor state 发现）→ 浏览器打开 4373。

  脚本不点浏览器、不截图、不读写仓库 .harness，也不碰 4173/4175/4178 上的实例。
  端口、目录、超时都在下面常量里；任何等待都有明确超时，超时即 FAIL。

  首个 release artifact 在临时 home 里组装：壳复制仓库已构建的 apps/studio/dist，
  hostd launcher 用仓库里的 tsx 装载 apps/hostd/src/bin.ts。产品没有从源码生成
  首个 artifact 的入口，这一步只是本脚本的校验前置输入。

  临时目录里有一个指向仓库 node_modules 的 junction，清理必须用
  apps/supervisor/src/links.ts 的 removeLinkedTree；递归 Remove-Item 会顺着
  junction 删掉 live 依赖。脚本用仓库已有的 tsx 执行这段内联删除。
#>

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ------------------------------ 常量 ------------------------------

$Repo = Split-Path -Parent $PSScriptRoot
$TmpRoot = Join-Path $Repo 'tmp\verify-product'
$TempHome = Join-Path $TmpRoot 'home'
$EmptyHome = Join-Path $TmpRoot 'empty-home'
$CandidateRoot = Join-Path $TmpRoot 'candidates'
$ReleaseRoot = Join-Path $TempHome 'releases'
$ArtifactDir = Join-Path $ReleaseRoot 'verify-world'
$ArtifactShell = Join-Path $ArtifactDir 'shell'
$ShellSource = Join-Path $Repo 'apps\studio\dist'
$Tsx = Join-Path $Repo 'node_modules\.bin\tsx.cmd'
$NodeModules = Join-Path $Repo 'node_modules'

$HostdPort = 4375
$CandidatePort = 4376
$PreviewPort = 4377
$ControlPort = 4378
$WebPort = 4373

# 壳标记：以 apps/studio/dist/index.html 的实际产物为准。
$ShellMarker = '<div id="root">'
$NoWorldMessage = 'no supervisor world'

$SupervisorTimeoutSec = 90
$WebTimeoutSec = 60
$FailureExitTimeoutSec = 30
$BootstrapTimeoutSec = 90
$StatusTimeoutSec = 15
$RequestTimeoutSec = 5
$TotalBudgetSec = 180

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:StartedAt = Get-Date
$script:Failures = 0
$script:RemovedLogs = $false

$LogFiles = [ordered]@{
  'bootstrap.log' = Join-Path $TmpRoot 'bootstrap.log'
  'bootstrap.err.log' = Join-Path $TmpRoot 'bootstrap.err.log'
  'supervisor.log' = Join-Path $TmpRoot 'supervisor.log'
  'supervisor.err.log' = Join-Path $TmpRoot 'supervisor.err.log'
  'web.log' = Join-Path $TmpRoot 'web.log'
  'web.err.log' = Join-Path $TmpRoot 'web.err.log'
  'web-empty.log' = Join-Path $TmpRoot 'web-empty.log'
  'web-empty.err.log' = Join-Path $TmpRoot 'web-empty.err.log'
}

# ------------------------------ 输出与判定 ------------------------------

function Write-Result {
  <#
    打印一条断言的 PASS/FAIL，并累计失败数。
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Id,
    [Parameter(Mandatory = $true)][string]$Title,
    [Parameter(Mandatory = $true)][bool]$Ok,
    [string]$Detail = ''
  )
  $tag = if ($Ok) { 'PASS' } else { 'FAIL' }
  $line = "[$tag] $Id. $Title"
  if (-not [string]::IsNullOrWhiteSpace($Detail)) { $line += "：$Detail" }
  Write-Host $line
  if (-not $Ok) { $script:Failures++ }
}

function Get-RemainingBudgetSeconds {
  <#
    返回整个脚本剩余预算秒数；已经超时返回 0。
  #>
  $remaining = $TotalBudgetSec - ((Get-Date) - $script:StartedAt).TotalSeconds
  if ($remaining -lt 0) { return 0 }
  return [int][Math]::Floor($remaining)
}

function Get-WaitTimeout {
  <#
    把单次等待裁到总预算内，避免某一次超时把整脚本拖过 3 分钟。
  #>
  param([Parameter(Mandatory = $true)][int]$TimeoutSec)
  $remaining = Get-RemainingBudgetSeconds
  if ($remaining -lt $TimeoutSec) { return $remaining }
  return $TimeoutSec
}

function Get-LogTail {
  <#
    取日志末尾若干行；文件不存在时返回一句说明而不是抛错。
  #>
  param([Parameter(Mandatory = $true)][string]$Path, [int]$Lines = 10)
  if (-not (Test-Path -LiteralPath $Path)) { return "(没有日志：$Path)" }
  try {
    return ((Get-Content -LiteralPath $Path -Tail $Lines -ErrorAction Stop) -join "`n")
  } catch {
    return "(读日志失败：$Path：$($_.Exception.Message))"
  }
}

# ------------------------------ 进程与 HTTP ------------------------------

function Start-LoggedChild {
  <#
    用 cmd.exe 起一个后台进程，stdout/stderr 重定向到日志文件。
    子进程的 HARNESS_HOME 显式指向本次 home；HARNESS_DIST 一律移除，
    防止调用者环境把“从 supervisor state 发现壳”这条路径短路掉。
  #>
  param(
    [Parameter(Mandatory = $true)][string]$CommandLine,
    [Parameter(Mandatory = $true)][string]$WorkHome,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [Parameter(Mandatory = $true)][string]$ErrFile
  )
  $shell = $env:ComSpec
  if ([string]::IsNullOrWhiteSpace($shell)) { $shell = 'cmd.exe' }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $shell
  $psi.Arguments = '/c ' + $CommandLine + ' 1> "' + $OutFile + '" 2> "' + $ErrFile + '"'
  $psi.WorkingDirectory = $Repo
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['HARNESS_HOME'] = $WorkHome
  $psi.EnvironmentVariables.Remove('HARNESS_DIST')
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $psi
  [void]$process.Start()
  return $process
}

function Wait-ProcessExit {
  <#
    等进程退出；超时返回 false，不无限等。
  #>
  param(
    [Parameter(Mandatory = $true)][System.Diagnostics.Process]$Process,
    [Parameter(Mandatory = $true)][int]$TimeoutSec
  )
  $seconds = Get-WaitTimeout $TimeoutSec
  if ($seconds -le 0) { return $Process.HasExited }
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if ($Process.HasExited) { return $true }
    Start-Sleep -Milliseconds 150
  }
  return $Process.HasExited
}

function Stop-ProcessTree {
  <#
    按进程树杀：Windows 上只杀直接子进程会留下 tsx/hostd/npm 的子进程。
    返回进程树是否确实退出。
  #>
  param(
    [Parameter(Mandatory = $true)][System.Diagnostics.Process]$Process,
    [int]$TimeoutSec = 10
  )
  if ($Process.HasExited) { return $true }
  $null = & taskkill.exe /PID $Process.Id /T /F 2>&1
  $stopped = Wait-ProcessExit -Process $Process -TimeoutSec $TimeoutSec
  if (-not $stopped -and -not $Process.HasExited) {
    # taskkill /T 没兜住时再补一次单进程强杀；仍然退出不了就如实返回 false。
    $null = & taskkill.exe /PID $Process.Id /F 2>&1
    $stopped = Wait-ProcessExit -Process $Process -TimeoutSec 5
  }
  return $Process.HasExited
}

function Invoke-Http {
  <#
    发一次 GET；不因 4xx/5xx 抛错，把状态码和错误信息交给调用方判断。
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [int]$TimeoutSec = 5
  )
  try {
    $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec
    return [pscustomobject]@{ Status = [int]$response.StatusCode; Body = [string]$response.Content; Error = $null }
  } catch {
    $httpResponse = $null
    try { $httpResponse = $_.Exception.Response } catch { $httpResponse = $null }
    if ($null -ne $httpResponse) {
      $status = 0
      try { $status = [int]$httpResponse.StatusCode } catch { $status = 0 }
      return [pscustomobject]@{ Status = $status; Body = ''; Error = $_.Exception.Message }
    }
    return [pscustomobject]@{ Status = 0; Body = ''; Error = $_.Exception.Message }
  }
}

function Wait-HttpOk {
  <#
    轮询地址直到 status 200 且满足判据；进程提前退出或超时都返回失败。
  #>
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [scriptblock]$Accept = $null,
    [Parameter(Mandatory = $true)][int]$TimeoutSec,
    [System.Diagnostics.Process]$Process = $null
  )
  $seconds = Get-WaitTimeout $TimeoutSec
  $deadline = (Get-Date).AddSeconds([Math]::Max(0, $seconds))
  $last = $null
  while ((Get-Date) -lt $deadline) {
    if ($null -ne $Process -and $Process.HasExited) {
      return [pscustomobject]@{ Ok = $false; Response = $last; ProcessExited = $true }
    }
    # 单次请求也裁到剩余预算内：否则“等 1 秒”可能被一次 2 秒的请求拖过去。
    $remainingMs = ($deadline - (Get-Date)).TotalMilliseconds
    $requestSeconds = [int][Math]::Max(1, [Math]::Min(2, [Math]::Ceiling($remainingMs / 1000)))
    $last = Invoke-Http -Url $Url -TimeoutSec $requestSeconds
    if ($last.Status -eq 200) {
      if ($null -eq $Accept -or (& $Accept $last)) {
        return [pscustomobject]@{ Ok = $true; Response = $last; ProcessExited = $false }
      }
    }
    Start-Sleep -Milliseconds 250
  }
  return [pscustomobject]@{ Ok = $false; Response = $last; ProcessExited = ($null -ne $Process -and $Process.HasExited) }
}

function Test-PortListening {
  <#
    loopback 端口是否有监听；连不上就当作没有。
  #>
  param([Parameter(Mandatory = $true)][int]$Port)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $connect = $client.ConnectAsync('127.0.0.1', $Port)
    if (-not $connect.Wait(300)) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Get-OccupiedPorts {
  <#
    返回给定端口里已经有监听的那几个，供预检使用。
  #>
  param([Parameter(Mandatory = $true)][int[]]$Ports)
  $occupied = @()
  foreach ($port in $Ports) {
    if (Test-PortListening -Port $port) { $occupied += $port }
  }
  return $occupied
}

# ------------------------------ 清理 ------------------------------

function Remove-LinkedPaths {
  <#
    调仓库已有 tsx，内联 import removeLinkedTree 删除给定路径。
    不另写删除逻辑：junction 只删链接本身，目标（live node_modules）不动。
    返回退出码与输出，由调用方判定。
  #>
  param([Parameter(Mandatory = $true)][string[]]$Paths)
  if ($Paths.Count -eq 0) { return [pscustomobject]@{ ExitCode = 0; Output = 'nothing to remove' } }
  $payload = ConvertTo-Json -InputObject @($Paths) -Compress
  $code = "import { removeLinkedTree } from './apps/supervisor/src/links.ts'; void (async () => { const paths = JSON.parse(process.env.VERIFY_PRODUCT_PATHS); for (const path of paths) { await removeLinkedTree(path); console.log('removed ' + path) } })().catch((error) => { console.error(error); process.exitCode = 1 })"
  $previous = $env:VERIFY_PRODUCT_PATHS
  $env:VERIFY_PRODUCT_PATHS = $payload
  $exitCode = 1
  $output = @()
  try {
    Push-Location -LiteralPath $Repo
    try {
      $output = & $Tsx -e $code 2>&1
      $exitCode = $LASTEXITCODE
    } finally {
      Pop-Location
    }
  } finally {
    if ($null -eq $previous) {
      Remove-Item Env:VERIFY_PRODUCT_PATHS -ErrorAction SilentlyContinue
    } else {
      $env:VERIFY_PRODUCT_PATHS = $previous
    }
  }
  $text = (($output | ForEach-Object { [string]$_ }) -join "`n").Trim()
  return [pscustomobject]@{ ExitCode = $exitCode; Output = $text }
}

function Write-LogPaths {
  <#
    失败时把保留下来的日志路径逐条打印出来。
  #>
  Write-Host ''
  Write-Host '===== 保留的日志 ====='
  foreach ($entry in $LogFiles.GetEnumerator()) {
    if (Test-Path -LiteralPath $entry.Value) {
      Write-Host "  $($entry.Value)"
    }
  }
  Write-Host "日志目录：$TmpRoot"
}

# ------------------------------ 前置输入 ------------------------------

function New-ReleaseArtifact {
  <#
    在临时 home 的 release 根里组装一份可 boot 的 artifact：
    壳 = 仓库已构建的 studio dist；hostd = 用仓库 tsx 装载仓库 hostd 源码的 launcher；
    node_modules = 指向仓库 node_modules 的 junction（和真实 artifact 的解析层同形）。
  #>
  $indexPath = Join-Path $ShellSource 'index.html'
  if (-not (Test-Path -LiteralPath $indexPath)) {
    throw "壳产物缺失：$indexPath；先 npm run build:studio 生成 Studio 壳"
  }
  $indexHtml = Get-Content -LiteralPath $indexPath -Raw
  if ($indexHtml -notmatch [regex]::Escape($ShellMarker)) {
    throw "壳产物 $indexPath 里没有标记 $ShellMarker；以实际产物为准修正脚本常量"
  }

  New-Item -ItemType Directory -Path $ArtifactDir -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $ArtifactDir 'hostd') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $ArtifactDir 'schema') -Force | Out-Null
  New-Item -ItemType Directory -Path $ArtifactShell -Force | Out-Null
  Copy-Item -Path (Join-Path $ShellSource '*') -Destination $ArtifactShell -Recurse -Force

  $schema = '{ "schemaVersion": "studio-b" }' + "`n"
  [System.IO.File]::WriteAllText((Join-Path $ArtifactDir 'schema\schema.json'), $schema, $Utf8NoBom)

  $repoJson = ConvertTo-Json -InputObject $Repo -Compress
  $launcher = @"
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const artifactRoot = join(here, '..')
const repo = $repoJson
const child = spawn(process.execPath, [
  join(artifactRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  join(repo, 'apps', 'hostd', 'src', 'bin.ts'),
  ...process.argv.slice(2),
], { cwd: repo, stdio: 'inherit', env: process.env })
child.on('exit', (code, signal) => process.exit(code ?? (signal === null ? 1 : 0)))
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { child.kill(sig) })
"@
  [System.IO.File]::WriteAllText((Join-Path $ArtifactDir 'hostd\server.mjs'), $launcher, $Utf8NoBom)

  $nodeVersion = (& node --version).Trim()
  $tsxPackage = Get-Content -LiteralPath (Join-Path $NodeModules 'tsx\package.json') -Raw | ConvertFrom-Json
  $manifest = [ordered]@{
    name = 'verify-world'
    hostd = 'hostd'
    hostdEntry = 'server.mjs'
    shell = 'shell'
    schema = 'schema'
    bundle = @()
    entry = 'index.html'
    buildRuntime = [ordered]@{
      node = $nodeVersion
      tsx = [string]$tsxPackage.version
      hash = 'verify-product'
    }
  }
  $manifestJson = ($manifest | ConvertTo-Json -Depth 5) + "`n"
  [System.IO.File]::WriteAllText((Join-Path $ArtifactDir 'release.json'), $manifestJson, $Utf8NoBom)

  # artifact 的解析层：launcher 从这里找 tsx；真实 artifact 也是 node_modules 链接层。
  $artifactModules = Join-Path $ArtifactDir 'node_modules'
  New-Item -ItemType Junction -Path $artifactModules -Target $NodeModules | Out-Null
}

# ------------------------------ 主流程 ------------------------------

Write-Host ''
Write-Host '===== verify-product：临时 home 上的产品路径验收 ====='
Write-Host "仓库：$Repo"
Write-Host "临时 home：$TempHome"
Write-Host "端口：hostd $HostdPort / candidate $CandidatePort / preview $PreviewPort / control $ControlPort / web $WebPort"
Write-Host ''

# 预检：tsx、node_modules、壳产物必须先存在；本脚本自己的端口必须空闲。
$preflightErrors = @()
if (-not (Test-Path -LiteralPath $Tsx)) { $preflightErrors += "缺少 tsx：$Tsx" }
if (-not (Test-Path -LiteralPath $NodeModules)) { $preflightErrors += "缺少 node_modules：$NodeModules" }
if (-not (Test-Path -LiteralPath (Join-Path $ShellSource 'index.html'))) {
  $preflightErrors += "缺少壳产物：$ShellSource\index.html（先 npm run build:studio）"
} else {
  $shellIndexText = Get-Content -LiteralPath (Join-Path $ShellSource 'index.html') -Raw
  if ($shellIndexText -notmatch [regex]::Escape($ShellMarker)) {
    $preflightErrors += "壳产物里没有标记 $ShellMarker"
  }
}
$occupied = Get-OccupiedPorts -Ports @($WebPort, $HostdPort, $CandidatePort, $PreviewPort, $ControlPort)
if ($occupied.Count -gt 0) {
  $preflightErrors += "端口已被占用：$($occupied -join ', ')（脚本不杀未知进程，请先清理）"
}
if ($preflightErrors.Count -gt 0) {
  foreach ($reason in $preflightErrors) { Write-Host "[FAIL] 预检：$reason" }
  Write-Host "[FAIL] 8. 退出码 1（预检未通过，未执行断言）"
  exit 1
}

# 清掉上次运行可能留下的临时目录（同样必须走 removeLinkedTree）。
if (Test-Path -LiteralPath $TmpRoot) {
  $stale = Remove-LinkedPaths -Paths @($TmpRoot)
  if ($stale.ExitCode -ne 0 -or (Test-Path -LiteralPath $TmpRoot)) {
    Write-Host "[FAIL] 预检：无法清理上次残留 $TmpRoot（退出码 $($stale.ExitCode)）：$($stale.Output)"
    Write-Host "[FAIL] 8. 退出码 1"
    exit 1
  }
}
New-Item -ItemType Directory -Path $TmpRoot -Force | Out-Null
New-Item -ItemType Directory -Path $TempHome -Force | Out-Null
New-Item -ItemType Directory -Path $CandidateRoot -Force | Out-Null
New-Item -ItemType Directory -Path $EmptyHome -Force | Out-Null

$supervisor = $null
$web = $null
$keepLogs = $false

try {
  # -------- 断言 4：失败路径 A（不依赖 supervisor） --------
  # 先跑这条，此时 4373 还是空的，“没在 4373 上起服务”没有歧义。
  $emptyHomeOut = $LogFiles['web-empty.log']
  $emptyHomeErr = $LogFiles['web-empty.err.log']
  $emptyWeb = $null
  try {
    $emptyWeb = Start-LoggedChild -CommandLine "npm.cmd run web:serve -- --port $WebPort" -WorkHome $EmptyHome -OutFile $emptyHomeOut -ErrFile $emptyHomeErr
    $exited = Wait-ProcessExit -Process $emptyWeb -TimeoutSec $FailureExitTimeoutSec
    if (-not $exited) {
      $null = Stop-ProcessTree -Process $emptyWeb -TimeoutSec 5
      Write-Result -Id '4' -Title '失败路径 A：无 supervisor state 时 web:serve 非零退出' -Ok $false -Detail "$FailureExitTimeoutSec 秒内没有退出（疑似挂住）"
    } else {
      $exitCode = $emptyWeb.ExitCode
      $stderrText = ''
      if (Test-Path -LiteralPath $emptyHomeErr) { $stderrText = Get-Content -LiteralPath $emptyHomeErr -Raw }
      $messageOk = $stderrText -match [regex]::Escape($NoWorldMessage)
      $portOk = -not (Test-PortListening -Port $WebPort)
      $ok = ($exitCode -ne 0) -and $messageOk -and $portOk
      Write-Result -Id '4' -Title '失败路径 A：无 supervisor state 时 web:serve 非零退出' -Ok $ok -Detail "退出码 $exitCode；stderr 含 [$NoWorldMessage]=$messageOk；$WebPort 未监听=$portOk"
      if (-not $ok) { Write-Host (Get-LogTail -Path $emptyHomeErr -Lines 8) }
    }
  } catch {
    Write-Result -Id '4' -Title '失败路径 A：无 supervisor state 时 web:serve 非零退出' -Ok $false -Detail $_.Exception.Message
  } finally {
    if ($null -ne $emptyWeb -and -not $emptyWeb.HasExited) { $null = Stop-ProcessTree -Process $emptyWeb -TimeoutSec 5 }
    if ($null -ne $emptyWeb) { $emptyWeb.Dispose() }
  }

  # -------- 准备：组装 artifact 并 bootstrap 临时 home --------
  $setupError = $null
  try {
    New-ReleaseArtifact
    $bootstrapCommand = 'node_modules\.bin\tsx.cmd apps/supervisor/src/bin.ts bootstrap --home "' + $TempHome + '" --from "' + $ArtifactDir + '" --release-root "' + $ReleaseRoot + '"'
    $bootstrap = Start-LoggedChild -CommandLine $bootstrapCommand -WorkHome $TempHome -OutFile $LogFiles['bootstrap.log'] -ErrFile $LogFiles['bootstrap.err.log']
    try {
      $bootstrapExited = Wait-ProcessExit -Process $bootstrap -TimeoutSec $BootstrapTimeoutSec
      if (-not $bootstrapExited) {
        $null = Stop-ProcessTree -Process $bootstrap -TimeoutSec 5
        throw "bootstrap 在 $BootstrapTimeoutSec 秒内没有退出"
      }
      if ($bootstrap.ExitCode -ne 0) {
        throw "bootstrap 退出码 $($bootstrap.ExitCode)：$(Get-LogTail -Path $LogFiles['bootstrap.log'] -Lines 6)"
      }
    } finally {
      if (-not $bootstrap.HasExited) { $null = Stop-ProcessTree -Process $bootstrap -TimeoutSec 5 }
      $bootstrap.Dispose()
    }
  } catch {
    $setupError = $_.Exception.Message
  }

  if ($null -ne $setupError) {
    Write-Result -Id '1' -Title 'supervisor up：控制面 4378 就绪' -Ok $false -Detail "准备 release artifact / bootstrap 失败：$setupError"
    Write-Result -Id '2' -Title 'web:serve：4373 返回 200 且命中壳标记' -Ok $false -Detail '前置步骤失败，未启动 web'
    Write-Result -Id '3' -Title '/api/status：200、accepting=true、home 在临时 home' -Ok $false -Detail '前置步骤失败，未启动 web'
    Write-Result -Id '5' -Title '失败路径 B：杀 supervisor 进程树后 /api/status 返回 503' -Ok $false -Detail '前置步骤失败，未启动 supervisor'
  } else {
    # -------- 断言 1：supervisor up，控制面 4378 就绪 --------
    $supervisorCommand = 'node_modules\.bin\tsx.cmd apps/supervisor/src/bin.ts up --repo "' + $Repo + '" --port ' + $HostdPort + ' --candidate-port ' + $CandidatePort + ' --preview-port ' + $PreviewPort + ' --control-port ' + $ControlPort
    $supervisor = Start-LoggedChild -CommandLine $supervisorCommand -WorkHome $TempHome -OutFile $LogFiles['supervisor.log'] -ErrFile $LogFiles['supervisor.err.log']
    $controlUrl = "http://127.0.0.1:$ControlPort/status"
    $waitStarted = Get-Date
    $controlWait = Wait-HttpOk -Url $controlUrl -TimeoutSec $SupervisorTimeoutSec -Process $supervisor
    $controlSeconds = [Math]::Round(((Get-Date) - $waitStarted).TotalSeconds, 1)
    if ($controlWait.Ok) {
      Write-Result -Id '1' -Title 'supervisor up：控制面 4378 就绪' -Ok $true -Detail "boot 用时 ${controlSeconds}s；hostd $HostdPort 监听=$(Test-PortListening -Port $HostdPort)"
    } else {
      $reason = if ($controlWait.ProcessExited) { "supervisor 提前退出" } else { "$SupervisorTimeoutSec 秒内控制面未就绪" }
      Write-Result -Id '1' -Title 'supervisor up：控制面 4378 就绪' -Ok $false -Detail "$reason；$(Get-LogTail -Path $LogFiles['supervisor.err.log'] -Lines 6)"
    }

    if (-not $controlWait.Ok) {
      Write-Result -Id '2' -Title 'web:serve：4373 返回 200 且命中壳标记' -Ok $false -Detail 'supervisor 未就绪，未启动 web'
      Write-Result -Id '3' -Title '/api/status：200、accepting=true、home 在临时 home' -Ok $false -Detail 'supervisor 未就绪，未启动 web'
      Write-Result -Id '5' -Title '失败路径 B：杀 supervisor 进程树后 /api/status 返回 503' -Ok $false -Detail 'supervisor 未就绪，无法验证'
    } else {
      # -------- 断言 2：web:serve 从 supervisor state 发现壳 --------
      $webCommand = "npm.cmd run web:serve -- --port $WebPort"
      $web = Start-LoggedChild -CommandLine $webCommand -WorkHome $TempHome -OutFile $LogFiles['web.log'] -ErrFile $LogFiles['web.err.log']
      $webUrl = "http://127.0.0.1:$WebPort/"
      $acceptShell = { param($response) $response.Body -match [regex]::Escape($ShellMarker) }
      $webWaitStarted = Get-Date
      $webWait = Wait-HttpOk -Url $webUrl -TimeoutSec $WebTimeoutSec -Process $web -Accept $acceptShell
      $webSeconds = [Math]::Round(((Get-Date) - $webWaitStarted).TotalSeconds, 1)
      if ($webWait.Ok) {
        $markerOk = $webWait.Response.Body -match [regex]::Escape($ShellMarker)
        Write-Result -Id '2' -Title 'web:serve：4373 返回 200 且命中壳标记' -Ok $markerOk -Detail "HTTP 200，用时 ${webSeconds}s，HTML 含 $ShellMarker=$markerOk"
      } else {
        $reason = if ($webWait.ProcessExited) { 'web 进程提前退出' } else { "$WebTimeoutSec 秒内 4373 未返回 200" }
        Write-Result -Id '2' -Title 'web:serve：4373 返回 200 且命中壳标记' -Ok $false -Detail "$reason；$(Get-LogTail -Path $LogFiles['web.err.log'] -Lines 6)"
      }

      # -------- 断言 3：/api/status 200、accepting=true、home 在临时 home --------
      if (-not $webWait.Ok) {
        Write-Result -Id '3' -Title '/api/status：200、accepting=true、home 在临时 home' -Ok $false -Detail 'web 未就绪，无法请求 /api/status'
      } else {
        $statusResponse = Invoke-Http -Url "http://127.0.0.1:$WebPort/api/status" -TimeoutSec $RequestTimeoutSec
        $statusDetail = "HTTP $($statusResponse.Status)"
        $statusOk = $false
        if ($statusResponse.Status -eq 200) {
          try {
            $statusBody = $statusResponse.Body | ConvertFrom-Json
            $accepting = $statusBody.accepting
            $reportedHome = [string]$statusBody.home
            $expectedHome = [System.IO.Path]::GetFullPath($TempHome)
            $actualHome = ''
            try { $actualHome = [System.IO.Path]::GetFullPath($reportedHome) } catch { $actualHome = $reportedHome }
            $homeOk = ($actualHome -ieq $expectedHome)
            $repoHome = [System.IO.Path]::GetFullPath((Join-Path $Repo '.harness'))
            $notRepoHome = -not ($actualHome -ieq $repoHome)
            $acceptingOk = ($accepting -eq $true)
            $statusOk = $acceptingOk -and $homeOk -and $notRepoHome
            $statusDetail = "HTTP 200；accepting=$accepting；home=$reportedHome（在临时 home=$homeOk，不是 .harness=$notRepoHome）"
          } catch {
            $statusDetail = "HTTP 200 但响应不是可解析 JSON：$($_.Exception.Message)"
          }
        } else {
          $statusDetail = "HTTP $($statusResponse.Status)；$(Get-LogTail -Path $LogFiles['web.err.log'] -Lines 4)"
        }
        Write-Result -Id '3' -Title '/api/status：200、accepting=true、home 在临时 home' -Ok $statusOk -Detail $statusDetail
      }

      # -------- 断言 5：失败路径 B：杀 supervisor 进程树后 /api/status 返回 503 --------
      $killOk = Stop-ProcessTree -Process $supervisor -TimeoutSec 10
      $hostdGone = $false
      if ($killOk) {
        $hostdDeadline = (Get-Date).AddSeconds([Math]::Max(0, (Get-WaitTimeout 10)))
        while ((Get-Date) -lt $hostdDeadline) {
          if (-not (Test-PortListening -Port $HostdPort)) { $hostdGone = $true; break }
          Start-Sleep -Milliseconds 150
        }
        $hostdGone = -not (Test-PortListening -Port $HostdPort)
      }
      if (-not $killOk -or -not $hostdGone) {
        Write-Result -Id '5' -Title '失败路径 B：杀 supervisor 进程树后 /api/status 返回 503' -Ok $false -Detail "taskkill /T /F 后进程树未退出（进程退出=$killOk，hostd 端口释放=$hostdGone）"
      } elseif (-not $webWait.Ok) {
        Write-Result -Id '5' -Title '失败路径 B：杀 supervisor 进程树后 /api/status 返回 503' -Ok $false -Detail 'web 未就绪，无法请求 /api/status'
      } else {
        $statusDeadline = (Get-Date).AddSeconds([Math]::Max(0, (Get-WaitTimeout $StatusTimeoutSec)))
        $lastStatus = 0
        $lastError = ''
        $returned503 = $false
        while ((Get-Date) -lt $statusDeadline) {
          $probe = Invoke-Http -Url "http://127.0.0.1:$WebPort/api/status" -TimeoutSec $RequestTimeoutSec
          $lastStatus = $probe.Status
          $lastError = $probe.Error
          if ($probe.Status -eq 503) { $returned503 = $true; break }
          Start-Sleep -Milliseconds 250
        }
        $detail = if ($returned503) { "HTTP 503（taskkill /T /F 后 hostd $HostdPort 已消失）" } else { "HTTP $lastStatus（期望 503），错误：$lastError" }
        Write-Result -Id '5' -Title '失败路径 B：杀 supervisor 进程树后 /api/status 返回 503' -Ok $returned503 -Detail $detail
      }
    }
  }
} catch {
  # 预期内的失败都在上面转成了 FAIL；走到这里说明脚本自身出了未预期错误，
  # 同样记为失败，不能让异常绕开清理和退出码。
  Write-Host "[FAIL] 未预期错误：$($_.Exception.Message)"
  $script:Failures++
} finally {
  # -------- 断言 6：清理 --------
  # 先杀 web 与 supervisor 进程树，再按是否已有失败决定是保留还是删除日志。
  $webStopped = $true
  $supervisorStopped = $true
  if ($null -ne $web -and -not $web.HasExited) { $webStopped = Stop-ProcessTree -Process $web -TimeoutSec 10 }
  if ($null -ne $supervisor -and -not $supervisor.HasExited) { $supervisorStopped = Stop-ProcessTree -Process $supervisor -TimeoutSec 10 }
  if ($null -ne $web) {
    if (-not $web.HasExited) { $webStopped = $false }
    $web.Dispose()
  }
  if ($null -ne $supervisor) {
    if (-not $supervisor.HasExited) { $supervisorStopped = $false }
    $supervisor.Dispose()
  }

  # 失败（含已经超时）就保留日志；成功路径连日志一起删掉。
  $elapsedBeforeCleanup = ((Get-Date) - $script:StartedAt).TotalSeconds
  $keepLogs = ($script:Failures -gt 0) -or ($elapsedBeforeCleanup -gt $TotalBudgetSec)
  $removeTargets = if ($keepLogs) { @($TempHome, $CandidateRoot, $EmptyHome) } else { @($TmpRoot) }
  $removeResult = $null
  $removeError = ''
  try {
    $removeResult = Remove-LinkedPaths -Paths $removeTargets
  } catch {
    $removeError = $_.Exception.Message
  }

  $removeOk = ($null -ne $removeResult -and $removeResult.ExitCode -eq 0)
  $homeGone = -not (Test-Path -LiteralPath $TempHome)
  $candidateGone = -not (Test-Path -LiteralPath $CandidateRoot)
  $emptyGone = -not (Test-Path -LiteralPath $EmptyHome)
  $tmpGone = -not (Test-Path -LiteralPath $TmpRoot)

  $leftPorts = Get-OccupiedPorts -Ports @($WebPort, $HostdPort, $CandidatePort, $ControlPort)
  $cleanupOk = $removeOk -and $homeGone -and $candidateGone -and $emptyGone -and $webStopped -and $supervisorStopped -and ($leftPorts.Count -eq 0)
  if (-not $keepLogs) { $cleanupOk = $cleanupOk -and $tmpGone }

  $removeExitText = if ($null -ne $removeResult) { [string]$removeResult.ExitCode } else { 'N/A' }
  $leftPortText = if ($leftPorts.Count -eq 0) { '无' } else { $leftPorts -join ', ' }
  $cleanupDetail = "进程退出（web=$webStopped，supervisor=$supervisorStopped）；removeLinkedTree 退出码 $removeExitText；临时 home 删除=$homeGone；候选目录删除=$candidateGone；残留端口=$leftPortText"
  if (-not [string]::IsNullOrWhiteSpace($removeError)) { $cleanupDetail += "；删除异常：$removeError" }
  if ($null -ne $removeResult -and -not $removeOk) { $cleanupDetail += "；删除输出：$($removeResult.Output)" }
  if (-not $keepLogs) { $cleanupDetail += "；临时目录删除=$tmpGone" }
  Write-Result -Id '6' -Title '清理：进程退出、临时目录用 removeLinkedTree 删除' -Ok $cleanupOk -Detail $cleanupDetail
}

# -------- 断言 7：总时长与日志处理 --------
$elapsedSeconds = [Math]::Round(((Get-Date) - $script:StartedAt).TotalSeconds, 1)
# 清理之后：成功路径把整个临时目录（含日志）删掉；失败路径保留日志并打印路径。
$logsRemain = @($LogFiles.Values | Where-Object { Test-Path -LiteralPath $_ })
$logOk = $false
if ($keepLogs) {
  $logOk = $logsRemain.Count -gt 0
  Write-LogPaths
  if (-not $logOk) { Write-Host '  （没有任何 .log 产生）' }
} else {
  $logOk = -not (Test-Path -LiteralPath $TmpRoot)
  if (-not $logOk) {
    foreach ($path in $logsRemain) { Write-Host "  （成功路径未删除日志：$path）" }
  }
}
$durationOk = $elapsedSeconds -le $TotalBudgetSec
Write-Result -Id '7' -Title "时长 ≤${TotalBudgetSec}s，失败保留日志/成功删除日志" -Ok ($durationOk -and $logOk) -Detail "用时 ${elapsedSeconds}s；$(if ($keepLogs) { "失败保留日志（$($logsRemain.Count) 个）" } else { "成功删除日志=$logOk" })"

# -------- 断言 8：退出码 --------
$exitCode = 0
if ($script:Failures -gt 0) { $exitCode = 1 }
$summary = if ($exitCode -eq 0) { '全部断言通过' } else { "$($script:Failures) 条断言失败" }
Write-Result -Id '8' -Title '退出码' -Ok ($exitCode -eq 0) -Detail "$summary，退出码 $exitCode，总用时 ${elapsedSeconds}s"
exit $exitCode
