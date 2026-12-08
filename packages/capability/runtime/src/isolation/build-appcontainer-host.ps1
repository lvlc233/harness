param(
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Output
)
$ErrorActionPreference = 'Stop'
# 只编译成 exe；加载和运行由 executor 直接 spawn，不再经过 PowerShell。
Add-Type -Path $Source -OutputAssembly $Output -OutputType ConsoleApplication
