using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

public static class SuperPwshJobOwner
{
    private const uint ProcessWaitAccess = 0x00101000; // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    private const uint WaitTimeout = 258;
    private const uint Infinite = 0xffffffff;
    private const uint AlreadyExists = 183;
    private const uint KillOnJobClose = 0x2000;
    private const uint UseStdHandles = 0x100;
    private const uint ProcessFlags = 0x08080400; // CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT
    private const int HandleListAttribute = 0x00020002;

    public static int Main(string[] args)
    {
        if (args.Length == 3 && args[0] == "--retire-legacy")
            return RetireLegacy(args[1], args[2]);
        Console.Error.WriteLine("SUPERPWSH_OWNER_STAGE helper-entry");
        uint parentId;
        if (args.Length < 2 || args.Length > 3 ||
            !UInt32.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out parentId) || parentId == 0 ||
            !Regex.IsMatch(args[1], @"\A(?:none|[a-f0-9]{64})\z") ||
            (args.Length == 3 && !Regex.IsMatch(args[2], @"\A[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\z")))
        {
            Console.Error.WriteLine("Invalid SuperPwsh Windows owner arguments.");
            return 2;
        }

        try { return Run(parentId, args[1], args.Length == 3 ? args[2] : null); }
        catch (Win32Exception error)
        {
            Console.Error.WriteLine("{0} failed (Windows error {1}).", error.Message, error.NativeErrorCode);
            return 1;
        }
        catch (Exception error)
        {
            // The launch frame may contain environment values. Report only the exception type.
            Console.Error.WriteLine("SuperPwsh Windows owner failed ({0}).", error.GetType().Name);
            return 1;
        }
    }

    // Hold the same exclusive file handle from verification to deletion. A
    // mapped executable cannot be opened for writing, even between commands.
    private static int RetireLegacy(string file, string sha)
    {
        if (!Path.IsPathRooted(file) || !Regex.IsMatch(sha, @"\A[a-f0-9]{64}\z") ||
            !Regex.IsMatch(Path.GetFileName(file), @"\Afastsh-v\d+\.\d+\.\d+-" + sha + @"\.exe\z")) return 2;
        const uint readWriteDelete = 0xC0010000; // GENERIC_READ | GENERIC_WRITE | DELETE
        using (var handle = CreateFile(file, readWriteDelete, 0, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero))
        {
            if (handle.IsInvalid) return 1;
            using (var stream = new FileStream(handle, FileAccess.ReadWrite))
            using (var hash = SHA256.Create())
            {
                string actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
                if (!String.Equals(actual, sha, StringComparison.OrdinalIgnoreCase)) return 1;
                byte delete = 1;
                return SetFileInformationByHandle(handle, 4, ref delete, 1) ? 0 : 1; // FileDispositionInfo
            }
        }
    }

    private static int Run(uint parentId, string chatHash, string testNamespace)
    {
        IntPtr parent = Check(OpenProcess(ProcessWaitAccess, false, parentId), "OpenProcess");
        if (CreationTime(parent) > CreationTime(GetCurrentProcess()) || WaitForSingleObject(parent, 0) != WaitTimeout)
            return 1;
        new Thread(() => {
            WaitForSingleObject(parent, Infinite);
            Environment.Exit(1);
        }) { IsBackground = true }.Start();

        string prefix;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            prefix = "Global\\SuperPwshCodex-" + identity.User.Value + "-";
        if (!String.IsNullOrEmpty(testNamespace)) prefix += "test-" + testNamespace + "-";

        IntPtr chatJob = chatHash == "none" ? IntPtr.Zero : CreateExclusiveJob(prefix + "chat-" + chatHash);
        if (chatHash != "none" && chatJob == IntPtr.Zero)
        {
            WriteStatus("CHAT_BUSY");
            return 1;
        }

        IntPtr slotJob = IntPtr.Zero;
        for (int slot = 0; slot < 4 && slotJob == IntPtr.Zero; ++slot)
            slotJob = CreateExclusiveJob(prefix + "slot-" + slot.ToString(CultureInfo.InvariantCulture));
        if (slotJob == IntPtr.Zero)
        {
            WriteStatus("CAPACITY");
            return 1;
        }

        // Join the jobs before creating a child. Neither handle is inheritable, so abrupt
        // exit of this supervisor closes both and cleans up every contained process.
        IntPtr current = GetCurrentProcess();
        Check(AssignProcessToJobObject(slotJob, current), "AssignProcessToJobObject(slot)");
        if (chatJob != IntPtr.Zero)
            Check(AssignProcessToJobObject(chatJob, current), "AssignProcessToJobObject(chat)");
        Console.Error.WriteLine("SUPERPWSH_OWNER_STAGE job-assigned");
        WriteStatus("READY");
        Console.Error.WriteLine("SUPERPWSH_OWNER_STAGE ready-sent");

        // Read the exact control frame from the same raw pipe the backend will inherit.
        // No reader can prefetch bytes from the subsequent MCP stream.
        var reader = new BinaryReader(Console.OpenStandardInput(), Encoding.UTF8);
        int size = reader.ReadInt32();
        if (size <= 0 || size > 1024 * 1024) return 1;
        byte[] body = reader.ReadBytes(size);
        if (body.Length != size) return 1;
        var request = new JavaScriptSerializer().Deserialize<LaunchRequest>(Encoding.UTF8.GetString(body));
        return Launch(request);
    }

    private static IntPtr CreateExclusiveJob(string name)
    {
        IntPtr job = Check(CreateJobObject(IntPtr.Zero, name), "CreateJobObject");
        if (Marshal.GetLastWin32Error() == AlreadyExists)
        {
            CloseHandle(job);
            return IntPtr.Zero;
        }
        var limits = new ExtendedJobLimits();
        limits.Basic.LimitFlags = KillOnJobClose;
        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)), "SetInformationJobObject");
        return job;
    }

    private static void WriteStatus(string status)
    {
        Stream output = Console.OpenStandardOutput();
        byte[] bytes = Encoding.ASCII.GetBytes(status + "\n");
        output.Write(bytes, 0, bytes.Length);
        output.Flush();
    }

    private static int Launch(LaunchRequest request)
    {
        var inherited = new IntPtr[3];
        IntPtr attributes = IntPtr.Zero, handleList = IntPtr.Zero, environment = IntPtr.Zero;
        bool initialized = false;
        try
        {
            for (int index = 0; index < inherited.Length; ++index)
            {
                IntPtr current = GetCurrentProcess();
                Check(DuplicateHandle(current, GetStdHandle(-10 - index), current, out inherited[index], 0, true, 2), "DuplicateHandle(stdio)");
            }
            int handleBytes = inherited.Length * IntPtr.Size;
            handleList = Marshal.AllocHGlobal(handleBytes);
            Marshal.Copy(inherited, 0, handleList, inherited.Length);

            IntPtr attributeSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeSize);
            attributes = Marshal.AllocHGlobal(attributeSize);
            Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref attributeSize), "InitializeProcThreadAttributeList");
            initialized = true;
            Check(UpdateProcThreadAttribute(attributes, 0, (IntPtr)HandleListAttribute,
                handleList, (IntPtr)handleBytes, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");

            var startup = new StartupInfoEx();
            startup.Info.Size = Marshal.SizeOf(startup);
            startup.Info.Flags = UseStdHandles;
            startup.Info.StdIn = inherited[0];
            startup.Info.StdOut = inherited[1];
            startup.Info.StdErr = inherited[2];
            startup.AttributeList = attributes;
            if (request.Env != null)
            {
                string[] entries = request.Env.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase)
                    .Select(pair => pair.Key + "=" + pair.Value).ToArray();
                environment = Marshal.StringToHGlobalUni(String.Join("\0", entries) + "\0");
            }

            var commandLine = new StringBuilder(String.Join(" ", new[] { request.Exe }.Concat(request.Args).Select(Quote)));
            ProcessInfo child;
            Check(CreateProcess(request.Exe, commandLine, IntPtr.Zero, IntPtr.Zero, true, ProcessFlags,
                environment, request.Cwd, ref startup, out child), "CreateProcess");
            CloseHandle(child.Thread);
            try
            {
                if (WaitForSingleObject(child.Process, Infinite) != 0) return 1;
                uint exitCode;
                Check(GetExitCodeProcess(child.Process, out exitCode), "GetExitCodeProcess");
                return unchecked((int)exitCode);
            }
            finally { CloseHandle(child.Process); }
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(handleList);
            Marshal.FreeHGlobal(environment);
            foreach (IntPtr handle in inherited)
                if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }

    // Microsoft CRT quoting, including empty arguments, literal quotes and trailing backslashes.
    private static string Quote(string argument)
    {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in argument)
        {
            if (character == '\\') { ++slashes; continue; }
            quoted.Append('\\', character == '"' ? slashes * 2 + 1 : slashes).Append(character);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static long CreationTime(IntPtr process)
    {
        long created, exited, kernel, user;
        Check(GetProcessTimes(process, out created, out exited, out kernel, out user), "GetProcessTimes");
        return created;
    }

    private static IntPtr Check(IntPtr handle, string operation)
    {
        Check(handle != IntPtr.Zero, operation);
        return handle;
    }

    private static void Check(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    private sealed class LaunchRequest
    {
        public string Exe { get; set; }
        public string[] Args { get; set; }
        public string Cwd { get; set; }
        public Dictionary<string, string> Env { get; set; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicJobLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedJobLimits
    {
        public BasicJobLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedData, StdIn, StdOut, StdErr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx { public StartupInfo Info; public IntPtr AttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass, ref byte value, uint size);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedJobLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr attributes, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcess(string exe, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfoEx startup, out ProcessInfo child);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
}
