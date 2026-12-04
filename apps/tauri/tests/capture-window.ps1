param([string]$Title, [int]$Width = 540, [int]$Height = 340, [switch]$FullCanvas)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$window = New-Object System.Windows.Forms.Form
$window.Text = $Title
$window.StartPosition = 'Manual'
$window.Location = New-Object System.Drawing.Point(8, 8)
if ($FullCanvas) {
    $window.FormBorderStyle = 'None'
    $window.Location = New-Object System.Drawing.Point(0, 0)
} else {
    $window.TopMost = $true
}
$window.Size = New-Object System.Drawing.Size($Width, $Height)
$label = New-Object System.Windows.Forms.Label
$label.Dock = 'Fill'
$label.TextAlign = 'MiddleCenter'
$label.Font = New-Object System.Drawing.Font('Segoe UI', 28)
$window.Controls.Add($label)
$start = [Diagnostics.Stopwatch]::StartNew()
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 16
$timer.Add_Tick({
    $label.Text = 'GameShare Capture Fixture ' + $start.ElapsedMilliseconds
    $label.BackColor = [Drawing.Color]::FromArgb([int]($start.ElapsedMilliseconds % 210), 110, 215)
})
$timer.Start()
[System.Windows.Forms.Application]::Run($window)
$timer.Dispose()
$window.Dispose()
