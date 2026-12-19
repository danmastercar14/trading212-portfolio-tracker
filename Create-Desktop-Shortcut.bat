@echo off
title Create Desktop Shortcut
cd /d "%~dp0"

set "VBS=%TEMP%\t212_shortcut.vbs"
> "%VBS%" echo Set ws = CreateObject("WScript.Shell")
>> "%VBS%" echo Set sc = ws.CreateShortcut(ws.SpecialFolders("Desktop") ^& "\Trading 212 Portfolio Tracker.lnk")
>> "%VBS%" echo sc.TargetPath = "%~dp0Start-Portfolio-Tracker.bat"
>> "%VBS%" echo sc.WorkingDirectory = "%~dp0"
>> "%VBS%" echo sc.Description = "Launch Trading 212 Live Portfolio Tracker"
>> "%VBS%" echo sc.IconLocation = "%SystemRoot%\System32\shell32.dll,21"
>> "%VBS%" echo sc.Save

cscript //nologo "%VBS%"
del "%VBS%" >nul 2>&1

echo.
echo Desktop shortcut "Trading 212 Portfolio Tracker" created!
echo You can now double-click it straight from your Desktop anytime.
echo.
pause
