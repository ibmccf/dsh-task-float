# DSH Task Float - always-on-top panel (Windows, WPF).
#
# Rendered text is NOT hardcoded here: the Host sends every label in its JSON
# state so this file stays pure ASCII (Windows PowerShell 5.1 reads scripts in
# the ANSI code page without a BOM, which would corrupt CJK literals).
#
# Protocol (loopback only, token required):
#   GET  /state?token=...            -> { rev, tone, header, ui, approvals[], running[], empty }
#   POST /decision?token=...         -> body { id, decision: 'allow' | 'deny' }
#
# The window exits by itself when the Host stops answering (DSH quit/restart).

param(
  [Parameter(Mandatory = $true)][int]$Port,
  [Parameter(Mandatory = $true)][string]$Token
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

# Crisp text on scaled displays (PowerShell ships DPI-unaware, WPF does not opt in by itself).
try {
  Add-Type -Namespace Win32 -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
  [void][Win32.Dpi]::SetProcessDPIAware()
} catch {
  # A failed DPI opt-in only costs sharpness.
}

# Foreground-window probe: finished tasks clear once the user is back in DSH.
try {
  Add-Type -Namespace Win32 -Name Foreground -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int pid);
'@
} catch {
  # Without the probe, finished rows simply stay until they expire.
}

$script:base = "http://127.0.0.1:$Port"
$script:token = $Token

$script:failures = 0
$script:lastState = ''
$script:scale = 1.0
$script:bgAlpha = 1.0
$script:width = 340
$script:snapHide = $false
$script:collapsed = $false
$script:lastInteraction = 0
$script:snappedSides = @{ Left = $false; Right = $false; Top = $false; Bottom = $false }
$script:expandedGeometry = $null
$script:lastStatePayload = $null
$script:soundDone = $true
$script:soundApproval = $true
$script:cueInit = $false
$script:seenApprovals = @{}
$script:seenFinished = @{}
$script:lastCueAt = @{ done = 0; approval = 0 }
$script:savedLeft = $null
$script:savedTop = $null
$script:positioned = $false
$script:dshForeground = $null
$script:legacyShapeLogged = $false
$script:finishedCount = 0
$script:prefsDir = $null
$script:prefsPath = $null

# Preference location: prefer per-user app data, fall back to the temp directory.
# A sandboxed Host may deny both; the panel then simply runs with defaults.
function Resolve-PrefsDir {
  $candidates = @()
  if (-not [string]::IsNullOrEmpty($env:LOCALAPPDATA)) { $candidates += (Join-Path $env:LOCALAPPDATA 'dsh-task-float') }
  if (-not [string]::IsNullOrEmpty($env:TEMP)) { $candidates += (Join-Path $env:TEMP 'dsh-task-float') }
  foreach ($dir in $candidates) {
    try {
      New-Item -ItemType Directory -Path $dir -Force -ErrorAction Stop | Out-Null
      $probe = Join-Path $dir 'write-probe.tmp'
      [System.IO.File]::WriteAllText($probe, 'ok', [System.Text.Encoding]::UTF8)
      Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
      return $dir
    } catch {
      continue
    }
  }
  return $null
}

$script:prefsDir = Resolve-PrefsDir
if ($null -ne $script:prefsDir) { $script:prefsPath = Join-Path $script:prefsDir 'panel.json' }

# Diagnosis log for unexpected exits and render failures (best effort).
function Write-Log([string]$message) {
  if ($null -eq $script:prefsDir) { return }
  try {
    $line = ('{0:HH:mm:ss.fff} pid={1} {2}' -f (Get-Date), $PID, $message) + [Environment]::NewLine
    [System.IO.File]::AppendAllText((Join-Path $script:prefsDir 'panel.log'), $line, [System.Text.Encoding]::UTF8)
  } catch { }
}

Write-Log ('start port=' + $Port)

# One window only: a stale instance keeps the named mutex, so a replacement
# spawn waits briefly and then exits instead of stacking a second window.
$script:singleInstance = $null
$acquired = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  try {
    $created = $false
    # One window per profile; a distinct name lets tests run beside the real panel.
$mutexName = 'Local\dsh-task-float-panel'
if (-not [string]::IsNullOrEmpty($env:DSH_TASK_FLOAT_MUTEX)) { $mutexName = $env:DSH_TASK_FLOAT_MUTEX }
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$created)
    if ($created) {
      $script:singleInstance = $mutex
      $acquired = $true
      break
    }
    $mutex.Dispose()
  } catch {
    Write-Log ('mutex unavailable: ' + $_.Exception.Message)
    $acquired = $true
    break
  }
  Start-Sleep -Milliseconds 500
}
if (-not $acquired) {
  Write-Log 'another panel instance still holds the mutex; exiting'
  exit 0
}

# ---------------------------------------------------------------- preferences

function Read-Preferences {
  if ($null -eq $script:prefsPath) { return }
  try {
    if (-not (Test-Path -LiteralPath $script:prefsPath)) { return }
    $saved = Get-Content -LiteralPath $script:prefsPath -Raw | ConvertFrom-Json
    if ($null -ne $saved.scale) {
      $candidate = [double]$saved.scale
      if ($candidate -ge 0.8 -and $candidate -le 1.8) { $script:scale = $candidate }
    }
    if ($null -ne $saved.left -and $null -ne $saved.top) {
      $script:savedLeft = [double]$saved.left
      $script:savedTop = [double]$saved.top
    }
    if ($null -ne $saved.bgAlpha) {
      $candidate = [double]$saved.bgAlpha
      if ($candidate -ge 0.35 -and $candidate -le 1.0) { $script:bgAlpha = $candidate }
    }
    if ($null -ne $saved.width) {
      $candidate = [double]$saved.width
      if ($candidate -ge 240 -and $candidate -le 560) { $script:width = $candidate }
    }
    if ($null -ne $saved.snapHide) { $script:snapHide = [bool]$saved.snapHide }
    if ($null -ne $saved.soundDone) { $script:soundDone = [bool]$saved.soundDone }
    if ($null -ne $saved.soundApproval) { $script:soundApproval = [bool]$saved.soundApproval }
  } catch {
    $script:scale = 1.0
  }
}

Read-Preferences

function Save-Preferences {
  if ($null -eq $script:prefsPath) { return }
  try {
    $payload = @{
      scale = [math]::Round($script:scale, 2)
      left = [math]::Round($window.Left, 0)
      top = [math]::Round($window.Top, 0)
      bgAlpha = [math]::Round($script:bgAlpha, 2)
      width = [math]::Round($script:width, 0)
      snapHide = [bool]$script:snapHide
      soundDone = [bool]$script:soundDone
      soundApproval = [bool]$script:soundApproval
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($script:prefsPath, $payload, [System.Text.Encoding]::UTF8)
  } catch {
    # Preferences are a convenience; never fail the panel for them.
  }
}

# TEMP diagnostics for the settings-drawer visibility investigation.


# --------------------------------------------------------------------- palette

$script:palette = @{
  bg = '#F6F7FA'; card = '#FFFFFF'; fg = '#1B1C20'; sub = '#5C616B'
  border = '#D7DAE2'; hover = '#EAECF2'; accent = '#4F6EF7'
}
try {
  $personalize = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -Name AppsUseLightTheme -ErrorAction Stop
  if ($personalize.AppsUseLightTheme -ne 1) {
    $script:palette = @{
      bg = '#23252C'; card = '#2C2F38'; fg = '#EDEEF2'; sub = '#A2A8B4'
      border = '#3C404B'; hover = '#363A45'; accent = '#6B8AFD'
    }
  }
} catch {
  # A missing theme key keeps the light palette.
}

function Brush([string]$hex) {
  return New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.ColorConverter]::ConvertFromString($hex))
}

