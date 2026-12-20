# One-step Windows installer for Trading 212 Live Portfolio Tracker
$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "   Trading 212 Live Portfolio Tracker - Windows Installer" -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host ""

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user"
}

# 1. Ensure Node.js is installed
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Installing Node.js (LTS)..." -ForegroundColor Yellow
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
} else {
  Write-Host "Node.js found: $(node -v)" -ForegroundColor Green
}

# 2. Ensure Git is installed (for automatic updates on every launch)
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Host "Installing Git (for automatic dashboard updates)..." -ForegroundColor Yellow
  winget install --id Git.Git -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
} else {
  Write-Host "Git found: $(git --version)" -ForegroundColor Green
}

# 3. Clone or update into user home folder
$installDir = Join-Path $env:USERPROFILE "Trading212-Portfolio-Tracker"
$repoUrl = "https://github.com/danmastercar14/trading212-portfolio-tracker.git"

if (Test-Path (Join-Path $installDir ".git")) {
  Write-Host "Updating existing installation in $installDir..." -ForegroundColor Yellow
  git -C $installDir pull --ff-only
} else {
  Write-Host "Downloading Trading 212 Portfolio Tracker to $installDir..." -ForegroundColor Yellow
  git clone $repoUrl $installDir
}

# 4. Create Desktop Shortcut
$desktopPath = [Environment]::GetFolderPath("Desktop")
$shortcutPath = Join-Path $desktopPath "Trading 212 Portfolio Tracker.lnk"
$shell = New-Object -COM WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $installDir "Start-Portfolio-Tracker.bat"
$shortcut.WorkingDirectory = $installDir
$shortcut.Description = "Launch Trading 212 Live Portfolio Tracker"
$shortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,21"
$shortcut.Save()

Write-Host ""
Write-Host "Installed to: $installDir" -ForegroundColor Green
Write-Host "Desktop shortcut created: Trading 212 Portfolio Tracker" -ForegroundColor Green
Write-Host ""
Write-Host "Launching first-time setup now..." -ForegroundColor Cyan
Start-Process -FilePath (Join-Path $installDir "Start-Portfolio-Tracker.bat") -WorkingDirectory $installDir
