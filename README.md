# Trading 212 Live Portfolio Tracker

A zero-dependency, read-only live stock portfolio dashboard for **Trading 212** supporting **Stocks ISA**, **Invest**, and a seamless **Combined (`Both`)** view.

## Features

- **Live Multi-Account Sync**: Real-time polling for Stocks ISA, Invest, or Both combined (with ISA vs. Invest breakdown in allocations & positions).
- **Interactive Charts & Timeframes**: `1m`–`1h` intraday candles, **24-hour UK Day View (`1D` · `00:00–24:00 UK` · `1m` candlesticks)**, `1W`, `1M`, `3M`, **`YTD`**, `1Y`, and `ALL` — with seamless dragging back across your entire multi-year history.
- **Monthly & Daily P&L Heatmaps**: Realised & total mark-to-market views with clickable day drill-down.
- **Read-Only & Private**: Strictly `GET`-only Trading 212 API proxy. Your `.env` API keys stay 100% local on your PC and are never committed to GitHub.
- **Auto-Updating Windows Launcher**: Double-click `Start-Portfolio-Tracker.bat` (or your Desktop shortcut) to pull the latest dashboard updates automatically and open the live app in your browser.

---

## Windows Quick Start (No Coding Required)

1. Double-click **`Create-Desktop-Shortcut.bat`** to place a **Trading 212 Portfolio Tracker** icon on your Desktop.
2. Double-click **Trading 212 Portfolio Tracker** (or **`Start-Portfolio-Tracker.bat`**):
   - On first run, it walks you through pasting your **Stocks ISA** and/or **Invest** read-only API keys (saved privately to `.env` on your PC).
   - It automatically downloads your full order, transaction, and dividend history once.
   - It opens the live dashboard automatically in your browser.
3. Every time you open it in the future, it automatically checks GitHub for any new dashboard updates first and opens straight to your live portfolio!

### Handy Double-Click Helpers
- **`Start-Portfolio-Tracker.bat`** — Auto-update + start the live server + open dashboard
- **`Allow-Phone-Access.bat`** — Allow your Android phone to connect on your private home Wi-Fi (run once)
- **`Setup-API-Keys.bat`** — Add or update your Stocks ISA / Invest API keys anytime
- **`Sync-Full-History.bat`** — Re-download full order/transaction history
- **`Create-Desktop-Shortcut.bat`** — Create a Desktop icon

## Android Mobile App Setup (Auto-Updates With PC!)

1. On your Windows PC, double-click **`Allow-Phone-Access.bat`** once (allows local home Wi-Fi traffic on port `3212`).
2. Start the tracker on your PC (`Start-Portfolio-Tracker.bat`) and click **Phone App** at the top of the dashboard to see your PC's Wi-Fi URL (e.g. `http://192.168.1.42:3212`).
3. On your Android phone (connected to the **same Wi-Fi**), open that URL in **Google Chrome** and tap **Install App** (or Chrome `⋮` → **Add to Home screen → Install**).
4. It now lives on your Android home screen as a full-screen app with a mobile bottom navigation bar — and **automatically gets every dashboard update** whenever your PC updates from GitHub!
   - *Tip for 4G/5G away from home*: Install free **Tailscale** on your Windows PC and Android phone to connect securely from anywhere while your PC is on.

## Manual Terminal Usage

```bash
npm start   # Starts local server on http://127.0.0.1:3212
npm test    # Runs integration checks
```