# Background-only translucency: the alpha channel belongs to the surface brush,
# so text and icons keep their full opacity.
function Brush-Alpha([string]$hex, [double]$alpha) {
  $color = [System.Windows.Media.ColorConverter]::ConvertFromString($hex)
  $clamped = [math]::Min(1.0, [math]::Max(0.0, $alpha))
  $a = [byte]([math]::Round($clamped * 255))
  return New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromArgb($a, $color.R, $color.G, $color.B))
}

$script:tones = @{ warn = '#E8A838'; ok = '#35C48C'; idle = '#8B8F99' }

# ---------------------------------------------------------------------- window

$window = New-Object System.Windows.Window
$window.Title = 'DSH Task Float'
$window.WindowStyle = 'None'
$window.AllowsTransparency = $true
$window.Background = [System.Windows.Media.Brushes]::Transparent
$window.Topmost = $true
$window.ShowInTaskbar = $false
$window.ResizeMode = 'NoResize'
$window.SizeToContent = 'WidthAndHeight'
$window.WindowStartupLocation = 'Manual'
# Heavier CJK glyphs than the Segoe UI fallback, plus display-mode ClearType so
# small text stays crisp on scaled displays.
$window.FontFamily = New-Object System.Windows.Media.FontFamily 'Microsoft YaHei UI, Microsoft YaHei, Segoe UI'
$window.FontSize = 13
$window.FontWeight = [System.Windows.FontWeights]::Medium
[System.Windows.Media.TextOptions]::SetTextFormattingMode($window, [System.Windows.Media.TextFormattingMode]::Display)
[System.Windows.Media.TextOptions]::SetTextRenderingMode($window, [System.Windows.Media.TextRenderingMode]::ClearType)
# Hidden until the first layout pass knows the real size (avoids a corner flash and
# the off-screen placement a zero width would compute).
$window.Opacity = 0

$root = New-Object System.Windows.Controls.Border
$root.Background = Brush-Alpha $script:palette.bg $script:bgAlpha
$root.BorderBrush = Brush $script:palette.border
$root.BorderThickness = New-Object System.Windows.Thickness 1
$root.CornerRadius = New-Object System.Windows.CornerRadius 13
$root.Padding = New-Object System.Windows.Thickness 10, 8, 10, 9
$root.MinWidth = 220
$root.MaxWidth = 700
$root.LayoutTransform = New-Object System.Windows.Media.ScaleTransform($script:scale, $script:scale)
# The width slider is a VISUAL width: divide out the scale transform so the
# number a user picks matches what they see.
$root.Width = [math]::Round([double]$script:width / [math]::Max(1.0, [double]$script:scale), 0)
$window.Content = $root

function Apply-Width {
  try {
    $root.Width = [math]::Round([double]$script:width / [math]::Max(1.0, [double]$script:scale), 0)
  } catch { }
}

$stack = New-Object System.Windows.Controls.StackPanel

# Collapsed form: a narrow icon strip shown instead of the whole panel.
$script:strip = New-Object System.Windows.Controls.StackPanel
$script:strip.Visibility = 'Collapsed'
$script:strip.HorizontalAlignment = 'Center'
$script:strip.Margin = New-Object System.Windows.Thickness 0, 2, 0, 2

$shell = New-Object System.Windows.Controls.StackPanel
[void]$shell.Children.Add($stack)
[void]$shell.Children.Add($script:strip)
$root.Child = $shell

# Header row: status dot, title + meta, settings and collapse buttons.
$header = New-Object System.Windows.Controls.Grid
$header.Margin = New-Object System.Windows.Thickness 2, 0, 0, 0
$colDot = New-Object System.Windows.Controls.ColumnDefinition
$colDot.Width = [System.Windows.GridLength]::new(14)
$colText = New-Object System.Windows.Controls.ColumnDefinition
$colText.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
$colButtons = New-Object System.Windows.Controls.ColumnDefinition
$colButtons.Width = [System.Windows.GridLength]::Auto
[void]$header.ColumnDefinitions.Add($colDot)
[void]$header.ColumnDefinitions.Add($colText)
[void]$header.ColumnDefinitions.Add($colButtons)

$script:dot = New-Object System.Windows.Shapes.Ellipse
$script:dot.Width = 8
$script:dot.Height = 8
$script:dot.VerticalAlignment = 'Center'
$script:dot.HorizontalAlignment = 'Left'
$script:dot.Fill = Brush $script:tones.idle
[System.Windows.Controls.Grid]::SetColumn($script:dot, 0)
$header.Children.Add($script:dot)

$textStack = New-Object System.Windows.Controls.StackPanel
$textStack.Margin = New-Object System.Windows.Thickness 2, 0, 6, 0
$script:titleText = New-Object System.Windows.Controls.TextBlock
$script:titleText.Text = 'DSH Task Float'
$script:titleText.FontWeight = [System.Windows.FontWeights]::SemiBold
$script:titleText.TextTrimming = 'CharacterEllipsis'
$script:metaText = New-Object System.Windows.Controls.TextBlock
$script:metaText.FontSize = 11
$script:metaText.Foreground = Brush $script:palette.sub
[void]$textStack.Children.Add($script:titleText)
[void]$textStack.Children.Add($script:metaText)
[System.Windows.Controls.Grid]::SetColumn($textStack, 1)
$header.Children.Add($textStack)

$buttons = New-Object System.Windows.Controls.StackPanel
$buttons.Orientation = 'Horizontal'
[System.Windows.Controls.Grid]::SetColumn($buttons, 2)

function New-IconButton {
  param([string]$Glyph, [double]$FontSize = 12)
  $button = New-Object System.Windows.Controls.Button
  $button.Content = $Glyph
  $button.FontSize = $FontSize
  $button.Width = 22
  $button.Height = 22
  $button.Padding = New-Object System.Windows.Thickness 0
  $button.Margin = New-Object System.Windows.Thickness 2, 0, 0, 0
  $button.Background = [System.Windows.Media.Brushes]::Transparent
  $button.Foreground = Brush $script:palette.sub
  $button.BorderThickness = New-Object System.Windows.Thickness 0
  $button.Cursor = [System.Windows.Input.Cursors]::Hand
  return $button
}

