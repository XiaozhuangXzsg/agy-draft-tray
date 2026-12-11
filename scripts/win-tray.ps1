param(
  [string]$ExePath = "$env:LOCALAPPDATA\Programs\antigravity\Antigravity.exe"
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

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
$script:state = @{
  autoRestore = $true
  closeGuard = $true
  cdpConnected = $false
  draftCount = 0
}

function Emit-Event($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Get-TargetWindow {
  if ($script:cachedHwnd -ne [IntPtr]::Zero) {
    $len = [AgyWin32]::GetWindowTextLength($script:cachedHwnd)
    if ($len -gt 0) { return $script:cachedHwnd }
  }
  $h = [AgyWin32]::FindAntigravityWindow()
  if ($h -ne [IntPtr]::Zero) { $script:cachedHwnd = $h }
  return $h
}

function Is-TargetVisible {
  $h = Get-TargetWindow
  if ($h -eq [IntPtr]::Zero) { return (-not $script:isHidden) }
  return (-not $script:isHidden) -and [AgyWin32]::IsWindowVisible($h)
}

function Hide-AntigravityWindow {
  $h = Get-TargetWindow
  if ($h -ne [IntPtr]::Zero) {
    [void][AgyWin32]::ShowWindow($h, [AgyWin32]::SW_HIDE)
    $script:isHidden = $true
    Emit-Event @{ event = "hidden" }
  }
}

function Show-AntigravityWindow {
  $h = Get-TargetWindow
  if ($h -ne [IntPtr]::Zero) {
    [void][AgyWin32]::ShowWindow($h, [AgyWin32]::SW_SHOW)
    [void][AgyWin32]::ShowWindow($h, [AgyWin32]::SW_RESTORE)
    [void][AgyWin32]::SetForegroundWindow($h)
    $script:isHidden = $false
    Emit-Event @{ event = "shown" }
  }
}

function Toggle-AntigravityWindow {
  if (Is-TargetVisible) {
    Hide-AntigravityWindow
  } else {
    Show-AntigravityWindow
  }
}

# Build Antigravity-styled dark WPF context menu window
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        SizeToContent="WidthAndHeight"
        ResizeMode="NoResize"
        FontFamily="Segoe UI, Inter, -apple-system, sans-serif">
  <Window.Resources>
    <Style x:Key="MenuBtn" TargetType="Button">
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Foreground" Value="#ECEEF2"/>
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="Padding" Value="10,7"/>
      <Setter Property="HorizontalContentAlignment" Value="Stretch"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Bd" Background="{TemplateBinding Background}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="Bd" Property="Background" Value="#222733"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="Bd" Property="Background" Value="#2B3140"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="DangerBtn" TargetType="Button" BasedOn="{StaticResource MenuBtn}">
      <Setter Property="Foreground" Value="#F87171"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Bd" Background="{TemplateBinding Background}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="Bd" Property="Background" Value="#2D1A1E"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="Bd" Property="Background" Value="#3B2026"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Border Margin="10" Background="#F513151B" BorderBrush="#2A2F3D" BorderThickness="1" CornerRadius="10" Width="236">
    <Border.Effect>
      <DropShadowEffect Color="#000000" BlurRadius="16" ShadowDepth="4" Opacity="0.55"/>
    </Border.Effect>
    <StackPanel Margin="6">
      <!-- Minimal Header Status -->
      <Grid Margin="10,6,10,6">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <Ellipse x:Name="StatusDot" Width="7" Height="7" Fill="#6B7280" VerticalAlignment="Center" Margin="0,0,7,0"/>
        <TextBlock Grid.Column="1" Text="Antigravity" Foreground="#F3F4F6" FontSize="12" FontWeight="SemiBold" VerticalAlignment="Center"/>
        <TextBlock x:Name="DraftBadge" Grid.Column="2" Text="0 unsent" Foreground="#9CA3AF" FontSize="11" VerticalAlignment="Center"/>
      </Grid>

      <Border Height="1" Background="#222632" Margin="4,2,4,4"/>

      <!-- Dynamic Show / Hide -->
      <Button x:Name="BtnToggleWindow" Style="{StaticResource MenuBtn}">
        <Grid>
          <TextBlock x:Name="TxtToggleWindow" Text="Minimize to Tray" FontSize="12.5" VerticalAlignment="Center"/>
        </Grid>
      </Button>

      <!-- Auto-Restore Switch -->
      <Button x:Name="BtnAutoRestore" Style="{StaticResource MenuBtn}">
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock Text="Auto-Restore Drafts" FontSize="12.5" VerticalAlignment="Center"/>
          <Border x:Name="PillAutoRestore" Grid.Column="1" Width="28" Height="16" CornerRadius="8" Background="#34D399" VerticalAlignment="Center">
            <Ellipse x:Name="KnobAutoRestore" Width="12" Height="12" Fill="#FFFFFF" HorizontalAlignment="Right" Margin="2"/>
          </Border>
        </Grid>
      </Button>

      <!-- Close Guard Switch -->
      <Button x:Name="BtnCloseGuard" Style="{StaticResource MenuBtn}">
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock Text="Close Guard" FontSize="12.5" VerticalAlignment="Center"/>
          <Border x:Name="PillCloseGuard" Grid.Column="1" Width="28" Height="16" CornerRadius="8" Background="#34D399" VerticalAlignment="Center">
            <Ellipse x:Name="KnobCloseGuard" Width="12" Height="12" Fill="#FFFFFF" HorizontalAlignment="Right" Margin="2"/>
          </Border>
        </Grid>
      </Button>

      <!-- Open Drafts -->
      <Button x:Name="BtnOpenDrafts" Style="{StaticResource MenuBtn}">
        <Grid>
          <TextBlock Text="Open Drafts" FontSize="12.5" VerticalAlignment="Center"/>
        </Grid>
      </Button>

      <Border Height="1" Background="#222632" Margin="4,4,4,4"/>

      <!-- Quit -->
      <Button x:Name="BtnQuit" Style="{StaticResource DangerBtn}">
        <Grid>
          <TextBlock Text="Quit Antigravity" FontSize="12.5" FontWeight="Medium" VerticalAlignment="Center"/>
        </Grid>
      </Button>
    </StackPanel>
  </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$menuWin = [Windows.Markup.XamlReader]::Load($reader)

$statusDot = $menuWin.FindName("StatusDot")
$draftBadge = $menuWin.FindName("DraftBadge")
$btnToggleWindow = $menuWin.FindName("BtnToggleWindow")
$txtToggleWindow = $menuWin.FindName("TxtToggleWindow")
$btnAutoRestore = $menuWin.FindName("BtnAutoRestore")
$pillAutoRestore = $menuWin.FindName("PillAutoRestore")
$knobAutoRestore = $menuWin.FindName("KnobAutoRestore")
$btnCloseGuard = $menuWin.FindName("BtnCloseGuard")
$pillCloseGuard = $menuWin.FindName("PillCloseGuard")
$knobCloseGuard = $menuWin.FindName("KnobCloseGuard")
$btnOpenDrafts = $menuWin.FindName("BtnOpenDrafts")
$btnQuit = $menuWin.FindName("BtnQuit")

$brushConverter = New-Object System.Windows.Media.BrushConverter

function Set-SwitchVisual($pill, $knob, [bool]$on) {
  if ($on) {
    $pill.Background = $brushConverter.ConvertFromString("#10B981")
    $knob.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
  } else {
    $pill.Background = $brushConverter.ConvertFromString("#374151")
    $knob.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
  }
}

function Refresh-MenuVisuals {
  if (Is-TargetVisible) {
    $txtToggleWindow.Text = "Minimize to Tray"
  } else {
    $txtToggleWindow.Text = "Show Antigravity"
  }

  $dotHex = if ($script:state.cdpConnected) { "#34D399" } else { "#6B7280" }
  $statusDot.Fill = $brushConverter.ConvertFromString($dotHex)
  $n = [int]$script:state.draftCount
  $draftBadge.Text = if ($n -eq 1) { "1 unsent" } else { "$n unsent" }

  Set-SwitchVisual $pillAutoRestore $knobAutoRestore ([bool]$script:state.autoRestore)
  Set-SwitchVisual $pillCloseGuard $knobCloseGuard ([bool]$script:state.closeGuard)
}

function Show-AntigravityMenu {
  Refresh-MenuVisuals
  $cursor = [System.Windows.Forms.Cursor]::Position
  $screen = [System.Windows.Forms.Screen]::FromPoint($cursor)
  $work = $screen.WorkingArea

  $source = [System.Windows.PresentationSource]::FromVisual($menuWin)
  $dpiX = 1.0; $dpiY = 1.0
  if ($source -and $source.CompositionTarget) {
    $dpiX = $source.CompositionTarget.TransformToDevice.M11
    $dpiY = $source.CompositionTarget.TransformToDevice.M22
  }

  $menuWin.UpdateLayout()
  $w = if ($menuWin.ActualWidth -gt 0) { $menuWin.ActualWidth } else { 256 }
  $h = if ($menuWin.ActualHeight -gt 0) { $menuWin.ActualHeight } else { 260 }

  $cx = $cursor.X / $dpiX
  $cy = $cursor.Y / $dpiY
  $waLeft = $work.Left / $dpiX
  $waTop = $work.Top / $dpiY
  $waRight = $work.Right / $dpiX
  $waBottom = $work.Bottom / $dpiY

  $left = $cx - ($w / 2)
  if ($left + $w -gt $waRight) { $left = $waRight - $w - 4 }
  if ($left -lt $waLeft) { $left = $waLeft + 4 }

  $top = $cy - $h + 6
  if ($top -lt $waTop) { $top = $cy + 4 }
  if ($top + $h -gt $waBottom) { $top = $waBottom - $h - 4 }

  $menuWin.Left = $left
  $menuWin.Top = $top
  $menuWin.Show()
  [void]$menuWin.Activate()
}

$menuWin.Add_Deactivated({
  $menuWin.Hide()
})

$menuWin.Add_KeyDown({
  param($s, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::Escape) {
    $menuWin.Hide()
  }
})

$btnToggleWindow.Add_Click({
  $menuWin.Hide()
  Toggle-AntigravityWindow
})

$btnAutoRestore.Add_Click({
  $script:state.autoRestore = -not [bool]$script:state.autoRestore
  Set-SwitchVisual $pillAutoRestore $knobAutoRestore $script:state.autoRestore
  Emit-Event @{ event = "toggle_setting"; key = "autoRestore"; value = [bool]$script:state.autoRestore }
})

$btnCloseGuard.Add_Click({
  $script:state.closeGuard = -not [bool]$script:state.closeGuard
  Set-SwitchVisual $pillCloseGuard $knobCloseGuard $script:state.closeGuard
  Emit-Event @{ event = "toggle_setting"; key = "closeGuard"; value = [bool]$script:state.closeGuard }
})

$btnOpenDrafts.Add_Click({
  $menuWin.Hide()
  Show-AntigravityWindow
  Emit-Event @{ event = "open_drafts" }
})

$btnQuit.Add_Click({
  $menuWin.Hide()
  Show-AntigravityWindow
  Emit-Event @{ event = "quit_requested" }
})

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

$tray.Add_MouseUp({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    if ($menuWin.IsVisible) { $menuWin.Hide() }
    Toggle-AntigravityWindow
  } elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
    Show-AntigravityMenu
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
    } elseif ($cmd -like "sync:*") {
      try {
        $payload = $cmd.Substring(5) | ConvertFrom-Json
        if ($null -ne $payload.autoRestore) { $script:state.autoRestore = [bool]$payload.autoRestore }
        if ($null -ne $payload.closeGuard) { $script:state.closeGuard = [bool]$payload.closeGuard }
        if ($null -ne $payload.cdpConnected) { $script:state.cdpConnected = [bool]$payload.cdpConnected }
        if ($null -ne $payload.draftCount) { $script:state.draftCount = [int]$payload.draftCount }
        if ($menuWin.IsVisible) { Refresh-MenuVisuals }
      } catch {}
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
      $menuWin.Close()
      $tray.Visible = $false
      $tray.Dispose()
      [System.Windows.Forms.Application]::ExitThread()
      break
    }
  }
})
$timer.Start()

Emit-Event @{ event = "tray_ready" }
[System.Windows.Forms.Application]::Run()
