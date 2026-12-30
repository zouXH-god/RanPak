$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class QQMusicCredentialReader
{
    const int PROCESS_VM_READ = 0x0010;
    const int PROCESS_QUERY_INFORMATION = 0x0400;
    const uint MEM_COMMIT = 0x1000;

    [StructLayout(LayoutKind.Sequential)]
    struct MEMORY_BASIC_INFORMATION
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public UIntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int processId);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern int VirtualQueryEx(IntPtr process, IntPtr address, out MEMORY_BASIC_INFORMATION info, int length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, int size, out IntPtr read);

    static readonly Dictionary<string, byte[]> Markers = new Dictionary<string, byte[]>
    {
        { "qqmusic_uin", Encoding.ASCII.GetBytes("qqmusic_uin=") },
        { "qqmusic_key", Encoding.ASCII.GetBytes("qqmusic_key=") },
        { "qm_keyst", Encoding.ASCII.GetBytes("qm_keyst=") },
        { "refresh_key", Encoding.ASCII.GetBytes("refresh_key=") },
        { "refresh_token", Encoding.ASCII.GetBytes("refresh_token=") },
        { "psrf_qqrefresh_token", Encoding.ASCII.GetBytes("psrf_qqrefresh_token=") }
    };

    static bool Readable(uint protect)
    {
        uint value = protect & 0xff;
        return value == 0x02 || value == 0x04 || value == 0x06 || value == 0x20 || value == 0x40 || value == 0x60 || value == 0x80;
    }

    static int Find(byte[] buffer, int length, byte[] marker, int start)
    {
        for (int i = start; i <= length - marker.Length; i++)
        {
            bool match = true;
            for (int j = 0; j < marker.Length; j++) if (buffer[i + j] != marker[j]) { match = false; break; }
            if (match) return i;
        }
        return -1;
    }

    static bool Allowed(byte value)
    {
        return (value >= (byte)'0' && value <= (byte)'9') ||
               (value >= (byte)'A' && value <= (byte)'Z') ||
               (value >= (byte)'a' && value <= (byte)'z') ||
               value == (byte)'_' || value == (byte)'-' || value == (byte)'.' ||
               value == (byte)'/' || value == (byte)'+' || value == (byte)'=';
    }

    static string Extract(byte[] buffer, int length, int start)
    {
        int end = start;
        int limit = Math.Min(length, start + 2048);
        while (end < limit && Allowed(buffer[end])) end++;
        if (end - start < 4) return "";
        return Encoding.ASCII.GetString(buffer, start, end - start);
    }

    static bool Plausible(string name, string value)
    {
        if (name == "qqmusic_uin")
        {
            if (value.Length < 5 || value.Length > 20) return false;
            foreach (char c in value) if (!Char.IsDigit(c)) return false;
            return true;
        }
        if (name == "qqmusic_key" || name == "qm_keyst") return value.Length >= 32 && value.Length <= 1024;
        return value.Length >= 16 && value.Length <= 1024;
    }

    public static Dictionary<string, object> Read()
    {
        var processes = Process.GetProcessesByName("QQMusic");
        if (processes.Length == 0) return new Dictionary<string, object> { { "ok", false }, { "code", "not_running" } };
        Process target = processes[0];
        IntPtr process = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, false, target.Id);
        if (process == IntPtr.Zero) return new Dictionary<string, object> { { "ok", false }, { "code", "access_denied" } };
        var values = new Dictionary<string, string>();
        try
        {
            long address = 0;
            int infoSize = Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION));
            MEMORY_BASIC_INFORMATION info;
            while (address < 0x7fffffffffffffff && VirtualQueryEx(process, new IntPtr(address), out info, infoSize) != 0)
            {
                long size64 = (long)info.RegionSize.ToUInt64();
                long baseAddress = info.BaseAddress.ToInt64();
                if (size64 <= 0) break;
                if (info.State == MEM_COMMIT && Readable(info.Protect) && size64 >= 0x1000 && size64 <= 50L * 1024 * 1024)
                {
                    int size = (int)size64;
                    byte[] buffer = new byte[size];
                    IntPtr readPtr;
                    if (ReadProcessMemory(process, info.BaseAddress, buffer, size, out readPtr))
                    {
                        int read = Math.Min(size, readPtr.ToInt32());
                        foreach (var item in Markers)
                        {
                            int start = 0;
                            while (start < read)
                            {
                                int position = Find(buffer, read, item.Value, start);
                                if (position < 0) break;
                                string value = Extract(buffer, read, position + item.Value.Length);
                                if (Plausible(item.Key, value))
                                {
                                    string existing;
                                    if (!values.TryGetValue(item.Key, out existing) || value.Length > existing.Length) values[item.Key] = value;
                                }
                                start = position + item.Value.Length;
                            }
                        }
                    }
                }
                long next = baseAddress + size64;
                if (next <= address) break;
                address = next;
            }
        }
        finally { CloseHandle(process); }

        if (!values.ContainsKey("qqmusic_uin") || (!values.ContainsKey("qqmusic_key") && !values.ContainsKey("qm_keyst")))
            return new Dictionary<string, object> { { "ok", false }, { "code", "credential_not_found" }, { "pid", target.Id } };
        return new Dictionary<string, object> { { "ok", true }, { "code", "success" }, { "pid", target.Id }, { "fields", values } };
    }
}
'@

[QQMusicCredentialReader]::Read() | ConvertTo-Json -Compress -Depth 4