$script:settingsButton = New-IconButton -Glyph '...'
$script:collapseButton = New-IconButton -Glyph 'v' -FontSize 11
$script:closeButton = New-IconButton -Glyph 'x' -FontSize 12
[void]$buttons.Children.Add($script:settingsButton)
[void]$buttons.Children.Add($script:collapseButton)
[void]$buttons.Children.Add($script:closeButton)
$header.Children.Add($buttons)
[void]$stack.Children.Add($header)

# Draggable header with screen-edge snapping (buttons keep their own clicks).
$script:draggingHeader = $false
$script:dockedBottom = $false
$script:startCursor = $null
$script:startLeft = 0.0
$script:startTop = 0.0

function Test-InButton {
  param($Source)
  $node = $Source
  while ($null -ne $node) {
    if ($node -is [System.Windows.Controls.Primitives.ButtonBase]) { return $true }
    try {
      $node = [System.Windows.Media.VisualTreeHelper]::GetParent($node)
    } catch {
      return $false
    }
  }
  return $false
}

function Get-SnappedPosition {
  param([double]$Left, [double]$Top)
  $area = [System.Windows.SystemParameters]::WorkArea
  $threshold = 14
  $width = [double]$window.ActualWidth
  $height = [double]$window.ActualHeight
  $snappedLeft = $Left
  $snappedTop = $Top
  $dockedBottom = $false
  if ([math]::Abs($Left - $area.Left) -le $threshold) {
    $snappedLeft = $area.Left
  } elseif ([math]::Abs(($Left + $width) - $area.Right) -le $threshold) {
    $snappedLeft = $area.Right - $width
  }
  if ([math]::Abs($Top - $area.Top) -le $threshold) {
    $snappedTop = $area.Top
  } elseif ([math]::Abs(($Top + $height) - $area.Bottom) -le $threshold) {
    $snappedTop = $area.Bottom - $height
    $dockedBottom = $true
  }
  $script:dockedBottom = $dockedBottom
  $snappedRightEdge = [math]::Abs(($snappedLeft + $width) - $area.Right) -le 1.5 -and [math]::Abs($Left + $width - $area.Right) -le $threshold
  $script:snappedSides = @{
    Left = [math]::Abs($Left - $area.Left) -le $threshold
    Right = $snappedRightEdge
    Top = [math]::Abs($Top - $area.Top) -le $threshold
    Bottom = $dockedBottom
  }
  $snappedLeft = [math]::Min([math]::Max($snappedLeft, $area.Left), [math]::Max($area.Left, $area.Right - $width))
  # Never let the window slide under the taskbar: clamp with the real height.
  $maxTop = [math]::Max($area.Top, $area.Bottom - $height)
  $snappedTop = [math]::Min([math]::Max($snappedTop, $area.Top), $maxTop)
  return @{ Left = $snappedLeft; Top = $snappedTop }
}

# Keep the window inside the work area after the content height changes: a
# bottom-docked window must stay flush with the work-area bottom instead of
# growing down under the taskbar.
function Reflow-Window {
  try { $window.UpdateLayout() } catch { }
  if ($script:collapsed) {
    Anchor-Collapsed
    return
  }
  $area = [System.Windows.SystemParameters]::WorkArea
  $height = [double]$window.ActualHeight
  $width = [double]$window.ActualWidth
  if ($height -le 0 -or $width -le 0) { return }
  if ($script:dockedBottom) {
    $window.Top = $area.Bottom - $height
  } elseif (($window.Top + $height) -gt $area.Bottom) {
    $window.Top = [math]::Max($area.Top, $area.Bottom - $height)
  }
  if (($window.Left + $width) -gt $area.Right) {
    $window.Left = [math]::Max($area.Left, $area.Right - $width)
  }
  if ($window.Left -lt $area.Left) { $window.Left = $area.Left }
  if ($window.Top -lt $area.Top) { $window.Top = $area.Top }
}

$header.Add_MouseLeftButtonDown({
  param($sender, $eventArgs)
  if (Test-InButton $eventArgs.OriginalSource) { return }
  $script:draggingHeader = $true
  # Physical cursor position keeps the drag stable while the window itself moves.
  $script:startCursor = [System.Windows.Forms.Cursor]::Position
  $script:startLeft = $window.Left
  $script:startTop = $window.Top
  [void]$header.CaptureMouse()
})

$header.Add_MouseMove({
  param($sender, $eventArgs)
  if (-not $script:draggingHeader) { return }
  $cursor = [System.Windows.Forms.Cursor]::Position
  $dpi = [System.Windows.Media.VisualTreeHelper]::GetDpi($window)
  $left = $script:startLeft + (($cursor.X - $script:startCursor.X) / [double]$dpi.DpiScaleX)
  $top = $script:startTop + (($cursor.Y - $script:startCursor.Y) / [double]$dpi.DpiScaleY)
  $target = Get-SnappedPosition -Left $left -Top $top
  $window.Left = $target.Left
  $window.Top = $target.Top
})

$header.Add_MouseLeftButtonUp({
  param($sender, $eventArgs)
  if (-not $script:draggingHeader) { return }
  $script:draggingHeader = $false
  [void]$header.ReleaseMouseCapture()
  $target = Get-SnappedPosition -Left $window.Left -Top $window.Top
  $window.Left = $target.Left
  $window.Top = $target.Top
  $script:lastInteraction = [Environment]::TickCount
  Save-Preferences
})

# Settings row: size slider.
# Settings drawer: built now, attached to the window only while opened.
$script:settingsRow = New-Object System.Windows.Controls.StackPanel
$script:settingsOpen = $false
$script:settingsRow.Margin = New-Object System.Windows.Thickness 0, 8, 0, 2
$settingsLabel = New-Object System.Windows.Controls.TextBlock
$settingsLabel.FontSize = 11
$settingsLabel.Foreground = Brush $script:palette.sub
$settingsLabel.Text = ''
$script:settingsLabel = $settingsLabel
$script:hintLabel = New-Object System.Windows.Controls.TextBlock
$script:hintLabel.FontSize = 10
$script:hintLabel.Foreground = Brush $script:palette.sub
$script:hintLabel.Margin = New-Object System.Windows.Thickness 0, 2, 0, 0
$script:scaleSlider = New-Object System.Windows.Controls.Slider
$script:scaleSlider.Minimum = 0.8
$script:scaleSlider.Maximum = 1.8
$script:scaleSlider.TickFrequency = 0.1
$script:scaleSlider.IsSnapToTickEnabled = $true
$script:scaleSlider.Value = $script:scale
$script:scaleSlider.Margin = New-Object System.Windows.Thickness 0, 3, 0, 0
$script:scaleSlider.Add_ValueChanged({
  $script:scale = [math]::Round([double]$script:scaleSlider.Value, 2)
  $root.LayoutTransform = New-Object System.Windows.Media.ScaleTransform($script:scale, $script:scale)
  Apply-Width
  Reflow-Window
  Save-Preferences
})
[void]$script:settingsRow.Children.Add($settingsLabel)
[void]$script:settingsRow.Children.Add($script:scaleSlider)

