// Windows AppContainer 启动器：把 capability handler 放进 AppContainer 里跑。
//
// 只做两件事：
//   --ensure-profile <name>          建/取 AppContainer profile，向 stdout 打印 package SID
//   --run <sid> <cwd> <exe> [args...] 建带 KILL_ON_JOB_CLOSE 的 Job Object，在 AppContainer
//                                    里 CreateProcess 并等待，退出码原样返回
//
// AppContainer 没有 internetClient capability，出站网络（含 loopback）被系统挡住；
// 文件访问按 package SID 的 ACL 判定，未授权的路径一律拒绝。Job Object 保证
// 启动器被 kill 时子进程一起死，超时不会留下孤儿。
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace NewHarness.CapabilityIsolation
{
    public static class Program
    {
        public static int Main(string[] args)
        {
            try
            {
                if (args.Length == 2 && args[0] == "--ensure-profile")
                {
                    Console.Out.WriteLine(AppContainerProfile.Ensure(args[1]));
                    return 0;
                }
                if (args.Length >= 4 && args[0] == "--run")
                {
                    var argv = new string[args.Length - 3];
                    Array.Copy(args, 3, argv, 0, argv.Length);
                    return AppContainerProcess.Run(args[1], args[2], argv);
                }
                Console.Error.WriteLine("usage: --ensure-profile <name> | --run <sid> <cwd> <exe> [args...]");
                return 64;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.Message);
                return 70;
            }
        }
    }

    internal static class AppContainerProfile
    {
        public static string Ensure(string name)
        {
            IntPtr sid;
            int hr = Native.CreateAppContainerProfile(name, name, "New Harness capability handler isolation", IntPtr.Zero, 0, out sid);
            if (hr != 0)
            {
                // 已存在时 Create 返回 ERROR_ALREADY_EXISTS，改成按名字取 SID。
                hr = Native.DeriveAppContainerSidFromAppContainerName(name, out sid);
                if (hr != 0)
                {
                    throw new InvalidOperationException(
                        "AppContainer is unavailable (HRESULT 0x" + hr.ToString("X8") + "); capability handlers require Windows AppContainer support.");
                }
            }
            IntPtr text;
            if (!Native.ConvertSidToStringSid(sid, out text))
            {
                throw new InvalidOperationException("cannot format the AppContainer SID (Win32 " + Marshal.GetLastWin32Error() + ")");
            }
            try
            {
                return Marshal.PtrToStringUni(text);
            }
            finally
            {
                Native.LocalFree(text);
            }
        }
    }

    internal static class AppContainerProcess
    {
        public static int Run(string sidText, string cwd, string[] argv)
        {
            IntPtr sid;
            if (!Native.ConvertStringSidToSid(sidText, out sid))
            {
                throw new InvalidOperationException("invalid AppContainer SID (Win32 " + Marshal.GetLastWin32Error() + ")");
            }

            var capabilities = new Native.SECURITY_CAPABILITIES
            {
                AppContainerSid = sid,
                Capabilities = IntPtr.Zero,
                CapabilityCount = 0,
                Reserved = 0,
            };

            IntPtr attributeSize = IntPtr.Zero;
            Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeSize);
            IntPtr attributeList = Marshal.AllocHGlobal(attributeSize);
            IntPtr job = IntPtr.Zero;
            IntPtr processHandle = IntPtr.Zero;
            IntPtr threadHandle = IntPtr.Zero;
            try
            {
                if (!Native.InitializeProcThreadAttributeList(attributeList, 1, 0, ref attributeSize))
                {
                    throw new InvalidOperationException("cannot initialize process attributes (Win32 " + Marshal.GetLastWin32Error() + ")");
                }
                if (!Native.UpdateProcThreadAttribute(
                    attributeList,
                    0,
                    Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                    ref capabilities,
                    (IntPtr)Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    throw new InvalidOperationException("cannot attach the AppContainer SID (Win32 " + Marshal.GetLastWin32Error() + ")");
                }

                job = Native.CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero)
                {
                    throw new InvalidOperationException("cannot create the isolation job (Win32 " + Marshal.GetLastWin32Error() + ")");
                }
                var limits = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                limits.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if (!Native.SetInformationJobObject(
                    job,
                    Native.JobObjectExtendedLimitInformation,
                    ref limits,
                    (uint)Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                {
                    throw new InvalidOperationException("cannot configure the isolation job (Win32 " + Marshal.GetLastWin32Error() + ")");
                }

                var startup = new Native.STARTUPINFOEX();
                startup.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
                startup.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
                startup.StartupInfo.hStdInput = Native.GetStdHandle(Native.STD_INPUT_HANDLE);
                startup.StartupInfo.hStdOutput = Native.GetStdHandle(Native.STD_OUTPUT_HANDLE);
                startup.StartupInfo.hStdError = Native.GetStdHandle(Native.STD_ERROR_HANDLE);
                startup.lpAttributeList = attributeList;

                Native.PROCESS_INFORMATION information;
                string commandLine = Native.BuildCommandLine(argv);
                if (!Native.CreateProcess(
                    null,
                    commandLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    true,
                    Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_SUSPENDED,
                    IntPtr.Zero,
                    cwd,
                    ref startup,
                    out information))
                {
                    throw new InvalidOperationException("cannot start the handler inside AppContainer (Win32 " + Marshal.GetLastWin32Error() + ")");
                }
                processHandle = information.hProcess;
                threadHandle = information.hThread;

                if (!Native.AssignProcessToJobObject(job, processHandle))
                {
                    throw new InvalidOperationException("cannot attach the handler to its job (Win32 " + Marshal.GetLastWin32Error() + ")");
                }
                Native.ResumeThread(threadHandle);
                Native.WaitForSingleObject(processHandle, Native.INFINITE);
                uint exitCode;
                Native.GetExitCodeProcess(processHandle, out exitCode);
                return unchecked((int)exitCode);
            }
            finally
            {
                if (processHandle != IntPtr.Zero) Native.CloseHandle(processHandle);
                if (threadHandle != IntPtr.Zero) Native.CloseHandle(threadHandle);
                if (job != IntPtr.Zero) Native.CloseHandle(job);
                Native.DeleteProcThreadAttributeList(attributeList);
                Marshal.FreeHGlobal(attributeList);
            }
        }
    }

    internal static class Native
    {
        public const int STD_INPUT_HANDLE = -10;
        public const int STD_OUTPUT_HANDLE = -11;
        public const int STD_ERROR_HANDLE = -12;
        public const int STARTF_USESTDHANDLES = 0x00000100;
        public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint INFINITE = 0xFFFFFFFF;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        public const int JobObjectExtendedLimitInformation = 9;
        public static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = (IntPtr)0x00020009;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int CreateAppContainerProfile(
            string name, string displayName, string description, IntPtr capabilities, uint capabilityCount, out IntPtr sid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr text);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ConvertStringSidToSid(string text, out IntPtr sid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr LocalFree(IntPtr memory);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateProcThreadAttribute(
            IntPtr list, uint flags, IntPtr attribute, ref SECURITY_CAPABILITIES value, IntPtr size, IntPtr previous, IntPtr returnedSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern void DeleteProcThreadAttributeList(IntPtr list);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateJobObject(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(
            IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcess(
            string application, string commandLine, IntPtr processAttributes, IntPtr threadAttributes,
            bool inheritHandles, uint flags, IntPtr environment, string currentDirectory,
            ref STARTUPINFOEX startup, out PROCESS_INFORMATION information);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetStdHandle(int which);

        /** 按 CommandLineToArgvW 的规则拼一条命令行，argv 原样传给子进程。 */
        public static string BuildCommandLine(string[] argv)
        {
            var builder = new StringBuilder();
            for (int index = 0; index < argv.Length; index++)
            {
                if (index > 0) builder.Append(' ');
                builder.Append(Quote(argv[index]));
            }
            return builder.ToString();
        }

        private static string Quote(string argument)
        {
            if (argument.Length > 0 && argument.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0)
            {
                return argument;
            }
            var builder = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char character in argument)
            {
                if (character == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (character == '"')
                {
                    builder.Append('\\', backslashes * 2 + 1);
                    builder.Append('"');
                }
                else
                {
                    builder.Append('\\', backslashes);
                    builder.Append(character);
                }
                backslashes = 0;
            }
            builder.Append('\\', backslashes * 2);
            builder.Append('"');
            return builder.ToString();
        }
    }
}
