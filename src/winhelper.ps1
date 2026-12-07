# PhoneDeck Windows helper - long-running process, JSON lines on stdin/stdout.
# Commands: keys, type, volget, volset, mute, np, apps, icon
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class PDInput {
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
  [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public MOUSEINPUT mi; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  const uint KEYUP = 2, UNICODE = 4, EXTENDED = 1;
  static bool IsExt(ushort vk) { return (vk >= 0x21 && vk <= 0x2E) || vk == 0x5B || vk == 0x5C || vk == 0x5D || (vk >= 0xA6 && vk <= 0xB7) || vk == 0x6F || vk == 0x90 || vk == 0xA3 || vk == 0xA5; }
  static INPUT K(ushort vk, bool up) { var i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.dwFlags = (up ? KEYUP : 0) | (IsExt(vk) ? EXTENDED : 0); return i; }
  static void Send(List<INPUT> l) { if (l.Count > 0) SendInput((uint)l.Count, l.ToArray(), Marshal.SizeOf(typeof(INPUT))); }
  public static void Combo(int[] vks) {
    var l = new List<INPUT>();
    foreach (var v in vks) l.Add(K((ushort)v, false));
    for (int j = vks.Length - 1; j >= 0; j--) l.Add(K((ushort)vks[j], true));
    Send(l);
  }
  public static void Type(string s) {
    var l = new List<INPUT>();
    foreach (char c in s) {
      if (c == '\r') continue;
      if (c == '\n') { l.Add(K(0x0D, false)); l.Add(K(0x0D, true)); continue; }
      INPUT d = new INPUT(); d.type = 1; d.u.ki.wScan = c; d.u.ki.dwFlags = UNICODE; l.Add(d);
      INPUT u = new INPUT(); u.type = 1; u.u.ki.wScan = c; u.u.ki.dwFlags = UNICODE | KEYUP; l.Add(u);
    }
    Send(l);
  }
}

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IAudioEndpointVolume {
  int f(); int g(); int h(); int i();
  int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
  int j();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int k(); int l(); int m(); int n();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDevice { int Activate(ref Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }

public static class PDAudio {
  static IAudioEndpointVolume Vol() {
    var en = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
    IMMDevice dev = null;
    Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
    IAudioEndpointVolume epv = null;
    var iid = typeof(IAudioEndpointVolume).GUID;
    Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, 0, out epv));
    return epv;
  }
  public static float GetVolume() { float v; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out v)); return v; }
  public static void SetVolume(float v) { Marshal.ThrowExceptionForHR(Vol().SetMasterVolumeLevelScalar(Math.Max(0f, Math.Min(1f, v)), Guid.Empty)); }
  public static bool GetMute() { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }
  public static void SetMute(bool m) { Marshal.ThrowExceptionForHR(Vol().SetMute(m, Guid.Empty)); }
}

[ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItemImageFactory { [PreserveSig] int GetImage(PDSize size, int flags, out IntPtr phbm); }
[StructLayout(LayoutKind.Sequential)] public struct PDSize { public int cx; public int cy; }

public static class PDIcon {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public ushort bmPlanes, bmBitsPixel; public IntPtr bmBits; }
  [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int c, ref BITMAP bm);
  [StructLayout(LayoutKind.Sequential)] struct BIH { public int biSize, biWidth, biHeight; public short biPlanes, biBitCount; public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant; public int pad0, pad1, pad2, pad3; }
  [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint lines, [Out] byte[] bits, ref BIH bi, uint usage);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);

  public static void Save(string parsingName, string outPng, int size) {
    IShellItemImageFactory f;
    SHCreateItemFromParsingName(parsingName, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out f);
    PDSize sz; sz.cx = size; sz.cy = size;
    IntPtr hbm;
    int hr = f.GetImage(sz, 0x1 | 0x4, out hbm); // BIGGERSIZEOK | ICONONLY
    if (hr != 0) hr = f.GetImage(sz, 0x1, out hbm);
    Marshal.ThrowExceptionForHR(hr);
    try {
      BITMAP bm = new BITMAP();
      GetObject(hbm, Marshal.SizeOf(typeof(BITMAP)), ref bm);
      int w = bm.bmWidth, h = Math.Abs(bm.bmHeight);
      BIH bi = new BIH(); bi.biSize = 40; bi.biWidth = w; bi.biHeight = -h; bi.biPlanes = 1; bi.biBitCount = 32;
      byte[] px = new byte[w * h * 4];
      IntPtr dc = GetDC(IntPtr.Zero);
      try { GetDIBits(dc, hbm, 0, (uint)h, px, ref bi, 0); } finally { ReleaseDC(IntPtr.Zero, dc); }
      bool anyAlpha = false;
      for (int p = 3; p < px.Length; p += 4) if (px[p] != 0) { anyAlpha = true; break; }
      for (int p = 0; p < px.Length; p += 4) {
        if (!anyAlpha) { px[p + 3] = 255; continue; }
        int a = px[p + 3];
        if (a > 0 && a < 255) {
          px[p] = (byte)Math.Min(255, px[p] * 255 / a);
          px[p + 1] = (byte)Math.Min(255, px[p + 1] * 255 / a);
          px[p + 2] = (byte)Math.Min(255, px[p + 2] * 255 / a);
        }
      }
      using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
        BitmapData d = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try { for (int y = 0; y < h; y++) Marshal.Copy(px, y * w * 4, new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), w * 4); }
        finally { bmp.UnlockBits(d); }
        bmp.Save(outPng, ImageFormat.Png);
      }
    } finally { DeleteObject(hbm); }
  }
}
'@