# Window width: independent of the size scale (fonts stay with the size slider).
$script:widthLabel = New-Object System.Windows.Controls.TextBlock
$script:widthLabel.FontSize = 11
$script:widthLabel.Foreground = Brush $script:palette.sub
$script:widthLabel.Margin = New-Object System.Windows.Thickness 0, 8, 0, 0
$script:widthLabel.Text = ''
$script:widthSlider = New-Object System.Windows.Controls.Slider
$script:widthSlider.Minimum = 240
$script:widthSlider.Maximum = 560
$script:widthSlider.TickFrequency = 20
$script:widthSlider.IsSnapToTickEnabled = $true
$script:widthSlider.Value = $script:width
$script:widthSlider.Margin = New-Object System.Windows.Thickness 0, 3, 0, 0
$script:widthSlider.Add_ValueChanged({
  $script:width = [math]::Round([double]$script:widthSlider.Value, 0)
  Apply-Width
  Reflow-Window
  Save-Preferences
})
[void]$script:settingsRow.Children.Add($script:widthLabel)
[void]$script:settingsRow.Children.Add($script:widthSlider)

# Background opacity: affects panel surface brushes only, never text.
$script:opacityLabel = New-Object System.Windows.Controls.TextBlock
$script:opacityLabel.FontSize = 11
$script:opacityLabel.Foreground = Brush $script:palette.sub
$script:opacityLabel.Margin = New-Object System.Windows.Thickness 0, 8, 0, 0
$script:opacityLabel.Text = ''
$script:opacitySlider = New-Object System.Windows.Controls.Slider
$script:opacitySlider.Minimum = 0.35
$script:opacitySlider.Maximum = 1.0
$script:opacitySlider.TickFrequency = 0.05
$script:opacitySlider.IsSnapToTickEnabled = $true
$script:opacitySlider.Value = $script:bgAlpha
$script:opacitySlider.Margin = New-Object System.Windows.Thickness 0, 3, 0, 0
$script:opacitySlider.Add_ValueChanged({
  $script:bgAlpha = [math]::Round([double]$script:opacitySlider.Value, 2)
  $root.Background = Brush-Alpha $script:palette.bg $script:bgAlpha
  $script:lastState = ''
  Save-Preferences
})
[void]$script:settingsRow.Children.Add($script:opacityLabel)
[void]$script:settingsRow.Children.Add($script:opacitySlider)
# Snap-hide toggle: collapse to the strip after 5 idle seconds on a snapped edge.
$script:snapHideCheck = New-Object System.Windows.Controls.CheckBox
$script:snapHideCheck.FontSize = 11.5
$script:snapHideCheck.Margin = New-Object System.Windows.Thickness 0, 10, 0, 0
$script:snapHideCheck.Foreground = Brush $script:palette.fg
$script:snapHideCheck.Content = ''
$script:snapHideCheck.IsChecked = [bool]$script:snapHide
$script:snapHideCheck.Add_Checked({
  $script:snapHide = $true
  $script:lastInteraction = [Environment]::TickCount
  Save-Preferences
})
$script:snapHideCheck.Add_Unchecked({
  $script:snapHide = $false
  Save-Preferences
  if ($script:collapsed) { Expand-Window }
})
[void]$script:settingsRow.Children.Add($script:snapHideCheck)

# Cue toggles: a short system sound on task completion and on a new approval.
$script:soundDoneCheck = New-Object System.Windows.Controls.CheckBox
$script:soundDoneCheck.FontSize = 11.5
$script:soundDoneCheck.Margin = New-Object System.Windows.Thickness 0, 6, 0, 0
$script:soundDoneCheck.Foreground = Brush $script:palette.fg
$script:soundDoneCheck.Content = ''
$script:soundDoneCheck.IsChecked = [bool]$script:soundDone
$script:soundDoneCheck.Add_Checked({
  $script:soundDone = $true
  Save-Preferences
})
$script:soundDoneCheck.Add_Unchecked({
  $script:soundDone = $false
  Save-Preferences
})
[void]$script:settingsRow.Children.Add($script:soundDoneCheck)

$script:soundApprovalCheck = New-Object System.Windows.Controls.CheckBox
$script:soundApprovalCheck.FontSize = 11.5
$script:soundApprovalCheck.Margin = New-Object System.Windows.Thickness 0, 4, 0, 0
$script:soundApprovalCheck.Foreground = Brush $script:palette.fg
$script:soundApprovalCheck.Content = ''
$script:soundApprovalCheck.IsChecked = [bool]$script:soundApproval
$script:soundApprovalCheck.Add_Checked({
  $script:soundApproval = $true
  Save-Preferences
})
$script:soundApprovalCheck.Add_Unchecked({
  $script:soundApproval = $false
  Save-Preferences
})
[void]$script:settingsRow.Children.Add($script:soundApprovalCheck)

[void]$script:settingsRow.Children.Add($script:hintLabel)

# Scrollable body.
$script:scroll = New-Object System.Windows.Controls.ScrollViewer
$script:scroll.VerticalScrollBarVisibility = 'Auto'
$script:scroll.HorizontalScrollBarVisibility = 'Disabled'
$script:scroll.Margin = New-Object System.Windows.Thickness 0, 6, 0, 0
$script:scroll.MaxHeight = 430
$script:list = New-Object System.Windows.Controls.StackPanel
$script:scroll.Content = $script:list
[void]$stack.Children.Add($script:scroll)

# ---------------------------------------------------------------- interaction

