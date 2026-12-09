# PhoneDeck Windows helper - long-running process, JSON lines on stdin/stdout.
# Commands: keys, type, volget, volset, mute, mic, np, apps, icon, windows, fg, monitors, place, wclose, focus, wop, audiodevs, audioset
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
[StructLayout(LayoutKind.Sequential)] public struct PDPropKey { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Sequential)] public struct PDPropVariant { public short vt; public short r1, r2, r3; public IntPtr p; public IntPtr p2; }
[Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IPropertyStore { int GetCount(out int c); int GetAt(int i, out PDPropKey k); int GetValue(ref PDPropKey k, out PDPropVariant v); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDevice {
  int Activate(ref Guid id, int clsCtx, IntPtr activationParams, out IAudioEndpointVolume aev);
  int OpenPropertyStore(int access, out IPropertyStore store);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetState(out int state);
}
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDeviceCollection { int GetCount(out int c); int Item(int i, out IMMDevice d); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
// Undocumented but stable since Windows 7: how the Sound control panel sets the default device.
[Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IPolicyConfig {
  int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i(); int j();
  int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);
}
[ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")] class CPolicyConfigClient { }

public static class PDAudio {
  static IMMDeviceEnumerator En() { return new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator; }
  static IAudioEndpointVolume Vol(int flow) {
    IMMDevice dev = null;
    Marshal.ThrowExceptionForHR(En().GetDefaultAudioEndpoint(flow, flow == 1 ? 0 : 1, out dev));
    IAudioEndpointVolume epv = null;
    var iid = typeof(IAudioEndpointVolume).GUID;
    Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out epv));
    return epv;
  }
  public static float GetVolume() { float v; Marshal.ThrowExceptionForHR(Vol(0).GetMasterVolumeLevelScalar(out v)); return v; }
  public static void SetVolume(float v) { Marshal.ThrowExceptionForHR(Vol(0).SetMasterVolumeLevelScalar(Math.Max(0f, Math.Min(1f, v)), Guid.Empty)); }
  public static bool GetMute() { bool m; Marshal.ThrowExceptionForHR(Vol(0).GetMute(out m)); return m; }
  public static void SetMute(bool m) { Marshal.ThrowExceptionForHR(Vol(0).SetMute(m, Guid.Empty)); }
  // Microphone (default recording device). null = no microphone.
  public static object GetMicMute() { try { bool m; Marshal.ThrowExceptionForHR(Vol(1).GetMute(out m)); return m; } catch { return null; } }
  public static void SetMicMute(bool m) { Marshal.ThrowExceptionForHR(Vol(1).SetMute(m, Guid.Empty)); }

  static string Name(IMMDevice d) {
    IPropertyStore ps;
    if (d.OpenPropertyStore(0, out ps) != 0) return "";
    var key = new PDPropKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
    PDPropVariant v;
    if (ps.GetValue(ref key, out v) != 0 || v.vt != 31 || v.p == IntPtr.Zero) return "";
    return Marshal.PtrToStringUni(v.p);
  }
  // flow 0 = speakers/headphones, 1 = microphones. Each row: id \t name \t isDefault
  public static string[] Devices(int flow) {
    var en = En();
    IMMDeviceCollection col;
    Marshal.ThrowExceptionForHR(en.EnumAudioEndpoints(flow, 1, out col));
    string defId = "";
    try { IMMDevice def; if (en.GetDefaultAudioEndpoint(flow, flow == 1 ? 0 : 1, out def) == 0) def.GetId(out defId); } catch { }
    int n; col.GetCount(out n);
    var o = new List<string>();
    for (int i = 0; i < n; i++) {
      IMMDevice d; col.Item(i, out d);
      string id; d.GetId(out id);
      o.Add(id + "\t" + Name(d) + "\t" + (id == defId ? "1" : "0"));
    }
    return o.ToArray();
  }
  public static void SetDefault(string id) {
    var pc = new CPolicyConfigClient() as IPolicyConfig;
    for (int role = 0; role < 3; role++) Marshal.ThrowExceptionForHR(pc.SetDefaultEndpoint(id, role));
  }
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
public static class PDWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  delegate bool MonProc(IntPtr m, IntPtr dc, ref RECT r, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct MONINFO { public int cb; public RECT mon; public RECT work; public int flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dev; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr m, ref MONINFO mi);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, int flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, System.Text.StringBuilder s, ref int n);

  public static void Init() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }

  public static string ExeOf(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "";
    try { var sb = new System.Text.StringBuilder(1024); int n = 1024; return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : ""; }
    finally { CloseHandle(h); }
  }
  static string Text(IntPtr h) { var sb = new System.Text.StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  static string Cls(IntPtr h) { var sb = new System.Text.StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  static bool Cloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; }

  // Real app windows: visible, not owned, not tool windows, not cloaked, with a title.
  public static bool IsAppWindow(IntPtr h) {
    if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return false;
    int ex = GetWindowLong(h, -20);
    if ((ex & 0x80) != 0 && (ex & 0x40000) == 0) return false; // tool window
    if (Cloaked(h) || Text(h).Length == 0) return false;
    string c = Cls(h);
    return c != "Progman" && c != "WorkerW" && c != "Shell_TrayWnd";
  }
  // Each row: hwnd \t pid \t exe \t class \t title
  public static string[] List() {
    var o = new List<string>();
    EnumWindows((h, l) => {
      if (IsAppWindow(h)) { uint pid; GetWindowThreadProcessId(h, out pid); o.Add(h.ToInt64() + "\t" + pid + "\t" + ExeOf(pid) + "\t" + Cls(h) + "\t" + Text(h).Replace('\t', ' ')); }
      return true;
    }, IntPtr.Zero);
    return o.ToArray();
  }
  public static string Foreground() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "";
    uint pid; GetWindowThreadProcessId(h, out pid);
    return h.ToInt64() + "\t" + pid + "\t" + ExeOf(pid) + "\t" + Cls(h) + "\t" + Text(h).Replace('\t', ' ');
  }

  // Monitors, left to right. Each row: left top right bottom (work area) \t primary \t monitor rect
  public static List<RECT[]> Mons() {
    var o = new List<RECT[]>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr m, IntPtr dc, ref RECT r, IntPtr l) => {
      var mi = new MONINFO(); mi.cb = Marshal.SizeOf(typeof(MONINFO));
      if (GetMonitorInfo(m, ref mi)) { var p = new RECT(); p.L = (mi.flags & 1); o.Add(new RECT[] { mi.work, mi.mon, p }); }
      return true;
    }, IntPtr.Zero);
    o.Sort((a, b) => a[1].L != b[1].L ? a[1].L.CompareTo(b[1].L) : a[1].T.CompareTo(b[1].T));
    return o;
  }
  public static string[] Monitors() {
    var o = new List<string>();
    foreach (var m in Mons()) o.Add(m[0].L + " " + m[0].T + " " + m[0].R + " " + m[0].B + "\t" + m[2].L + "\t" + m[1].L + " " + m[1].T + " " + m[1].R + " " + m[1].B);
    return o.ToArray();
  }
  static int MonIndexOf(IntPtr h) {
    IntPtr hm = MonitorFromWindow(h, 2);
    var mi = new MONINFO(); mi.cb = Marshal.SizeOf(typeof(MONINFO));
    GetMonitorInfo(hm, ref mi);
    var all = Mons();
    for (int i = 0; i < all.Count; i++) if (all[i][1].L == mi.mon.L && all[i][1].T == mi.mon.T) return i;
    return 0;
  }
  static int Primary() { var all = Mons(); for (int i = 0; i < all.Count; i++) if (all[i][2].L == 1) return i; return 0; }

  // Move a window to monitor `mon` (-1 = primary, -2 = the one it is on now) into the
  // fraction x,y,w,h of its work area. mode: "max", "min", "rect".
  public static void Place(long hw, int mon, double x, double y, double w, double hh, string mode) {
    IntPtr h = new IntPtr(hw);
    if (!IsWindow(h)) throw new Exception("window is gone");
    var all = Mons();
    if (mon == -1) mon = Primary();
    if (mon == -2) mon = MonIndexOf(h);
    if (mon < 0 || mon >= all.Count) mon = Primary();
    RECT wa = all[mon][0];
    if (mode == "min") { ShowWindow(h, 6); return; }
    if (IsIconic(h) || IsZoomed(h)) ShowWindow(h, 9); // restore
    int W = wa.R - wa.L, H = wa.B - wa.T;
    int tx = wa.L + (int)Math.Round(W * x), ty = wa.T + (int)Math.Round(H * y);
    int tw = (int)Math.Round(W * w), th = (int)Math.Round(H * hh);
    if (mode == "max") { tx = wa.L + W / 8; ty = wa.T + H / 8; tw = W * 3 / 4; th = H * 3 / 4; }
    for (int pass = 0; pass < 2; pass++) { // twice: crossing to a screen with another DPI rescales the window
      RECT wr, fr; GetWindowRect(h, out wr);
      int dl = 0, dt = 0, dr = 0, db = 0;
      if (DwmGetWindowAttribute(h, 9, out fr, Marshal.SizeOf(typeof(RECT))) == 0) { dl = fr.L - wr.L; dt = fr.T - wr.T; dr = wr.R - fr.R; db = wr.B - fr.B; }
      SetWindowPos(h, IntPtr.Zero, tx - dl, ty - dt, tw + dl + dr, th + dt + db, 0x0004 | 0x0010);
    }
    if (mode == "max") ShowWindow(h, 3);
  }
  public static void Close(long hw) { PostMessage(new IntPtr(hw), 0x0010, IntPtr.Zero, IntPtr.Zero); }
  public static void Focus(long hw) {
    IntPtr h = new IntPtr(hw);
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); // lets a background process take the foreground
    SetForegroundWindow(h);
  }
  public static long Active() { return GetForegroundWindow().ToInt64(); }
  public static void Show(long hw, int cmd) { ShowWindow(new IntPtr(hw), cmd); }
  public static bool IsMax(long hw) { return IsZoomed(new IntPtr(hw)); }
  public static bool ToggleTop(long hw) {
    IntPtr h = new IntPtr(hw);
    bool top = (GetWindowLong(h, -20) & 0x8) != 0;
    SetWindowPos(h, new IntPtr(top ? -2 : -1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
    return !top;
  }
  // Fraction of its monitor's work area the window covers now (for "move to next screen").
  public static double[] Frac(long hw) {
    IntPtr h = new IntPtr(hw);
    var all = Mons(); int i = MonIndexOf(h); RECT wa = all[i][0];
    RECT wr, fr; GetWindowRect(h, out wr);
    if (DwmGetWindowAttribute(h, 9, out fr, Marshal.SizeOf(typeof(RECT))) == 0) wr = fr;
    double W = wa.R - wa.L, H = wa.B - wa.T;
    return new double[] { i, all.Count, (wr.L - wa.L) / W, (wr.T - wa.T) / H, (wr.R - wr.L) / W, (wr.B - wr.T) / H };
  }
}
'@

[PDWin]::Init()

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
      'mic'    {
        $cur = [PDAudio]::GetMicMute()
        if ($null -eq $cur) { throw 'No microphone found' }
        $m = if ($null -ne $req.value) { [bool]$req.value } else { -not $cur }
        [PDAudio]::SetMicMute($m); $data = @{ muted = [PDAudio]::GetMicMute() }
      }
      'micget' { $data = @{ muted = [PDAudio]::GetMicMute() } }
      'windows' { $data = @([PDWin]::List() | ForEach-Object { $f = $_ -split "`t", 5; @{ hwnd = [long]$f[0]; pid = [int]$f[1]; exe = $f[2]; cls = $f[3]; title = $f[4] } }) }
      'fg'     { $f = [PDWin]::Foreground() -split "`t", 5; $data = if ($f.Count -ge 5) { @{ hwnd = [long]$f[0]; pid = [int]$f[1]; exe = $f[2]; cls = $f[3]; title = $f[4] } } else { $null } }
      'monitors' { $data = @([PDWin]::Monitors() | ForEach-Object { $f = $_ -split "`t"; $w = $f[0] -split ' '; $m = $f[2] -split ' '; @{ work = @([int]$w[0], [int]$w[1], [int]$w[2], [int]$w[3]); primary = ($f[1] -eq '1'); bounds = @([int]$m[0], [int]$m[1], [int]$m[2], [int]$m[3]) } }) }
      'place'  { [PDWin]::Place([long]$req.hwnd, [int]$req.mon, [double]$req.x, [double]$req.y, [double]$req.w, [double]$req.h, [string]$req.mode); $data = $true }
      'wclose' { [PDWin]::Close([long]$req.hwnd); $data = $true }
      'focus'  { [PDWin]::Focus([long]$req.hwnd); $data = $true }
      'wop'    {
        $hw = if ($req.hwnd) { [long]$req.hwnd } else { [PDWin]::Active() }
        switch ([string]$req.op) {
          'minimize' { [PDWin]::Show($hw, 6) }
          'maximize' { if ([PDWin]::IsMax($hw)) { [PDWin]::Show($hw, 9) } else { [PDWin]::Show($hw, 3) } }
          'close'    { [PDWin]::Close($hw) }
          'ontop'    { $data = [PDWin]::ToggleTop($hw) }
          'frac'     { $data = [PDWin]::Frac($hw) }
          default    { throw "unknown window op $($req.op)" }
        }
        if ($null -eq $data) { $data = $hw }
      }
      'audiodevs' { $data = @([PDAudio]::Devices([int]$req.flow) | ForEach-Object { $f = $_ -split "`t"; @{ id = $f[0]; name = $f[1]; isDefault = ($f[2] -eq '1') } }) }
      'audioset'  { [PDAudio]::SetDefault([string]$req.dev); $data = $true }  # not "id": that is the request number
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
