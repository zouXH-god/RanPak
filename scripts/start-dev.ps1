param([switch]$Check)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$runnerPath = Join-Path $PSScriptRoot 'start-dev.cjs'
if ($Check) { & $nodePath $runnerPath --check; exit $LASTEXITCODE }

# A Job owns only this launcher's process tree. Closing the console closes its
# handle, which also stops Go's compiled child and Electron's renderer children.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public sealed class RanPakDevJob : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr data, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting info, uint size, IntPtr returnedSize);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    IntPtr handle;
    public RanPakDevJob() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        int size = Marshal.SizeOf(limits);
        IntPtr data = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(limits, data, false);
            if (!SetInformationJobObject(handle, 9, data, (uint)size)) { int error = Marshal.GetLastWin32Error(); Dispose(); throw new Win32Exception(error); }
        } finally { Marshal.FreeHGlobal(data); }
    }
    public void Assign(Process process) {
        if (!AssignProcessToJobObject(handle, process.Handle)) throw new Win32Exception();
    }
    public void Dispose() {
        if (handle == IntPtr.Zero) return;
        TerminateJobObject(handle, 0);
        var wait = Stopwatch.StartNew();
        Accounting info;
        while (QueryInformationJobObject(handle, 1, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)
               && info.ActiveProcesses != 0 && wait.ElapsedMilliseconds < 5000) System.Threading.Thread.Sleep(20);
        CloseHandle(handle);
        handle = IntPtr.Zero;
    }
}
'@

function Read-LauncherCommand {
    if ([Console]::IsInputRedirected) { return $null }
    if (-not [Console]::KeyAvailable) { return $null }
    $pressed = [Console]::ReadKey($true)
    if ($pressed.Key -eq [ConsoleKey]::R) { return 'restart' }
    if ($pressed.Key -eq [ConsoleKey]::Q -or [int]$pressed.KeyChar -eq 3) { return 'stop' }
    return $null
}

$originalControlC = $false
try {
    if (-not [Console]::IsInputRedirected) { $originalControlC = [Console]::TreatControlCAsInput; [Console]::TreatControlCAsInput = $true }
    $restart = $true
    while ($restart) {
        $restart = $false
        $job = New-Object RanPakDevJob
        $runner = New-Object System.Diagnostics.Process
        $runnerStarted = $false
        try {
            $runner.StartInfo.FileName = $nodePath
            $runner.StartInfo.Arguments = '"' + $runnerPath + '" --managed'
            $runner.StartInfo.UseShellExecute = $false
            $runner.StartInfo.RedirectStandardInput = $true
            $runner.StartInfo.WorkingDirectory = Split-Path -Parent $PSScriptRoot
            if (-not $runner.Start()) { throw '无法启动开发服务管理器' }
            $runnerStarted = $true
            $job.Assign($runner)
            $runner.StandardInput.WriteLine('start')
            $runner.StandardInput.Flush()
            while (-not $runner.HasExited) {
                $command = Read-LauncherCommand
                if ($command) { try { $runner.StandardInput.WriteLine($command); $runner.StandardInput.Flush() } catch {} }
                Start-Sleep -Milliseconds 100
            }
            $runner.WaitForExit()
            $resultCode = $runner.ExitCode
        } finally {
            # This also cleans descendants whose original parent already exited.
            $job.Dispose()
            if ($runnerStarted -and -not $runner.HasExited) { try { $runner.Kill() } catch {}; $runner.WaitForExit() }
            $runner.Dispose()
        }
        if ($resultCode -eq 75) { $restart = $true; continue }
        if ($resultCode -eq 0) { break }
        Write-Host '[启动器] 全部服务已停止。按 R 重新启动，按 Q 或 Ctrl+C 退出。'
        if ([Console]::IsInputRedirected) { exit $resultCode }
        while ($true) {
            $command = Read-LauncherCommand
            if ($command -eq 'restart') { $restart = $true; break }
            if ($command -eq 'stop') { break }
            Start-Sleep -Milliseconds 100
        }
    }
} finally {
    if (-not [Console]::IsInputRedirected) { [Console]::TreatControlCAsInput = $originalControlC }
}