function Send-Decision {
  param([string]$ApprovalId, [string]$Decision)
  if ([string]::IsNullOrEmpty($ApprovalId)) { return }
  $body = @{ id = $ApprovalId; decision = $Decision } | ConvertTo-Json -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  try {
    Invoke-RestMethod -Uri "$script:base/decision?token=$script:token" -Method Post `
      -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 3 | Out-Null
  } catch {
    # A failed decision leaves the row visible; the next poll retries the state.
  }
}

# @returns whether the DSH window currently owns the foreground.
function Test-DshForeground {
  try {
    $hwnd = [Win32.Foreground]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { return $false }
    $processId = 0
    [void][Win32.Foreground]::GetWindowThreadProcessId($hwnd, [ref]$processId)
    if ($processId -le 0) { return $false }
    $name = [System.Diagnostics.Process]::GetProcessById($processId).ProcessName
    return $name -like '*DeepSeek*'
  } catch {
    return $false
  }
}

# Drop finished rows from the Host once the user is back in DSH.
function Send-AckFinished {
  try {
    Invoke-RestMethod -Uri "$script:base/ack-finished?token=$script:token" -Method Post -TimeoutSec 2 | Out-Null
    $script:finishedCount = 0
    $script:lastState = ''
  } catch {
    # The next foreground transition retries.
  }
}

function New-TextBlock {
  param([string]$Text, [double]$Size, [string]$Color, [bool]$Bold = $false, [bool]$Wrap = $false)
  $block = New-Object System.Windows.Controls.TextBlock
  $block.Text = $Text
  $block.FontSize = $Size
  $block.Foreground = Brush $Color
  $block.FontWeight = if ($Bold) { [System.Windows.FontWeights]::SemiBold } else { [System.Windows.FontWeights]::Medium }
  if ($Wrap) { $block.TextWrapping = 'Wrap' }
  return $block
}

function New-ActionButton {
  param([string]$Label, [bool]$Primary)
  $button = New-Object System.Windows.Controls.Button
  $button.Content = $Label
  $button.FontSize = 11.5
  $button.Padding = New-Object System.Windows.Thickness 9, 3, 9, 3
  $button.Margin = New-Object System.Windows.Thickness 0, 0, 6, 0
  $button.Cursor = [System.Windows.Input.Cursors]::Hand
  if ($Primary) {
    $button.Background = Brush $script:palette.accent
    $button.Foreground = [System.Windows.Media.Brushes]::White
    $button.BorderThickness = New-Object System.Windows.Thickness 0
  } else {
    $button.Background = [System.Windows.Media.Brushes]::Transparent
    $button.Foreground = Brush $script:palette.fg
    $button.BorderBrush = Brush $script:palette.border
    $button.BorderThickness = New-Object System.Windows.Thickness 1
  }
  return $button
}

function Add-ApprovalCard {
  param($Approval)
  $card = New-Object System.Windows.Controls.Border
  $card.Background = Brush-Alpha $script:palette.card $script:bgAlpha
  $card.BorderBrush = Brush $script:tones.warn
  $card.BorderThickness = New-Object System.Windows.Thickness 1
  $card.CornerRadius = New-Object System.Windows.CornerRadius 9
  $card.Padding = New-Object System.Windows.Thickness 9, 7, 9, 8
  $card.Margin = New-Object System.Windows.Thickness 0, 0, 0, 6

  $inner = New-Object System.Windows.Controls.StackPanel

  $head = New-Object System.Windows.Controls.StackPanel
  $head.Orientation = 'Horizontal'
  $badge = New-Object System.Windows.Controls.Border
  $badge.Background = Brush $script:tones.warn
  $badge.CornerRadius = New-Object System.Windows.CornerRadius 4
  $badge.Padding = New-Object System.Windows.Thickness 5, 0, 5, 0
  $badge.Margin = New-Object System.Windows.Thickness 0, 0, 6, 0
  $badgeText = New-TextBlock -Text ([string]$Approval.badge) -Size 10 -Color '#1B1C20' -Bold $true
  $badge.Child = $badgeText
  [void]$head.Children.Add($badge)
  [void]$head.Children.Add((New-TextBlock -Text ([string]$Approval.title) -Size 12.5 -Color $script:palette.fg -Bold $true))
  [void]$inner.Children.Add($head)

  if (-not [string]::IsNullOrEmpty([string]$Approval.session)) {
    [void]$inner.Children.Add((New-TextBlock -Text ([string]$Approval.session) -Size 10.5 -Color $script:palette.sub))
  }
  if (-not [string]::IsNullOrEmpty([string]$Approval.detail)) {
    $detail = New-TextBlock -Text ([string]$Approval.detail) -Size 11 -Color $script:palette.sub -Wrap $true
    $detail.Margin = New-Object System.Windows.Thickness 0, 3, 0, 0
    [void]$inner.Children.Add($detail)
  }

  $actions = New-Object System.Windows.Controls.StackPanel
  $actions.Orientation = 'Horizontal'
  $actions.Margin = New-Object System.Windows.Thickness 0, 7, 0, 0
  $allow = New-ActionButton -Label ([string]$Approval.allow) -Primary $true
  $allow.Tag = [string]$Approval.id
  $allow.Add_Click({
    param($sender, $eventArgs)
    # Handler scriptblocks resolve variables at invoke time, so use the sender
    # (a function-local variable like $actions is not captured here).
    try { $sender.Parent.IsEnabled = $false } catch { }
    Send-Decision -ApprovalId ([string]$sender.Tag) -Decision 'allow'
  })
  $deny = New-ActionButton -Label ([string]$Approval.deny) -Primary $false
  $deny.Tag = [string]$Approval.id
  $deny.Add_Click({
    param($sender, $eventArgs)
    try { $sender.Parent.IsEnabled = $false } catch { }
    Send-Decision -ApprovalId ([string]$sender.Tag) -Decision 'deny'
  })
  [void]$actions.Children.Add($allow)
  [void]$actions.Children.Add($deny)
  [void]$inner.Children.Add($actions)

  $card.Child = $inner
  [void]$script:list.Children.Add($card)
}

function Add-RunningRow {
  param($Row, [string]$Tone = 'ok', [double]$Indent = 0)
  $grid = New-Object System.Windows.Controls.Grid
  $grid.Margin = New-Object System.Windows.Thickness($Indent, 2, 0, 2)
  $colDot = New-Object System.Windows.Controls.ColumnDefinition
  $colDot.Width = [System.Windows.GridLength]::new(14)
  $colMain = New-Object System.Windows.Controls.ColumnDefinition
  $colMain.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
  $colTag = New-Object System.Windows.Controls.ColumnDefinition
  $colTag.Width = [System.Windows.GridLength]::Auto
  [void]$grid.ColumnDefinitions.Add($colDot)
  [void]$grid.ColumnDefinitions.Add($colMain)
  [void]$grid.ColumnDefinitions.Add($colTag)

  # Running rows lead with a rotating loading ring; finished rows keep a grey dot.
  if ($Tone -eq 'ok') {
    $spinner = New-Object System.Windows.Shapes.Ellipse
    $spinner.Width = 10
    $spinner.Height = 10
    $spinner.VerticalAlignment = 'Center'
    $spinner.HorizontalAlignment = 'Left'
    $spinner.Stroke = Brush $script:tones.ok
    $spinner.StrokeThickness = 1.6
    $dashes = New-Object System.Windows.Media.DoubleCollection
    [void]$dashes.Add(1.3)
    [void]$dashes.Add(2.4)
    $spinner.StrokeDashArray = $dashes
    $spinner.StrokeDashCap = 'Round'
    $spinner.RenderTransformOrigin = New-Object System.Windows.Point(0.5, 0.5)
    $rotation = New-Object System.Windows.Media.RotateTransform
    $spinner.RenderTransform = $rotation
    $spin = New-Object System.Windows.Media.Animation.DoubleAnimation(0, 360, ([System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(1100))))
    $spin.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $rotation.BeginAnimation([System.Windows.Media.RotateTransform]::AngleProperty, $spin)
    [System.Windows.Controls.Grid]::SetColumn($spinner, 0)
    $grid.Children.Add($spinner)
  } else {
    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = 6
    $dot.Height = 6
    $dot.VerticalAlignment = 'Center'
    $dot.HorizontalAlignment = 'Left'
    if ($script:tones.ContainsKey($Tone)) { $dot.Fill = Brush $script:tones[$Tone] } else { $dot.Fill = Brush $script:tones.ok }
    [System.Windows.Controls.Grid]::SetColumn($dot, 0)
    $grid.Children.Add($dot)
  }

  $texts = New-Object System.Windows.Controls.StackPanel
  $title = New-TextBlock -Text ([string]$Row.title) -Size 12 -Color $script:palette.fg
  $title.TextTrimming = 'CharacterEllipsis'
  [void]$texts.Children.Add($title)
  if (-not [string]::IsNullOrEmpty([string]$Row.detail)) {
    [void]$texts.Children.Add((New-TextBlock -Text ([string]$Row.detail) -Size 10.5 -Color $script:palette.sub))
  }
  [System.Windows.Controls.Grid]::SetColumn($texts, 1)
  $grid.Children.Add($texts)

  if (-not [string]::IsNullOrEmpty([string]$Row.tag)) {
    $tag = New-Object System.Windows.Controls.Border
    $tag.Background = Brush $script:palette.hover
    $tag.CornerRadius = New-Object System.Windows.CornerRadius 4
    $tag.Padding = New-Object System.Windows.Thickness 4, 0, 4, 0
    $tag.VerticalAlignment = 'Center'
    $tag.Child = New-TextBlock -Text ([string]$Row.tag) -Size 9.5 -Color $script:palette.sub
    [System.Windows.Controls.Grid]::SetColumn($tag, 2)
    $grid.Children.Add($tag)
  }
  [void]$script:list.Children.Add($grid)
}

# Workspace row: the tree parent above its tasks.
function Add-GroupHeader {
  param($Group)
  $header = New-TextBlock -Text ([string]$Group.title) -Size 10.5 -Color $script:palette.sub -Bold $true
  $header.Margin = New-Object System.Windows.Thickness 2, 8, 0, 2
  $header.TextTrimming = 'CharacterEllipsis'
  [void]$script:list.Children.Add($header)
}

# ---------------------------------------------------------------------- update

# ---------------------------------------------------------------- snap hide

# @returns whether the window currently sits flush with a work-area edge.
function Test-AnySnappedEdge {
  return [bool]($script:snappedSides.Left -or $script:snappedSides.Right -or $script:snappedSides.Top -or $script:snappedSides.Bottom)
}

# Keep the collapsed strip glued to the edge it was snapped to.
function Anchor-Collapsed {
  try { $window.UpdateLayout() } catch { }
  $area = [System.Windows.SystemParameters]::WorkArea
  $width = [double]$window.ActualWidth * [math]::Max(1.0, [double]$script:scale)
  $height = [double]$window.ActualHeight * [math]::Max(1.0, [double]$script:scale)
  if ($script:snappedSides.Right) { $window.Left = $area.Right - $width }
  elseif ($script:snappedSides.Left) { $window.Left = $area.Left }
  if ($script:snappedSides.Bottom) { $window.Top = $area.Bottom - $height }
  elseif ($script:snappedSides.Top) { $window.Top = $area.Top }
}

# One status glyph per task: amber = pending approval, spinner = running, grey = finished.
function Rebuild-Strip {
  $script:strip.Children.Clear()
  $icons = @()
  $state = $script:lastStatePayload
  if ($null -ne $state) {
    foreach ($approval in @($state.approvals)) { if ($null -ne $approval) { $icons += 'warn' } }
    foreach ($group in @($state.groups)) {
      if ($null -eq $group) { continue }
      foreach ($row in @($group.running)) { if ($null -ne $row) { $icons += 'run' } }
      foreach ($row in @($group.finished)) { if ($null -ne $row) { $icons += 'done' } }
    }
  }
  if ($icons.Count -eq 0) { $icons = @('idle') }
  foreach ($kind in $icons) {
    $glyph = New-Object System.Windows.Controls.Grid
    $glyph.Width = 14
    $glyph.Height = 14
    $glyph.Margin = New-Object System.Windows.Thickness 0, 3, 0, 3
    if ($kind -eq 'run') {
      $spinner = New-Object System.Windows.Shapes.Ellipse
      $spinner.Width = 10
      $spinner.Height = 10
      $spinner.HorizontalAlignment = 'Center'
      $spinner.VerticalAlignment = 'Center'
      $spinner.Stroke = Brush $script:tones.ok
      $spinner.StrokeThickness = 1.6
      $dashes = New-Object System.Windows.Media.DoubleCollection
      [void]$dashes.Add(1.3)
      [void]$dashes.Add(2.4)
      $spinner.StrokeDashArray = $dashes
      $spinner.StrokeDashCap = 'Round'
      $spinner.RenderTransformOrigin = New-Object System.Windows.Point(0.5, 0.5)
      $rotation = New-Object System.Windows.Media.RotateTransform
      $spinner.RenderTransform = $rotation
      $spin = New-Object System.Windows.Media.Animation.DoubleAnimation(0, 360, ([System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(1100))))
      $spin.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
      $rotation.BeginAnimation([System.Windows.Media.RotateTransform]::AngleProperty, $spin)
      $glyph.Children.Add($spinner)
    } else {
      $dot = New-Object System.Windows.Shapes.Ellipse
      $dot.Width = 8
      $dot.Height = 8
      $dot.HorizontalAlignment = 'Center'
      $dot.VerticalAlignment = 'Center'
      $colour = $script:tones.ok
      if ($kind -eq 'warn') { $colour = $script:tones.warn }
      elseif ($kind -eq 'done') { $colour = $script:tones.idle }
      $dot.Fill = Brush $colour
      $glyph.Children.Add($dot)
    }
    [void]$script:strip.Children.Add($glyph)
  }
}

# Shrink the window to the status-only strip, anchored to the snapped edge.
function Collapse-Window {
  if ($script:collapsed) { return }
  if (-not (Test-AnySnappedEdge)) { return }
  $script:expandedGeometry = @{ Left = $window.Left; Top = $window.Top; Width = $root.Width }
  $script:collapsed = $true
  Rebuild-Strip
  $stack.Visibility = 'Collapsed'
  $script:strip.Visibility = 'Visible'
  $root.MinWidth = 0
  $root.Padding = New-Object System.Windows.Thickness 6, 5, 6, 5
  $stripVisual = 32
  $root.Width = [math]::Round($stripVisual / [math]::Max(1.0, [double]$script:scale), 0)
  try { $window.UpdateLayout() } catch { }
  Anchor-Collapsed
  Write-Log 'collapsed to status strip'
}

# Restore the full panel exactly where it was.
function Expand-Window {
  if (-not $script:collapsed) { return }
  $script:collapsed = $false
  $script:strip.Visibility = 'Collapsed'
  $stack.Visibility = 'Visible'
  $root.MinWidth = 220
  $root.Padding = New-Object System.Windows.Thickness 10, 8, 10, 9
  if ($null -ne $script:expandedGeometry) {
    $root.Width = $script:expandedGeometry.Width
    $window.Left = $script:expandedGeometry.Left
    $window.Top = $script:expandedGeometry.Top
  } else {
    Apply-Width
  }
  $script:lastInteraction = [Environment]::TickCount
  $script:lastState = ''
  Write-Log 'restored from status strip'
}

$script:strip.Cursor = [System.Windows.Input.Cursors]::Hand
$script:strip.Add_MouseLeftButtonDown({
  param($sender, $eventArgs)
  Expand-Window
})
# Belt and braces: any click on the collapsed window restores it.
$window.Add_MouseLeftButtonDown({
  param($sender, $eventArgs)
  if ($script:collapsed) { Expand-Window }
})
# ---------------------------------------------------------------- cues

# @returns a playable WAV path for one cue kind, or $null when none exists.
function Resolve-CuePath([string]$kind) {
  $media = Join-Path $env:WINDIR 'Media'
  if ($kind -eq 'done') { $names = @('chimes.wav', 'ding.wav', 'notify.wav') }
  else { $names = @('Windows Notify System Generic.wav', 'notify.wav', 'ding.wav') }
  foreach ($name in $names) {
    $candidate = Join-Path $media $name
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

# Play one short cue asynchronously; failures only cost the sound.
function Play-Cue([string]$kind) {
  try {
    $now = [Environment]::TickCount
    $last = [int]$script:lastCueAt[$kind]
    if (($now - $last) -lt 700) { return }
    $script:lastCueAt[$kind] = $now
    $cuePath = Resolve-CuePath $kind
    if ($null -ne $cuePath) {
      $player = New-Object System.Media.SoundPlayer $cuePath
      $player.Play()
      Write-Log ('cue ' + $kind + ' ' + (Split-Path -Leaf $cuePath))
    } else {
      if ($kind -eq 'done') { [System.Media.SystemSounds]::Asterisk.Play() } else { [System.Media.SystemSounds]::Exclamation.Play() }
      Write-Log ('cue ' + $kind + ' (system sound)')
    }
  } catch {
    Write-Log ('cue failed: ' + $_.Exception.Message)
  }
}

# Compare the current payload with the previous one and ring for new events.
function Note-CueEvents($state) {
  $approvalIds = @()
  foreach ($approval in @($state.approvals)) {
    if ($null -ne $approval -and $null -ne $approval.id) { $approvalIds += [string]$approval.id }
  }
  $finishedIds = @()
  foreach ($group in @($state.groups)) {
    if ($null -eq $group) { continue }
    foreach ($row in @($group.finished)) {
      if ($null -ne $row -and $null -ne $row.id) { $finishedIds += [string]$row.id }
    }
  }
  if (-not $script:cueInit) {
    foreach ($id in $approvalIds) { $script:seenApprovals[$id] = $true }
    foreach ($id in $finishedIds) { $script:seenFinished[$id] = $true }
    $script:cueInit = $true
    return
  }
  $newApproval = $false
  foreach ($id in $approvalIds) {
    if (-not $script:seenApprovals.ContainsKey($id)) {
      $script:seenApprovals[$id] = $true
      $newApproval = $true
    }
  }
  $newDone = $false
  foreach ($id in $finishedIds) {
    if (-not $script:seenFinished.ContainsKey($id)) {
      $script:seenFinished[$id] = $true
      $newDone = $true
    }
  }
  if ($newApproval -and $script:soundApproval) { Play-Cue 'approval' }
  if ($newDone -and $script:soundDone) { Play-Cue 'done' }
  if ($script:seenFinished.Count -gt 200) {
    $script:seenFinished = @{}
    foreach ($id in $finishedIds) { $script:seenFinished[$id] = $true }
  }
}
function Update-Panel {
  if (-not $script:positioned) { [void](Position-Window) }
  $state = $null
  try {
    $state = Invoke-RestMethod -Uri "$script:base/state?token=$script:token" -TimeoutSec 2
    $script:failures = 0
  } catch {
    $script:failures = $script:failures + 1
    if ($script:failures -eq 1 -or ($script:failures % 12) -eq 0) {
      Write-Log ('poll failed ' + $script:failures + ' time(s): ' + $_.Exception.Message)
    }
    if ($script:failures -ge 24) {
      Write-Log 'giving up after 24 failed polls'
      $window.Close()
    }
    return
  }
  if ($null -eq $state) { return }

  $approvals = @($state.approvals)
  $groups = @($state.groups)
  $finishedTotal = 0
  foreach ($group in $groups) { $finishedTotal += @($group.finished).Count }

  # Compatibility: an older Host sends flat `running`/`finished` rows instead of
  # grouped ones. Render them as one unnamed group instead of an empty body.
  if ($groups.Count -eq 0) {
    $flatRunning = @(@($state.running) | Where-Object { $null -ne $_ })
    $flatFinished = @(@($state.finished) | Where-Object { $null -ne $_ })
    if ($flatRunning.Count -gt 0 -or $flatFinished.Count -gt 0) {
      $groups = @([pscustomobject]@{ title = ''; running = $flatRunning; finished = $flatFinished })
      $finishedTotal = $flatFinished.Count
      if (-not $script:legacyShapeLogged) {
        $script:legacyShapeLogged = $true
        Write-Log 'state has no groups; rendering flat rows (Host/sidecar code generations differ)'
      }
    }
  }
  $script:finishedCount = $finishedTotal
  $script:lastStatePayload = $state
  if ($null -ne $script:snapHideCheck) {
    $label = [string]$state.ui.snapHide
    if ([string]::IsNullOrEmpty($label)) { $label = 'Snap hide' }
    $script:snapHideCheck.Content = $label
    $script:snapHideCheck.ToolTip = [string]$state.ui.snapHideHint
  }
  if ($null -ne $script:soundDoneCheck) {
    $doneLabel = [string]$state.ui.soundDone
    if ([string]::IsNullOrEmpty($doneLabel)) { $doneLabel = 'Done sound' }
    $script:soundDoneCheck.Content = $doneLabel
  }
  if ($null -ne $script:soundApprovalCheck) {
    $approvalLabel = [string]$state.ui.soundApproval
    if ([string]::IsNullOrEmpty($approvalLabel)) { $approvalLabel = 'Approval sound' }
    $script:soundApprovalCheck.Content = $approvalLabel
    $script:soundApprovalCheck.ToolTip = [string]$state.ui.soundHint
  }
  Note-CueEvents $state

  # Finished rows clear when the user comes back to the DSH window (not before).
  $foreground = Test-DshForeground
  if ($null -eq $script:dshForeground) {
    $script:dshForeground = $foreground
  } elseif ($foreground -and -not $script:dshForeground) {
    $script:dshForeground = $true
    if ($script:finishedCount -gt 0) { Send-AckFinished }
  } else {
    $script:dshForeground = $foreground
  }

  $script:titleText.Text = [string]$state.header.title
  $script:metaText.Text = [string]$state.header.meta
  $tone = [string]$state.tone
  if ($script:tones.ContainsKey($tone)) {
    $script:dot.Fill = Brush $script:tones[$tone]
  }
  $script:settingsLabel.Text = ([string]$state.ui.size) + ' ' + ([math]::Round($script:scale * 100)) + '%'
  $script:widthLabel.Text = ([string]$state.ui.width) + ' ' + ([math]::Round($script:width)) + 'px'
  $script:opacityLabel.Text = ([string]$state.ui.opacity) + ' ' + ([math]::Round($script:bgAlpha * 100)) + '%'
  $script:hintLabel.Text = [string]$state.ui.hint

  if ($script:collapsed) {
    Rebuild-Strip
    Reflow-Window
    return
  }

  # Change detection: rebuild only when the rendered content differs.
  $fingerprint = $state.rev.ToString() + '|' + $script:scale.ToString('0.00') + '|' + ([string]$state.header.meta)
  foreach ($approval in $approvals) { $fingerprint += '|a:' + $approval.id + ':' + $approval.title + ':' + $approval.detail }
  foreach ($group in $groups) {
    $fingerprint += '|g:' + $group.title
    foreach ($row in @($group.running)) { $fingerprint += '|r:' + $row.title + ':' + $row.detail }
    foreach ($row in @($group.finished)) { $fingerprint += '|f:' + $row.title + ':' + $row.detail }
  }
  if ($fingerprint -eq $script:lastState) { return }
  $script:lastState = $fingerprint

  $script:list.Children.Clear()
  foreach ($approval in $approvals) { Add-ApprovalCard -Approval $approval }
  foreach ($group in $groups) {
    $runningRows = @($group.running)
    $finishedRows = @($group.finished)
    if ($runningRows.Count -eq 0 -and $finishedRows.Count -eq 0) { continue }
    if (-not [string]::IsNullOrEmpty([string]$group.title)) { Add-GroupHeader -Group $group }
    foreach ($row in $runningRows) { Add-RunningRow -Row $row -Indent 12 }
    foreach ($row in $finishedRows) { Add-RunningRow -Row $row -Tone 'idle' -Indent 12 }
  }
  if ($approvals.Count -eq 0 -and $groups.Count -eq 0) {
    $empty = New-TextBlock -Text ([string]$state.empty) -Size 11 -Color $script:palette.sub
    $empty.HorizontalAlignment = 'Center'
    $empty.Margin = New-Object System.Windows.Thickness 0, 6, 0, 4
    [void]$script:list.Children.Add($empty)
  }
  Reflow-Window
}

function Open-Settings {
  if ($script:settingsOpen) { return }
  [void]$stack.Children.Insert(1, $script:settingsRow)
  $script:settingsOpen = $true
  Reflow-Window
}

function Close-Settings {
  if (-not $script:settingsOpen) { return }
  [void]$stack.Children.Remove($script:settingsRow)
  $script:settingsOpen = $false
  Reflow-Window
}

$script:settingsButton.Add_Click({
  if ($script:settingsOpen) { Close-Settings } else { Open-Settings }
})

$script:collapseButton.Add_Click({
  if ($script:scroll.Visibility -eq 'Collapsed') {
    $script:scroll.Visibility = 'Visible'
    $script:collapseButton.Content = 'v'
  } else {
    $script:scroll.Visibility = 'Collapsed'
    $script:collapseButton.Content = '>'
  }
  Reflow-Window
})

# Close: tell the Host to hand approvals back, then end this window.
$script:closeButton.Add_Click({
  try {
    Invoke-RestMethod -Uri "$script:base/close?token=$script:token" -Method Post -TimeoutSec 2 | Out-Null
  } catch {
    # The Host may already be gone; closing the window is still the right move.
  }
  $window.Close()
})

# ------------------------------------------------------------------- run loop

function Refresh-SnapEdges {
  try {
    $area = [System.Windows.SystemParameters]::WorkArea
    $width = [double]$window.ActualWidth * [math]::Max(1.0, [double]$script:scale)
    $height = [double]$window.ActualHeight * [math]::Max(1.0, [double]$script:scale)
    # WPF rounds window placement (a few DIPs at 200% scaling), so stay generous.
    $tolerance = 6
    $script:snappedSides = @{
      Left = [math]::Abs($window.Left - $area.Left) -le $tolerance
      Right = [math]::Abs(($window.Left + $width) - $area.Right) -le $tolerance
      Top = [math]::Abs($window.Top - $area.Top) -le $tolerance
      Bottom = [math]::Abs(($window.Top + $height) - $area.Bottom) -le $tolerance
    }
  } catch { }
}

function Position-Window {
  try { $window.UpdateLayout() } catch { }
  $width = [double]$window.ActualWidth
  $height = [double]$window.ActualHeight
  $area = [System.Windows.SystemParameters]::WorkArea
  if ($width -le 0) { $width = 360 }
  if ($height -le 0) { $height = 90 }
  if ($null -ne $script:savedLeft -and $null -ne $script:savedTop) {
    $left = [double]$script:savedLeft
    $top = [double]$script:savedTop
  } else {
    $left = $area.Right - $width - 24
    $top = $area.Top + 96
  }
  $maxLeft = [math]::Max($area.Left + 4, $area.Right - $width - 4)
  $maxTop = [math]::Max($area.Top + 4, $area.Bottom - $height)
  $window.Left = [math]::Min([math]::Max($left, $area.Left + 4), $maxLeft)
  $window.Top = [math]::Min([math]::Max($top, $area.Top + 4), $maxTop)
  $window.Opacity = 1
  $script:positioned = $true
  $script:lastInteraction = [Environment]::TickCount
  try { $window.UpdateLayout() } catch { }
  Refresh-SnapEdges
}

$window.Add_Loaded({
  [void](Position-Window)
  Update-Panel
})

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(500)
$timer.Add_Tick({
  try {
    Update-Panel
  } catch {
    Write-Log ('tick error: ' + $_.Exception.Message + ' @ ' + $_.ScriptStackTrace)
  }
})
$timer.Start()

# Snap-hide: track pointer activity, collapse after 5 idle seconds on a snapped edge.
$markInteraction = { $script:lastInteraction = [Environment]::TickCount }
$root.Add_MouseMove($markInteraction)
$root.Add_MouseDown($markInteraction)
$root.Add_MouseUp($markInteraction)
$root.Add_MouseWheel($markInteraction)
$script:lastInteraction = [Environment]::TickCount

$script:hideTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:hideTimer.Interval = [TimeSpan]::FromMilliseconds(800)
$script:hideTimer.Add_Tick({
  try {
    if (-not $script:snapHide -or $script:collapsed) { return }
    if ($script:settingsOpen -or $script:draggingHeader) {
      $script:lastInteraction = [Environment]::TickCount
      return
    }
    if (-not (Test-AnySnappedEdge)) { return }
    if (([Environment]::TickCount - $script:lastInteraction) -ge 5000) { Collapse-Window }
  } catch {
    Write-Log ('snap-hide tick error: ' + $_.Exception.Message)
  }
})
$script:hideTimer.Start()

$window.Add_Closed({
  $timer.Stop()
  if ($null -ne $script:hideTimer) { $script:hideTimer.Stop() }
  Write-Log 'window closed'
})

# Capture dispatcher-level failures instead of letting them tear the window down.
try {
  $window.Dispatcher.add_UnhandledException({
    param($sender, $eventArgs)
    Write-Log ('UNHANDLED ' + $eventArgs.Exception.GetType().Name + ': ' + $eventArgs.Exception.Message + ' @ ' + $eventArgs.Exception.StackTrace)
    $eventArgs.Handled = $true
  })
} catch {
  Write-Log ('cannot hook unhandled exceptions: ' + $_.Exception.Message)
}

[void]$window.Show()
[System.Windows.Threading.Dispatcher]::Run()
