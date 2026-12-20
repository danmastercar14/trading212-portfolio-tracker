@echo off
title Trading 212 - Allow Android Phone on Home Wi-Fi
echo ==============================================================
echo    Allow Android Phone Access on Home Wi-Fi (Port 3212)
echo ==============================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo [!] Please right-click Allow-Phone-Access.bat and choose:
  echo     "Run as administrator"
  echo.
  echo (Windows requires Administrator permission once to allow port 3212
  echo  on your private home Wi-Fi firewall.)
  echo.
  pause
  exit /b 1
)

netsh advfirewall firewall delete rule name="Trading 212 Portfolio Tracker (Wi-Fi)" >nul 2>&1
netsh advfirewall firewall add rule name="Trading 212 Portfolio Tracker (Wi-Fi)" dir=in action=allow protocol=TCP localport=3212 profile=private

if errorlevel 1 (
  echo.
  echo [!] Could not add the firewall rule.
) else (
  echo.
  echo Done! Your Android phone can now connect on your home Wi-Fi!
  echo Next: open the dashboard on your PC and click "Phone App" at the top
  echo to see your PC's Wi-Fi URL for Android Chrome.
)
echo.
pause
