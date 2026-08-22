[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
internal class MMDeviceEnumeratorComObject { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out object devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
}

[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr notify);
    int UnregisterControlChangeNotify(IntPtr notify);
    int GetChannelCount(out uint count);
    int SetMasterVolumeLevel(float levelDb, Guid eventContext);
    int SetMasterVolumeLevelScalar(float level, Guid eventContext);
    int GetMasterVolumeLevel(out float levelDb);
    int GetMasterVolumeLevelScalar(out float level);
    int SetChannelVolumeLevel(uint channel, float levelDb, Guid eventContext);
    int SetChannelVolumeLevelScalar(uint channel, float level, Guid eventContext);
    int GetChannelVolumeLevel(uint channel, out float levelDb);
    int GetChannelVolumeLevelScalar(uint channel, out float level);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, Guid eventContext);
    int GetMute(out bool mute);
}

public static class RanPakSystemState {
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);
    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);

    private static IAudioEndpointVolume Endpoint() {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        IMMDevice device;
        Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out device));
        var iid = typeof(IAudioEndpointVolume).GUID;
        object instance;
        Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23, IntPtr.Zero, out instance));
        return (IAudioEndpointVolume)instance;
    }

    public static int GetVolume() {
        float value;
        Marshal.ThrowExceptionForHR(Endpoint().GetMasterVolumeLevelScalar(out value));
        return Math.Max(0, Math.Min(100, (int)Math.Round(value * 100)));
    }

    public static bool GetMute() {
        bool value;
        Marshal.ThrowExceptionForHR(Endpoint().GetMute(out value));
        return value;
    }

    public static void SetVolume(int value) {
        value = Math.Max(0, Math.Min(100, value));
        Marshal.ThrowExceptionForHR(Endpoint().SetMasterVolumeLevelScalar(value / 100f, Guid.Empty));
    }

    public static bool IsLocked() {
        const uint DESKTOP_SWITCHDESKTOP = 0x0100;
        var desktop = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
        if (desktop == IntPtr.Zero) return true;
        CloseDesktop(desktop);
        return false;
    }
}
'@

$audioError = ""
$volume = $null
$muted = $false
try {
    if ($env:RANPAK_SET_VOLUME -match '^\d{1,3}$') {
        [RanPakSystemState]::SetVolume([int]$env:RANPAK_SET_VOLUME)
    }
    $volume = [RanPakSystemState]::GetVolume()
    $muted = [RanPakSystemState]::GetMute()
} catch {
    $audioError = $_.Exception.Message
}

@{
    volumePercent = $volume
    muted = $muted
    locked = [RanPakSystemState]::IsLocked()
    audioError = $audioError
    updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
} | ConvertTo-Json -Compress
