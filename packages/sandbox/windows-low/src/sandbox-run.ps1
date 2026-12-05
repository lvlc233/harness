param(
  [Parameter(Mandatory = $true)][ValidateSet('read-only', 'workspace-write')][string]$Access,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Temp,
  [Parameter(Mandatory = $true)][string]$Cwd,
  [Parameter(Mandatory = $true)][string]$EncodedCommand
)
$ErrorActionPreference = 'Stop'

$command = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedCommand))
$prefix = ''

if ($Access -eq 'workspace-write') {
  try {
    New-Item -ItemType Directory -Force -Path $Temp | Out-Null
    & icacls $Root '/setintegritylevel' '(OI)(CI)L' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed for workspace ($LASTEXITCODE)" }
    & icacls $Temp '/setintegritylevel' '(OI)(CI)L' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed for temp ($LASTEXITCODE)" }
  } catch {
    [Console]::Error.WriteLine("windows-sandbox-run: $($_.Exception.Message)")
    exit 127
  }
  $prefix = "set ""TMP=$Temp""`r`nset ""TEMP=$Temp""`r`nset ""TMPDIR=$Temp""`r`n"
} else {
  # read-only 依赖「工作区没有 Low 标签」；已被 workspace-write 打过标签时不能假装只读。
  $acl = (& icacls $Root 2>&1 | Out-String)
  if ($acl -match 'Low Mandatory Level') {
    [Console]::Error.WriteLine('windows-sandbox-run: workspace root already carries a Low integrity label; read-only cannot be enforced')
    exit 127
  }
}

$source = @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class SandboxRunner {
  [StructLayout(LayoutKind.Sequential)]
  public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)]
  public struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attrs, int impersonation, int type, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool ConvertStringSidToSid(string sid, out IntPtr outSid);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessAsUser(IntPtr token, string app, string commandLine, IntPtr processAttrs, IntPtr threadAttrs, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  public static int Run(string command, string cwd, out int stageError) {
    stageError = 0;
    string file = Path.Combine(Path.GetTempPath(), "nh-sandbox-" + Guid.NewGuid().ToString("N") + ".cmd");
    File.WriteAllText(file, "@echo off\r\n" + command + "\r\n");
    try {
      IntPtr token;
      if (!OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0008 | 0x0001, out token)) { stageError = Marshal.GetLastWin32Error(); return -1; }
      IntPtr low;
      if (!DuplicateTokenEx(token, 0x02000000, IntPtr.Zero, 2, 1, out low)) { stageError = Marshal.GetLastWin32Error(); return -2; }
      CloseHandle(token);
      IntPtr sid;
      if (!ConvertStringSidToSid("S-1-16-4096", out sid)) { stageError = Marshal.GetLastWin32Error(); return -3; }
      int sidLen = GetLengthSid(sid);
      int labelSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)) + sidLen;
      IntPtr label = Marshal.AllocHGlobal(labelSize);
      var tml = new TOKEN_MANDATORY_LABEL();
      tml.Label.Sid = sid;
      tml.Label.Attributes = 0x00000020;
      Marshal.StructureToPtr(tml, label, false);
      if (!SetTokenInformation(low, 25, label, labelSize)) { stageError = Marshal.GetLastWin32Error(); return -4; }
      var si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(si);
      si.dwFlags = 0x00000100;
      si.hStdInput = GetStdHandle(-10);
      si.hStdOutput = GetStdHandle(-11);
      si.hStdError = GetStdHandle(-12);
      string commandLine = "cmd.exe /d /s /c \"\"" + file + "\"\"";
      PROCESS_INFORMATION pi;
      if (!CreateProcessAsUser(low, null, commandLine, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, cwd, ref si, out pi)) {
        stageError = Marshal.GetLastWin32Error();
        return -5;
      }
      CloseHandle(low);
      WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
      uint code;
      GetExitCodeProcess(pi.hProcess, out code);
      CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
      return (int)code;
    } finally {
      try { File.Delete(file); } catch {}
    }
  }
}
'@
Add-Type -TypeDefinition $source
$stage = 0
$exit = [SandboxRunner]::Run($prefix + $command, $Cwd, [ref]$stage)
if ($exit -lt 0) {
  [Console]::Error.WriteLine("windows-sandbox-run: low-integrity launch failed at stage $stage")
  exit 127
}
exit $exit
