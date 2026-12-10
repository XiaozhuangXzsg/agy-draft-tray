param(
  [string]$ExePath = "$env:LOCALAPPDATA\Programs\antigravity\Antigravity.exe"
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class AgyWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  public static extern int GetWindowTextLength(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  public const int SW_HIDE = 0;
  public const int SW_SHOW = 5;
  public const int SW_RESTORE = 9;
  public const uint WM_CLOSE = 0x0010;

  public static IntPtr FindAntigravityWindow() {
    var pids = new HashSet<uint>();
    foreach (var p in Process.GetProcessesByName("Antigravity")) {
      pids.Add((uint)p.Id);
    }
    if (pids.Count == 0) return IntPtr.Zero;

    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (!pids.Contains(pid)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString();
      if (title.Contains("Antigravity")) {
        found = hWnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

$script:cachedHwnd = [IntPtr]::Zero
$script:isHidden = $false

function Get-TargetWindow {
  if ($script:cachedHwnd -ne [IntPtr]::Zero) {
    $len = [AgyWin32]::GetWindowTextLength($script:cachedHwnd)
    if ($len -gt 0) { return $script:cachedHwnd }
  }
  $h = [AgyWin32]::FindAntigravityWindow()
  if ($h -ne [IntPtr]::Zero) { $script:cachedHwnd = $h }
  return $h
}

function Hide-AntigravityWindow {
  $h = Get-TargetWindow
  if ($h -ne [IntPtr]::Zero) {
    [void][AgyWin32]::ShowWindow($h, [AgyWin32]::SW_HIDE)
    $script:isHidden = $true
    [Console]::Out.WriteLine('{"event":"hidden"}')
    [Console]::Out.Flush()
  }
}

function Show-AntigravityWindow {
  $h = Get-TargetWindow
  if ($h -ne [IntPtr]::Zero) {
    [void][AgyWin32]::ShowWindow($h, [AgyWin32]::SW_SHOW)
    [void][AgyWin32]::ShowWindow($h, [AgyWin32]::SW_RESTORE)
    [void][AgyWin32]::SetForegroundWindow($h)
    $script:isHidden = $false
    [Console]::Out.WriteLine('{"event":"shown"}')
    [Console]::Out.Flush()
  }
}

function Toggle-AntigravityWindow {
  $h = Get-TargetWindow
  if ($h -eq [IntPtr]::Zero) { return }
  if ($script:isHidden -or -not [AgyWin32]::IsWindowVisible($h)) {
    Show-AntigravityWindow
  } else {
    Hide-AntigravityWindow
  }
}

$tray = New-Object System.Windows.Forms.NotifyIcon
if (Test-Path $ExePath) {
  try {
    $tray.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon($ExePath)
  } catch {
    $tray.Icon = [System.Drawing.SystemIcons]::Application
  }
} else {
  $tray.Icon = [System.Drawing.SystemIcons]::Application
}
$tray.Text = "Antigravity Draft & Tray Guard"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$itemShow = New-Object System.Windows.Forms.ToolStripMenuItem("Show / Restore Antigravity")
$itemShow.Add_Click({ Show-AntigravityWindow })
[void]$menu.Items.Add($itemShow)

$itemHide = New-Object System.Windows.Forms.ToolStripMenuItem("Minimize to Tray")
$itemHide.Add_Click({ Hide-AntigravityWindow })
[void]$menu.Items.Add($itemHide)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$itemQuit = New-Object System.Windows.Forms.ToolStripMenuItem("Quit Antigravity")
$itemQuit.Add_Click({
  Show-AntigravityWindow
  [Console]::Out.WriteLine('{"event":"quit_requested"}')
  [Console]::Out.Flush()
})
[void]$menu.Items.Add($itemQuit)

$tray.ContextMenuStrip = $menu
$tray.Add_MouseClick({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Toggle-AntigravityWindow
  }
})

# Poll stdin commands asynchronously on a WinForms timer
$cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$readerRunspace = [runspacefactory]::CreateRunspace()
$readerRunspace.Open()
$psCmd = [powershell]::Create()
$psCmd.Runspace = $readerRunspace
[void]$psCmd.AddScript({
  param($q)
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) {
      $q.Enqueue("exit")
      break
    }
    $q.Enqueue($line.Trim())
  }
}).AddArgument($cmdQueue)
[void]$psCmd.BeginInvoke()

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({
  $cmd = $null
  while ($cmdQueue.TryDequeue([ref]$cmd)) {
    if ($cmd -eq "hide") {
      Hide-AntigravityWindow
    } elseif ($cmd -eq "show") {
      Show-AntigravityWindow
    } elseif ($cmd -eq "toggle") {
      Toggle-AntigravityWindow
    } elseif ($cmd -like "tooltip:*") {
      $txt = $cmd.Substring(8)
      if ($txt.Length -gt 63) { $txt = $txt.Substring(0, 63) }
      $tray.Text = $txt
    } elseif ($cmd -eq "force_close") {
      $h = Get-TargetWindow
      if ($h -ne [IntPtr]::Zero) {
        [void][AgyWin32]::PostMessage($h, [AgyWin32]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
      }
    } elseif ($cmd -eq "exit") {
      $tray.Visible = $false
      $tray.Dispose()
      [System.Windows.Forms.Application]::ExitThread()
      break
    }
  }
})
$timer.Start()

[Console]::Out.WriteLine('{"event":"tray_ready"}')
[Console]::Out.Flush()
[System.Windows.Forms.Application]::Run()
