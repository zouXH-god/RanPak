$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class QuickAppIcon {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Info { public IntPtr icon; public int index; public uint attributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string display;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=80)] public string type; }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern int SHParseDisplayName(string name, IntPtr bind, out IntPtr pidl, uint attrs, out uint result);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SHGetFileInfo(IntPtr pidl, uint attrs, ref Info info, uint size, uint flags);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr icon);
}
'@
function Get-AppIcon([string]$Name) {
  $pidl = [IntPtr]::Zero
  $info = New-Object QuickAppIcon+Info
  try {
    [uint32]$attrs = 0
    if ([QuickAppIcon]::SHParseDisplayName($Name, [IntPtr]::Zero, [ref]$pidl, 0, [ref]$attrs) -ne 0) { return '' }
    [void][QuickAppIcon]::SHGetFileInfo($pidl, 0, [ref]$info, [Runtime.InteropServices.Marshal]::SizeOf($info), 0x109)
    if ($info.icon -eq [IntPtr]::Zero) { return '' }
    $icon = [Drawing.Icon]::FromHandle($info.icon)
    $bitmap = $icon.ToBitmap()
    $stream = New-Object IO.MemoryStream
    try {
      $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
      return 'data:image/png;base64,' + [Convert]::ToBase64String($stream.ToArray())
    } finally { $stream.Dispose(); $bitmap.Dispose(); $icon.Dispose() }
  } catch { return '' }
  finally {
    if ($info.icon -ne [IntPtr]::Zero) { [void][QuickAppIcon]::DestroyIcon($info.icon) }
    if ($pidl -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeCoTaskMem($pidl) }
  }
}
$paths = ConvertFrom-Json $env:RANPAK_QUICK_APP_PATHS
$result = @()
if ($paths.Count -gt 0) {
  foreach ($file in $paths) {
    $result += @{ name = [IO.Path]::GetFileNameWithoutExtension($file); launch = $file; kind = 'shortcut'; icon = Get-AppIcon $file }
  }
} else {
  # 只读取用户固定的开始菜单布局，不枚举“所有应用”或任务栏。
  $layoutFile = Join-Path ([IO.Path]::GetTempPath()) ('ranpak-start-' + [Guid]::NewGuid().ToString('N') + '.xml')
  try {
    Export-StartLayout -Path $layoutFile -ErrorAction Stop
    $layoutText = [IO.File]::ReadAllText($layoutFile)
    $pins = @()
    if ($layoutText.TrimStart().StartsWith('{')) {
      # Windows 11 导出固定列表为 JSON。
      $layout = ConvertFrom-Json $layoutText
      foreach ($pin in $layout.pinnedList) {
        $pins += @{ link = $pin.desktopAppLink; appId = $(if ($pin.packagedAppId) { $pin.packagedAppId } else { $pin.desktopAppId }) }
      }
    } else {
      [xml]$layout = $layoutText
      $ns = New-Object Xml.XmlNamespaceManager($layout.NameTable)
      $ns.AddNamespace('start', 'http://schemas.microsoft.com/Start/2014/StartLayout')
      foreach ($tile in $layout.SelectNodes('//start:Group//start:DesktopApplicationTile | //start:Group//start:Tile', $ns)) {
        $pins += @{ link = $tile.GetAttribute('DesktopApplicationLinkPath'); appId = $(if ($tile.HasAttribute('AppUserModelID')) { $tile.GetAttribute('AppUserModelID') } else { $tile.GetAttribute('DesktopApplicationID') }) }
      }
    }
    $shell = New-Object -ComObject Shell.Application
    $appsFolder = $shell.Namespace('shell:AppsFolder')
    foreach ($pin in $pins) {
      if ($pin.link) {
        $file = [Environment]::ExpandEnvironmentVariables($pin.link)
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
        $result += @{ name = [IO.Path]::GetFileNameWithoutExtension($file); launch = $file; kind = 'pinnedShortcut'; icon = Get-AppIcon $file }
      } elseif ($pin.appId) {
        $entry = $appsFolder.ParseName($pin.appId)
        if ($null -eq $entry) { continue }
        $result += @{ name = $entry.Name; launch = $pin.appId; kind = 'startMenu'; icon = Get-AppIcon ('shell:AppsFolder\' + $pin.appId) }
      }
    }
  } finally {
    if (Test-Path -LiteralPath $layoutFile) { Remove-Item -LiteralPath $layoutFile -Force }
  }
}
ConvertTo-Json -InputObject @($result) -Depth 4 -Compress
