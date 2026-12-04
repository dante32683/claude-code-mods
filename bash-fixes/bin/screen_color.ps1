# screen_color.ps1: reads or sets Windows auto color management ("Automatically manage color for apps") on every
# active display that supports it, the same switch as Settings > Display. Called by screen_color.py through outside.
#   screen_color.ps1 get              one line per display: key|name|supported|enabled
#   screen_color.ps1 set on|off [key] set every supporting display, or the one whose key matches
param([Parameter(Mandatory)][ValidateSet('get','set')][string]$Action, [ValidateSet('on','off')][string]$State, [string]$Key)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Acm {
  [StructLayout(LayoutKind.Sequential)] public struct LUID { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential)] public struct PathSource { public LUID adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct PathTarget { public LUID adapterId; public uint id; public uint modeInfoIdx; public uint outputTechnology; public uint rotation; public uint scaling; public uint refreshNum; public uint refreshDen; public uint scanLineOrdering; public int targetAvailable; public uint statusFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct PathInfo { public PathSource sourceInfo; public PathTarget targetInfo; public uint flags; }
  [StructLayout(LayoutKind.Sequential)] public struct ModeInfo { public uint infoType; public uint id; public LUID adapterId; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 48)] public byte[] data; }
  [StructLayout(LayoutKind.Sequential)] public struct Header { public uint type; public uint size; public LUID adapterId; public uint id; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct TargetName { public Header header; public uint flags; public uint outputTechnology; public ushort edidManufactureId; public ushort edidProductCodeId; public uint connectorInstance; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string monitorFriendlyDeviceName; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string monitorDevicePath; }
  [StructLayout(LayoutKind.Sequential)] public struct ColorInfo2 { public Header header; public uint value; public uint colorEncoding; public uint bitsPerColorChannel; public uint activeColorMode; }
  [StructLayout(LayoutKind.Sequential)] public struct SetWcg { public Header header; public uint value; }
  [DllImport("user32.dll")] public static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
  [DllImport("user32.dll")] public static extern int QueryDisplayConfig(uint flags, ref uint paths, [Out] PathInfo[] p, ref uint modes, [Out] ModeInfo[] m, IntPtr topo);
  [DllImport("user32.dll")] public static extern int DisplayConfigGetDeviceInfo(ref TargetName t);
  [DllImport("user32.dll")] public static extern int DisplayConfigGetDeviceInfo(ref ColorInfo2 t);
  [DllImport("user32.dll")] public static extern int DisplayConfigSetDeviceInfo(ref SetWcg t);
}
'@
# DISPLAYCONFIG_DEVICE_INFO types (wingdi.h): GET_TARGET_NAME 2, GET_ADVANCED_COLOR_INFO_2 15, SET_WCG_STATE 17.
$GET_TARGET_NAME = 2; $GET_ADVANCED_COLOR_INFO_2 = 15; $SET_WCG_STATE = 17
$QDC_ONLY_ACTIVE_PATHS = 2
# DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2.value bits: wideColorSupported 6, wideColorUserEnabled 7.
$WIDE_COLOR_SUPPORTED = 0x40; $WIDE_COLOR_USER_ENABLED = 0x80
# PowerShell hands back a copy of a nested struct, so a header is built whole and assigned in one step.
function Header([uint32]$type, [type]$struct, $path) {
    $h = New-Object Acm+Header
    # SizeOf of an instance: PowerShell binds a Type argument to SizeOf(object), which throws.
    $h.type = $type; $h.size = [uint32][Runtime.InteropServices.Marshal]::SizeOf((New-Object $struct))
    $h.adapterId = $path.targetInfo.adapterId; $h.id = $path.targetInfo.id
    $h
}
$np = 0; $nm = 0
$rc = [Acm]::GetDisplayConfigBufferSizes($QDC_ONLY_ACTIVE_PATHS, [ref]$np, [ref]$nm)
if ($rc -or -not $np) { throw "GetDisplayConfigBufferSizes failed ($rc) or found no displays" }
$paths = New-Object Acm+PathInfo[] $np; $modes = New-Object Acm+ModeInfo[] $nm
$rc = [Acm]::QueryDisplayConfig($QDC_ONLY_ACTIVE_PATHS, [ref]$np, $paths, [ref]$nm, $modes, [IntPtr]::Zero)
if ($rc) { throw "QueryDisplayConfig failed ($rc)" }
foreach ($p in $paths[0..($np - 1)]) {
    $t = New-Object Acm+TargetName; $t.header = Header $GET_TARGET_NAME ([Acm+TargetName]) $p
    if ([Acm]::DisplayConfigGetDeviceInfo([ref]$t)) { continue }
    $c = New-Object Acm+ColorInfo2; $c.header = Header $GET_ADVANCED_COLOR_INFO_2 ([Acm+ColorInfo2]) $p
    if ([Acm]::DisplayConfigGetDeviceInfo([ref]$c)) { continue }
    # The device path's second field is the monitor's hardware ID.
    $key = $t.monitorDevicePath.Split('#')[1]
    $name = if ($t.monitorFriendlyDeviceName) { $t.monitorFriendlyDeviceName } else { $key }
    $supported = [bool]($c.value -band $WIDE_COLOR_SUPPORTED)
    $enabled = [bool]($c.value -band $WIDE_COLOR_USER_ENABLED)
    if ($Action -eq 'set' -and $supported -and (-not $Key -or $key -eq $Key)) {
        $s = New-Object Acm+SetWcg; $s.header = Header $SET_WCG_STATE ([Acm+SetWcg]) $p
        $s.value = [uint32]$(if ($State -eq 'on') { 1 } else { 0 })
        $rc = [Acm]::DisplayConfigSetDeviceInfo([ref]$s)
        if ($rc) { throw "setting $name failed ($rc)" }
        $enabled = $State -eq 'on'
    }
    "$key|$name|$supported|$enabled"
}
