param(
  [Parameter(Mandatory)][string]$Node,
  [Parameter(Mandatory)][string]$Invocation
)
$ErrorActionPreference = 'Stop'

# 先将只等准入的 Node worker 加入 Job，再允许它执行真正的发布命令。
# Job 句柄仅由 runner 持有，runner 被强制结束时由内核清理整棵树。
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class FenjueReleaseJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int type, out Accounting info, int size, IntPtr returned);

    private static void Check(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static uint ActiveProcesses(SafeFileHandle job) {
        Accounting info;
        Check(QueryInformationJobObject(job, 1, out info, Marshal.SizeOf<Accounting>(), IntPtr.Zero));
        return info.ActiveProcesses;
    }

    public static int Run(ProcessStartInfo invocation) {
        using (var job = CreateJobObject(IntPtr.Zero, null)) {
            Check(!job.IsInvalid);
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<ExtendedLimits>()));

            var parentClosed = Task.Run(() => Console.OpenStandardInput().ReadByte());
            if (parentClosed.IsCompleted) return 0;
            using (var worker = Process.Start(invocation)) {
                try {
                    Check(AssignProcessToJobObject(job, worker.Handle));
                    if (parentClosed.IsCompleted) return 0;
                    worker.StandardInput.BaseStream.WriteByte(1);
                    worker.StandardInput.BaseStream.Flush();
                    while (!parentClosed.IsCompleted) {
                        if (worker.WaitForExit(50)) return worker.ExitCode;
                    }
                    return 0;
                } finally {
                    worker.StandardInput.Close();
                    if (ActiveProcesses(job) != 0) {
                        Check(TerminateJobObject(job, 1));
                        var wait = Stopwatch.StartNew();
                        while (ActiveProcesses(job) != 0) {
                            if (wait.ElapsedMilliseconds >= 3000) {
                                throw new InvalidOperationException("release Job still has active processes");
                            }
                            Thread.Sleep(25);
                        }
                    }
                }
            }
        }
    }
}
'@

# Worker 的 stdin 只用于准入，发布命令本身仍以关闭的 stdin 启动。
$worker = @'
const { readSync } = require("node:fs");
const { spawn } = require("node:child_process");
const permit = Buffer.alloc(1);
if (readSync(0, permit) !== 1 || permit[0] !== 1) process.exit(0);
const [file, ...args] = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"));
const child = spawn(file, args, { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
'@
$start = [Diagnostics.ProcessStartInfo]::new($Node)
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.CreateNoWindow = $true
$start.ArgumentList.Add('-e')
$start.ArgumentList.Add($worker)
$start.ArgumentList.Add($Invocation)
exit [FenjueReleaseJob]::Run($start)