# ---------- WinRT media session (now playing) ----------
$script:mediaOk = $false
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $script:asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
  $script:mediaOk = $true
} catch { }

function Await($op, [Type]$type) {
  $t = $script:asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  if (-not $t.Wait(3000)) { throw 'timeout' }
  $t.Result
}

$script:mgr = $null
$script:lastKey = ''
$script:lastThumb = $null

function Get-NowPlaying {
  if (-not $script:mediaOk) { return @{ available = $false } }
  if (-not $script:mgr) {
    $script:mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  }
  $s = $script:mgr.GetCurrentSession()
  if (-not $s) { return @{ available = $true; active = $false } }
  $p = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $pb = $s.GetPlaybackInfo()
  $tl = $s.GetTimelineProperties()
  $key = "$($s.SourceAppUserModelId)|$($p.Title)|$($p.Artist)"
  $thumbChanged = $false
  if ($key -ne $script:lastKey) {
    $script:lastKey = $key
    $script:lastThumb = $null
    $thumbChanged = $true
    if ($p.Thumbnail) {
      try {
        $st = Await ($p.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
        $m = [System.IO.WindowsRuntimeStreamExtensions].GetMethod('AsStreamForRead', [type[]]@([Windows.Storage.Streams.IInputStream]))
        $net = $m.Invoke($null, @($st))
        $ms = New-Object System.IO.MemoryStream
        $net.CopyTo($ms)
        $net.Dispose()
        $bytes = $ms.ToArray()
        $ct = 'image/png'
        if ($bytes.Length -gt 3 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xD8) { $ct = 'image/jpeg' }
        $script:lastThumb = 'data:' + $ct + ';base64,' + [Convert]::ToBase64String($bytes)
      } catch { $script:lastThumb = $null; $script:thumbErr = [string]$_.Exception.Message }
    }
  }
  $r = @{
    available = $true; active = $true
    app = [string]$s.SourceAppUserModelId
    title = [string]$p.Title; artist = [string]$p.Artist; album = [string]$p.AlbumTitle
    status = [string]$pb.PlaybackStatus
    position = [math]::Round($tl.Position.TotalSeconds, 1)
    duration = [math]::Round(($tl.EndTime - $tl.StartTime).TotalSeconds, 1)
    updatedAt = $tl.LastUpdatedTime.ToUnixTimeMilliseconds()
    key = $key
  }
  if ($thumbChanged) { $r.thumb = $script:lastThumb; $r.thumbChanged = $true; if (-not $script:lastThumb) { $r.thumbError = $script:thumbErr; $r.hasThumbRef = [bool]$p.Thumbnail } }
  return $r
}

function Write-Reply($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

Write-Reply @{ id = 0; ready = $true; media = $script:mediaOk }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = 0
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $data = $null
    switch ($req.cmd) {
      'keys'   { [PDInput]::Combo([int[]]$req.vks) }
      'type'   { [PDInput]::Type([string]$req.text) }
      'volget' { $data = @{ volume = [math]::Round([PDAudio]::GetVolume() * 100); muted = [PDAudio]::GetMute() } }
      'volset' { [PDAudio]::SetVolume([float]$req.value / 100); $data = @{ volume = [math]::Round([PDAudio]::GetVolume() * 100); muted = [PDAudio]::GetMute() } }
      'mute'   {
        $m = if ($null -ne $req.value) { [bool]$req.value } else { -not [PDAudio]::GetMute() }
        [PDAudio]::SetMute($m); $data = @{ volume = [math]::Round([PDAudio]::GetVolume() * 100); muted = [PDAudio]::GetMute() }
      }
      'np'     { $data = Get-NowPlaying }
      'npreset' { $script:lastKey = ''; $data = $true }
      'apps'   { $data = @(Get-StartApps | ForEach-Object { @{ name = $_.Name; id = $_.AppID } }) }
      'icon'   { [PDIcon]::Save([string]$req.path, [string]$req.out, [int]$req.size); $data = $req.out }
      default  { throw "unknown cmd $($req.cmd)" }
    }
    Write-Reply @{ id = $id; ok = $true; data = $data }
  } catch {
    Write-Reply @{ id = $id; ok = $false; error = [string]$_.Exception.Message }
  }
}
