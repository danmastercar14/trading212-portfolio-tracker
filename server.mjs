import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Minimal zero-dependency .env file loader.
 * Does not override environment variables already set in process.env.
 */
function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

if (!process.env.SKIP_DOTENV) {
  loadDotEnv(path.join(__dirname, '.env'));
}

const PORT = Number(process.env.PORT || 3212);
const HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_ENV = (process.env.T212_ENV || 'live').toLowerCase() === 'demo' ? 'demo' : 'live';

// Strict read-only allowlist of Trading 212 Public API v0 endpoints and cache TTLs (ms)
const ALLOWED_ENDPOINTS = [
  { prefix: '/equity/account/summary', ttlMs: 5500 },
  { prefix: '/equity/positions', ttlMs: 1200 },
  { prefix: '/equity/portfolio', ttlMs: 5500 },
  { prefix: '/equity/orders', ttlMs: 2500 },
  { prefix: '/equity/history/dividends', ttlMs: 5500 },
  { prefix: '/equity/history/orders', ttlMs: 5500 },
  { prefix: '/equity/history/transactions', ttlMs: 5500 },
  { prefix: '/equity/metadata/instruments', ttlMs: 55000 },
  { prefix: '/equity/metadata/exchanges', ttlMs: 55000 }
];

function normalizeAccountScope(raw, allowBoth = true) {
  const s = String(raw || 'isa').toLowerCase().trim();
  if (s === 'invest') return 'invest';
  if (allowBoth && (s === 'both' || s === 'all' || s === 'combined')) return 'both';
  return 'isa';
}

function acctFile(scope, baseName) {
  const s = normalizeAccountScope(scope, true);
  if (s === 'invest') return path.join(__dirname, 'data', `invest_${baseName}`);
  if (s === 'both') return path.join(__dirname, 'data', `both_${baseName}`);
  return path.join(__dirname, 'data', baseName);
}

function readJsonFileSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};
  } catch {
    return {};
  }
}

function computeEffectiveCash(summary) {
  if (!summary) return 0;
  const direct = Number(summary.cash?.availableToTrade || 0)
    + Number(summary.cash?.reservedForOrders || 0)
    + Number(summary.cash?.inPies || 0);
  const totalVal = Number(summary.totalValue || 0);
  const invVal = Number(summary.investments?.currentValue || 0);
  // Invest accounts can hold multi-currency/unallocated cash included in totalValue beyond GBP cash fields
  return totalVal > invVal ? Math.max(direct, +(totalVal - invVal).toFixed(2)) : direct;
}

const lastSnapshotAtByAcct = { isa: 0, invest: 0 };

function readSnapshots(scope = 'isa') {
  const s = normalizeAccountScope(scope, true);
  if (s === 'both') {
    const a = readSnapshots('isa');
    const b = readSnapshots('invest');
    if (!a.length) return b;
    if (!b.length) return a;
    // Merge timeline by walking both arrays chronologically with last-known value carry-forward
    const pts = [];
    let i = 0, j = 0, lastA = null, lastB = null;
    while (i < a.length || j < b.length) {
      const takeA = j >= b.length || (i < a.length && a[i].t <= b[j].t);
      const t = takeA ? a[i].t : b[j].t;
      if (takeA) lastA = a[i++];
      else lastB = b[j++];
      pts.push({
        t,
        v: +((lastA?.v || 0) + (lastB?.v || 0)).toFixed(2),
        cost: +((lastA?.cost || 0) + (lastB?.cost || 0)).toFixed(2),
        pnl: +((lastA?.pnl || 0) + (lastB?.pnl || 0)).toFixed(2)
      });
    }
    return pts.slice(-2000);
  }
  try {
    const f = acctFile(s, 'snapshots.json');
    if (!fs.existsSync(f)) return [];
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function recordSnapshot(summary, account = 'isa') {
  const acct = normalizeAccountScope(account, false);
  const now = Date.now();
  if (now - (lastSnapshotAtByAcct[acct] || 0) < 25000) return;
  if (typeof summary?.totalValue !== 'number' || !isFinite(summary.totalValue)) return;
  lastSnapshotAtByAcct[acct] = now;
  try {
    const f = acctFile(acct, 'snapshots.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const list = readSnapshots(acct);
    list.push({
      t: now,
      v: summary.totalValue,
      cost: summary.investments?.totalCost ?? 0,
      pnl: summary.investments?.unrealizedProfitLoss ?? 0
    });
    const trimmed = list.slice(-2000);
    fs.writeFileSync(f, JSON.stringify(trimmed), 'utf8');
  } catch {
    // Non-fatal persistence failure
  }
}

function readOrdersCache(account = 'isa') {
  const acct = normalizeAccountScope(account, false);
  try {
    const f = acctFile(acct, 'orders_cache.json');
    if (!fs.existsSync(f)) return { syncedAt: null, complete: false, nextPagePath: null, items: [] };
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return { syncedAt: null, complete: false, nextPagePath: null, items: [] };
  }
}

function writeOrdersCache(cacheObj, account = 'isa') {
  const acct = normalizeAccountScope(account, false);
  try {
    const f = acctFile(acct, 'orders_cache.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(cacheObj), 'utf8');
  } catch {
    // Non-fatal
  }
}

function mergeAccountSnapshots(isaSnap, invSnap) {
  const sA = isaSnap?.summary || null;
  const sB = invSnap?.summary || null;
  if (!sA && !sB) return {};
  if (!sB) return { ...isaSnap, accountScope: 'both' };
  if (!sA) return { ...invSnap, accountScope: 'both' };

  const isaPosSum = (Array.isArray(isaSnap?.positions) ? isaSnap.positions : []).reduce((s, p) => s + Number(p.walletImpact?.currentValue || 0), 0);
  const invPosSum = (Array.isArray(invSnap?.positions) ? invSnap.positions : []).reduce((s, p) => s + Number(p.walletImpact?.currentValue || 0), 0);
  const isaCashEff = +(Math.max(computeEffectiveCash(sA), Math.max(0, Number(sA.totalValue || 0) - isaPosSum))).toFixed(2);
  const invCashEff = +(Math.max(computeEffectiveCash(sB), Math.max(0, Number(sB.totalValue || 0) - invPosSum))).toFixed(2);

  const cur = sA.currency || sB.currency || 'GBP';
  const summary = {
    id: `${sA.id || ''}+${sB.id || ''}`,
    accountScope: 'both',
    currency: cur,
    totalValue: +(Number(sA.totalValue || 0) + Number(sB.totalValue || 0)).toFixed(2),
    cash: {
      availableToTrade: +(Number(sA.cash?.availableToTrade || 0) + Number(sB.cash?.availableToTrade || 0)).toFixed(2),
      reservedForOrders: +(Number(sA.cash?.reservedForOrders || 0) + Number(sB.cash?.reservedForOrders || 0)).toFixed(2),
      inPies: +(Number(sA.cash?.inPies || 0) + Number(sB.cash?.inPies || 0)).toFixed(2)
    },
    investments: {
      currentValue: +(Number(sA.investments?.currentValue || 0) + Number(sB.investments?.currentValue || 0)).toFixed(2),
      totalCost: +(Number(sA.investments?.totalCost || 0) + Number(sB.investments?.totalCost || 0)).toFixed(2),
      realizedProfitLoss: +(Number(sA.investments?.realizedProfitLoss || 0) + Number(sB.investments?.realizedProfitLoss || 0)).toFixed(2),
      unrealizedProfitLoss: +(Number(sA.investments?.unrealizedProfitLoss || 0) + Number(sB.investments?.unrealizedProfitLoss || 0)).toFixed(2)
    },
    accountSplit: {
      isaCash: isaCashEff,
      investCash: invCashEff,
      isaTotal: +Number(sA.totalValue || 0).toFixed(2),
      investTotal: +Number(sB.totalValue || 0).toFixed(2)
    },
    breakdown: {
      isa: { id: sA.id, totalValue: sA.totalValue },
      invest: { id: sB.id, totalValue: sB.totalValue }
    }
  };

  // Merge live positions by ticker (summing quantities, values, cost, P&L; weighted avg price + per-account split)
  const posByTicker = new Map();
  const ingestPos = (list, acct) => {
    for (const p of (Array.isArray(list) ? list : [])) {
      const tk = p.instrument?.ticker || p.ticker;
      if (!tk) continue;
      const valNow = +Number(p.walletImpact?.currentValue || 0).toFixed(2);
      if (!posByTicker.has(tk)) {
        posByTicker.set(tk, {
          ...JSON.parse(JSON.stringify(p)),
          accounts: [acct],
          accountSplit: { isa: acct === 'isa' ? valNow : 0, invest: acct === 'invest' ? valNow : 0 }
        });
      } else {
        const ex = posByTicker.get(tk);
        const q1 = Number(ex.quantity || 0);
        const q2 = Number(p.quantity || 0);
        const qTot = q1 + q2;
        const avg1 = Number(ex.averagePricePaid || 0);
        const avg2 = Number(p.averagePricePaid || 0);
        ex.quantity = qTot;
        ex.quantityAvailableForTrading = Number(ex.quantityAvailableForTrading || 0) + Number(p.quantityAvailableForTrading || 0);
        ex.quantityInPies = Number(ex.quantityInPies || 0) + Number(p.quantityInPies || 0);
        ex.averagePricePaid = qTot > 1e-9 ? ((q1 * avg1 + q2 * avg2) / qTot) : (avg1 || avg2);
        if (ex.walletImpact && p.walletImpact) {
          ex.walletImpact.totalCost = +(Number(ex.walletImpact.totalCost || 0) + Number(p.walletImpact.totalCost || 0)).toFixed(2);
          ex.walletImpact.currentValue = +(Number(ex.walletImpact.currentValue || 0) + Number(p.walletImpact.currentValue || 0)).toFixed(2);
          ex.walletImpact.unrealizedProfitLoss = +(Number(ex.walletImpact.unrealizedProfitLoss || 0) + Number(p.walletImpact.unrealizedProfitLoss || 0)).toFixed(2);
          ex.walletImpact.fxImpact = +(Number(ex.walletImpact.fxImpact || 0) + Number(p.walletImpact.fxImpact || 0)).toFixed(2);
        }
        if (!ex.accountSplit) ex.accountSplit = { isa: 0, invest: 0 };
        ex.accountSplit[acct] = +((ex.accountSplit[acct] || 0) + valNow).toFixed(2);
        if (!ex.accounts.includes(acct)) ex.accounts.push(acct);
      }
    }
  };
  ingestPos(isaSnap?.positions, 'isa');
  ingestPos(invSnap?.positions, 'invest');

  const orders = [
    ...(Array.isArray(isaSnap?.orders) ? isaSnap.orders.map(o => ({ ...o, account: 'isa' })) : []),
    ...(Array.isArray(invSnap?.orders) ? invSnap.orders.map(o => ({ ...o, account: 'invest' })) : [])
  ];

  return {
    syncedAt: isaSnap?.syncedAt || invSnap?.syncedAt || new Date().toISOString(),
    summary,
    positions: [...posByTicker.values()],
    orders
  };
}

function loadAccountData(scope = 'isa') {
  const s = normalizeAccountScope(scope, true);
  const symMap = {
    DGHI_US_EQ: 'DGXX',
    ...(readJsonFileSafe(path.join(__dirname, 'data', 'all_time_analytics.json')).symbolMap || {}),
    ...(readJsonFileSafe(path.join(__dirname, 'data', 'invest_symbol_map.json')) || {})
  };
  const tagArr = (arr, acct) => (Array.isArray(arr) ? arr.map(x => ({ ...x, _acct: acct })) : []);
  if (s === 'both') {
    const isaSnap = readJsonFileSafe(acctFile('isa', 'latest_snapshot.json'));
    const invSnap = readJsonFileSafe(acctFile('invest', 'latest_snapshot.json'));
    const isaOrd = readJsonFileSafe(acctFile('isa', 'orders_cache.json')).items || [];
    const invOrd = readJsonFileSafe(acctFile('invest', 'orders_cache.json')).items || [];
    const isaTx = readJsonFileSafe(acctFile('isa', 'transactions_cache.json')).items || [];
    const invTx = readJsonFileSafe(acctFile('invest', 'transactions_cache.json')).items || [];
    const isaDiv = readJsonFileSafe(acctFile('isa', 'dividends_cache.json')).items || [];
    const invDiv = readJsonFileSafe(acctFile('invest', 'dividends_cache.json')).items || [];
    return {
      scope: 'both',
      orders: [...tagArr(isaOrd, 'isa'), ...tagArr(invOrd, 'invest')],
      txs: [...tagArr(isaTx, 'isa'), ...tagArr(invTx, 'invest')],
      divs: [...tagArr(isaDiv, 'isa'), ...tagArr(invDiv, 'invest')],
      snap: mergeAccountSnapshots(isaSnap, invSnap),
      symMap
    };
  }
  const snap = readJsonFileSafe(acctFile(s, 'latest_snapshot.json'));
  const ord = readJsonFileSafe(acctFile(s, 'orders_cache.json')).items || [];
  const tx = readJsonFileSafe(acctFile(s, 'transactions_cache.json')).items || [];
  const div = readJsonFileSafe(acctFile(s, 'dividends_cache.json')).items || [];
  return {
    scope: s,
    orders: tagArr(ord, s),
    txs: tagArr(tx, s),
    divs: tagArr(div, s),
    snap,
    symMap
  };
}

function sortOrdersByExecution(items) {
  // Group per account so each account's monotonic fill.id sequence defines true execution order
  // even when Trading 212 stamps adjacent BUY/SELL settlement filledAt timestamps a few seconds out of order.
  const byAcct = new Map();
  for (const row of (items || [])) {
    if (!row?.fill?.walletImpact) continue;
    const acct = row._acct || 'isa';
    if (!byAcct.has(acct)) byAcct.set(acct, []);
    byAcct.get(acct).push(row);
  }
  const out = [];
  for (const [acct, list] of byAcct.entries()) {
    list.sort((a, b) => {
      const fa = Number(a.fill?.id || a.order?.id || 0);
      const fb = Number(b.fill?.id || b.order?.id || 0);
      if (fa && fb && fa !== fb) return fa - fb;
      const ta = new Date(a.fill?.filledAt || a.order?.createdAt || 0).getTime();
      const tb = new Date(b.fill?.filledAt || b.order?.createdAt || 0).getTime();
      return ta - tb;
    });
    let maxTs = 0;
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      const rawTs = new Date(row.fill?.filledAt || row.order?.createdAt || 0).getTime();
      if (!isFinite(rawTs)) continue;
      // Clamp monotonic timestamp if an earlier fillId had a slightly later settlement stamp (e.g. 5s skew)
      const monoTs = rawTs < maxTs && (maxTs - rawTs) <= 10 * 60 * 1000 ? maxTs : rawTs;
      if (monoTs > maxTs) maxTs = monoTs;
      out.push({ row, acct, ts: monoTs, seq: i + 1 });
    }
  }
  return out;
}

function extractClosedTrades(items, accountTag = null) {
  const chronological = sortOrdersByExecution(items)
    .filter(x => x.row.fill?.quantity)
    .map(x => x.row);

  const pools = new Map(); // ticker -> { qty, nativeCost, gbpCostExFees, buyFees }
  const closed = [];

  for (const row of chronological) {
    const o = row.order || {};
    const f = row.fill || {};
    const wi = f.walletImpact || {};
    const ticker = o.instrument?.ticker || o.ticker || 'UNKNOWN';
    const instCur = (o.instrument?.currency || 'USD').toUpperCase();
    const walletCur = (wi.currency || o.currency || 'GBP').toUpperCase();
    const side = (o.side || (f.quantity < 0 ? 'SELL' : 'BUY')).toUpperCase();
    const qty = Math.abs(Number(f.quantity ?? o.filledQuantity ?? o.quantity ?? 0));
    const price = Number(f.price ?? 0);
    const fx = Number(wi.fxRate || 1) || 1;
    const div = instCur === 'GBX' ? 100 : 1;
    const taxes = Array.isArray(wi.taxes)
      ? wi.taxes.reduce((s, t) => s + Number(t.quantity || 0), 0)
      : 0; // negative in GBP
    const netVal = Math.abs(Number(wi.netValue ?? 0));

    if (!pools.has(ticker)) {
      pools.set(ticker, { qty: 0, nativeCost: 0, gbpCostExFees: 0, buyFees: 0 });
    }
    const p = pools.get(ticker);

    if (side === 'BUY') {
      const grossNative = (qty * price) / div;
      const grossGbp = Math.max(0, netVal + taxes); // taxes is negative
      p.qty += qty;
      p.nativeCost += grossNative;
      p.gbpCostExFees += grossGbp;
      p.buyFees += taxes;
    } else if (side === 'SELL') {
      const frac = p.qty > 1e-9 ? Math.min(1, qty / p.qty) : 0;
      const allocNativeCost = p.nativeCost * frac;
      const allocGbpCostExFees = p.gbpCostExFees * frac;
      const allocBuyFees = +(p.buyFees * frac).toFixed(2); // negative

      const grossNativeSell = (qty * price) / div;
      const grossGbpSell = netVal - taxes;
      const isSameCur = instCur === walletCur || (instCur === 'GBX' && walletCur === 'GBP');

      const rawPricePnl = isSameCur
        ? (grossGbpSell - allocGbpCostExFees)
        : ((grossNativeSell - allocNativeCost) / fx);
      const rawFxPnl = isSameCur
        ? 0
        : ((allocNativeCost / fx) - allocGbpCostExFees);

      p.qty = Math.max(0, p.qty - qty);
      p.nativeCost = Math.max(0, p.nativeCost - allocNativeCost);
      p.gbpCostExFees = Math.max(0, p.gbpCostExFees - allocGbpCostExFees);
      p.buyFees = p.qty < 1e-6 ? 0 : (p.buyFees - allocBuyFees);
      if (p.qty < 1e-6) { p.qty = 0; p.nativeCost = 0; p.gbpCostExFees = 0; p.buyFees = 0; }

      if (typeof wi.realisedProfitLoss === 'number') {
        const realised = Number(wi.realisedProfitLoss);
        // Pin fxPnl cleanly and derive pricePnl = realised - fxPnl so Price + FX reconciles to exact penny
        const fxPnl = isSameCur ? 0 : +rawFxPnl.toFixed(2);
        const pricePnl = +(realised - fxPnl).toFixed(2);
        const sellFees = +taxes.toFixed(2);
        const roundTripFees = +(allocBuyFees + sellFees).toFixed(2);

        closed.push({
          id: f.id || o.id,
          account: accountTag || row._acct || 'isa',
          ticker,
          name: o.instrument?.name || o.ticker || 'Unknown',
          instCurrency: instCur,
          walletCurrency: walletCur,
          filledAt: f.filledAt || o.createdAt || null,
          quantity: qty,
          price,
          fxRate: fx,
          netValue: Number(wi.netValue ?? 0),
          realisedProfitLoss: realised,
          pricePnl,
          fxPnl,
          fees: sellFees,
          sellFees,
          buyFees: allocBuyFees,
          roundTripFees,
          orderType: o.type || 'MARKET'
        });
      }
    }
  }

  return closed.reverse();
}

const UPSTREAM_HOSTS = {
  live: process.env.T212_LIVE_ORIGIN || 'https://live.trading212.com',
  demo: process.env.T212_DEMO_ORIGIN || 'https://demo.trading212.com'
};

// Short-TTL in-memory cache to protect against Trading 212 per-account rate limits
const responseCache = new Map();

function encodePair(key, secret) {
  const k = (key || '').trim();
  const s = (secret || '').trim();
  if (!k) return '';
  return s ? 'Basic ' + Buffer.from(`${k}:${s}`, 'utf8').toString('base64') : k;
}

function getConfiguredAccounts() {
  const accounts = [];
  if (encodePair(process.env.T212_API_KEY_STOCKS_ISA, process.env.T212_API_SECRET_STOCKS_ISA)
    || encodePair(process.env.T212_API_KEY, process.env.T212_API_SECRET)) {
    accounts.push('isa');
  }
  if (encodePair(process.env.T212_API_KEY_INVEST, process.env.T212_API_SECRET_INVEST)) {
    accounts.push('invest');
  }
  return accounts;
}

function buildEnvAuthHeader(account = 'isa') {
  const acct = String(account || 'isa').toLowerCase();
  if (acct === 'invest') {
    return encodePair(process.env.T212_API_KEY_INVEST, process.env.T212_API_SECRET_INVEST)
      || encodePair(process.env.T212_API_KEY, process.env.T212_API_SECRET);
  }
  if (acct === 'isa' || acct === 'default') {
    return encodePair(process.env.T212_API_KEY_STOCKS_ISA, process.env.T212_API_SECRET_STOCKS_ISA)
      || encodePair(process.env.T212_API_KEY, process.env.T212_API_SECRET);
  }
  return encodePair(process.env.T212_API_KEY, process.env.T212_API_SECRET)
    || encodePair(process.env.T212_API_KEY_INVEST, process.env.T212_API_SECRET_INVEST)
    || encodePair(process.env.T212_API_KEY_STOCKS_ISA, process.env.T212_API_SECRET_STOCKS_ISA);
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type, x-t212-env, x-t212-auth, x-t212-account');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, x-ratelimit-period, x-ratelimit-used, x-proxy-cache'
  );
}

function sendJson(res, status, payload) {
  setCorsHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function matchAllowedEndpoint(apiPath) {
  const pathname = apiPath.split('?')[0];
  return ALLOWED_ENDPOINTS.find(rule => pathname === rule.prefix) || null;
}

export function createServer() {
  const publicIndex = path.join(__dirname, 'public', 'index.html');

  return http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    // Health & capability discovery endpoint
    if (reqUrl.pathname === '/api/health') {
      const accounts = getConfiguredAccounts();
      const lanIps = [];
      try {
        for (const list of Object.values(os.networkInterfaces())) {
          for (const info of (list || [])) {
            if (info.family === 'IPv4' && !info.internal) lanIps.push(info.address);
          }
        }
      } catch {}
      // Prefer standard home Wi-Fi (192.168.x.x / 10.x.x.x) first, then others (e.g., Tailscale 100.x)
      lanIps.sort((a, b) => {
        const score = ip => ip.startsWith('192.168.') ? 0 : (ip.startsWith('10.') ? 1 : (ip.startsWith('172.') ? 2 : 3));
        return score(a) - score(b);
      });
      const actualPort = reqUrl.port || String(PORT);
      sendJson(res, 200, {
        ok: true,
        readOnly: true,
        defaultEnv: DEFAULT_ENV,
        hasServerCredentials: accounts.length > 0,
        accounts,
        lanUrls: lanIps.map(ip => `http://${ip}:${actualPort}`)
      });
      return;
    }

    // Recorded live portfolio equity snapshots (account-aware: isa | invest | both)
    if (reqUrl.pathname === '/api/snapshots') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'isa', true);
      sendJson(res, 200, { account: scope, items: readSnapshots(scope) });
      return;
    }

    // Cached/merged live portfolio snapshot for isa | invest | both
    if (reqUrl.pathname === '/api/portfolio/live') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'isa', true);
      const acctData = loadAccountData(scope);
      const dividends = (acctData.divs || [])
        .map(d => ({ ...d, account: d._acct || scope }))
        .sort((a, b) => new Date(b.paidOn || 0) - new Date(a.paidOn || 0));
      sendJson(res, 200, {
        account: scope,
        syncedAt: acctData.snap?.syncedAt || new Date().toISOString(),
        summary: acctData.snap?.summary || null,
        positions: acctData.snap?.positions || [],
        orders: acctData.snap?.orders || [],
        dividends,
        symbolMap: acctData.symMap
      });
      return;
    }

    // Full live refresh: syncs summaries, positions, open orders, new transactions & new filled orders
    if (reqUrl.pathname === '/api/refresh') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'both', true);
      const rawEnv = String(req.headers['x-t212-env'] || reqUrl.searchParams.get('env') || DEFAULT_ENV).toLowerCase();
      const env = rawEnv === 'demo' ? 'demo' : 'live';
      const targetAccts = scope === 'both' ? ['isa', 'invest'] : [scope];

      const t212Get = async (subPath, authHeader) => {
        const r = await fetch(`${UPSTREAM_HOSTS[env]}/api/v0${subPath}`, {
          signal: AbortSignal.timeout(12_000),
          headers: { Authorization: authHeader, Accept: 'application/json', 'User-Agent': 'Trading212-Portfolio-Tracker/1.0' }
        });
        if (!r.ok) throw new Error(`HTTP ${r.status} on ${subPath}`);
        return r.json();
      };

      const refreshAccount = async (acct) => {
        const authHeader = String(req.headers['x-t212-auth'] || '').trim() || buildEnvAuthHeader(acct);
        if (!authHeader) return { acct, ok: false, newOrders: 0, newTransactions: 0 };

        const [summary, positions, openOrders] = await Promise.all([
          t212Get('/equity/account/summary', authHeader).catch(() => null),
          t212Get('/equity/positions', authHeader).catch(() => null),
          t212Get('/equity/orders', authHeader).catch(() => null)
        ]);

        if (!process.env.SKIP_DOTENV && (summary || positions || openOrders)) {
          try {
            if (summary) recordSnapshot(summary, acct);
            const snapPath = acctFile(acct, 'latest_snapshot.json');
            let curSnap = {};
            if (fs.existsSync(snapPath)) {
              try { curSnap = JSON.parse(fs.readFileSync(snapPath, 'utf8')); } catch {}
            }
            if (summary) curSnap.summary = summary;
            if (positions) curSnap.positions = positions;
            if (openOrders) curSnap.orders = openOrders;
            curSnap.syncedAt = new Date().toISOString();
            fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
            const tmpSnap = `${snapPath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpSnap, JSON.stringify(curSnap, null, 2));
            fs.renameSync(tmpSnap, snapPath);
          } catch {}
        }

        // Sync newest transactions (deposits, withdrawals, transfers)
        let newTransactions = 0;
        try {
          const txPage = await t212Get('/equity/history/transactions?limit=50', authHeader);
          const txFile = acctFile(acct, 'transactions_cache.json');
          const txCache = fs.existsSync(txFile) ? JSON.parse(fs.readFileSync(txFile, 'utf8')) : { items: [] };
          if (!Array.isArray(txCache.items)) txCache.items = [];
          const seenTx = new Set(txCache.items.map(x => x.reference || `${x.dateTime}|${x.type}|${x.amount}`));
          for (const it of (txPage.items || [])) {
            const k = it.reference || `${it.dateTime}|${it.type}|${it.amount}`;
            if (!seenTx.has(k)) { seenTx.add(k); txCache.items.unshift(it); newTransactions++; }
          }
          if (newTransactions > 0) {
            txCache.syncedAt = new Date().toISOString();
            fs.writeFileSync(txFile, JSON.stringify(txCache, null, 2));
          }
        } catch {}

        // Sync newest filled orders (up to 2 pages)
        let newOrders = 0;
        try {
          const ordCache = readOrdersCache(acct);
          const existingIds = new Set((ordCache.items || []).map(x => x.fill?.id || x.order?.id));
          let nextPath = '/equity/history/orders?limit=50';
          for (let pg = 0; pg < 2 && nextPath; pg++) {
            const page = await t212Get(nextPath, authHeader);
            let added = 0;
            for (const it of (page.items || [])) {
              const id = it.fill?.id || it.order?.id;
              if (!existingIds.has(id)) {
                existingIds.add(id);
                ordCache.items.unshift(it);
                added++;
                newOrders++;
              }
            }
            if (added === 0) break;
            nextPath = page.nextPagePath ? page.nextPagePath.replace(/^\/api\/v0/, '') : null;
          }
          if (newOrders > 0) {
            ordCache.syncedAt = new Date().toISOString();
            ordCache.totalOrders = ordCache.items.length;
            writeOrdersCache(ordCache, acct);
          }
        } catch {}

        return { acct, ok: Boolean(summary || positions), newOrders, newTransactions };
      };

      const results = await Promise.all(targetAccts.map(refreshAccount));
      sendJson(res, 200, {
        ok: results.some(r => r.ok),
        account: scope,
        syncedAt: new Date().toISOString(),
        newOrders: results.reduce((s, r) => s + r.newOrders, 0),
        newTransactions: results.reduce((s, r) => s + r.newTransactions, 0),
        results
      });
      return;
    }

    // Paginated & cached historical closed trades for Best & Worst analysis (isa | invest | both)
    if (reqUrl.pathname === '/api/history/trades') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'isa', true);
      const rawEnv = String(req.headers['x-t212-env'] || DEFAULT_ENV).toLowerCase();
      const env = rawEnv === 'demo' ? 'demo' : 'live';
      const wantMore = reqUrl.searchParams.get('more') === '1';
      const wantRefresh = reqUrl.searchParams.get('refresh') === '1';

      const syncOneAccount = async (acct) => {
        const authHeader = String(req.headers['x-t212-auth'] || '').trim() || buildEnvAuthHeader(acct);
        let cache = readOrdersCache(acct);
        const needsInitialFetch = !cache.items || cache.items.length === 0;

        if ((needsInitialFetch || wantMore || wantRefresh) && authHeader) {
          const existingIds = new Set((cache.items || []).map(x => x.fill?.id || x.order?.id));
          let nextPath = wantMore && cache.nextPagePath
            ? cache.nextPagePath
            : '/api/v0/equity/history/orders?limit=50';
          const maxPages = wantRefresh ? 2 : 10;
          let fetched = 0;

          while (nextPath && fetched < maxPages) {
            try {
              const upstream = await fetch(`${UPSTREAM_HOSTS[env]}${nextPath}`, {
                headers: { Authorization: authHeader, Accept: 'application/json', 'User-Agent': 'Trading212-Portfolio-Tracker/1.0' }
              });
              if (!upstream.ok) break;
              const rem = Number(upstream.headers.get('x-ratelimit-remaining') ?? 5);
              const page = await upstream.json();
              const pageItems = page.items || [];
              let added = 0;
              for (const it of pageItems) {
                const id = it.fill?.id || it.order?.id;
                if (!existingIds.has(id)) {
                  existingIds.add(id);
                  if (wantRefresh) cache.items.unshift(it);
                  else cache.items.push(it);
                  added++;
                }
              }
              fetched++;
              if (wantRefresh) {
                if (added === 0) break;
                nextPath = page.nextPagePath || null;
              } else {
                cache.nextPagePath = page.nextPagePath || null;
                cache.complete = !cache.nextPagePath;
                nextPath = cache.nextPagePath;
              }
              if (rem <= 2) break;
            } catch {
              break;
            }
          }
          cache.syncedAt = new Date().toISOString();
          cache.totalOrders = cache.items.length;
          writeOrdersCache(cache, acct);
        }
        return cache;
      };

      const targetAccts = scope === 'both' ? ['isa', 'invest'] : [scope];
      const caches = await Promise.all(targetAccts.map(a => syncOneAccount(a)));
      let trades = [];
      let totalOrdersScanned = 0;
      let totalOrderFees = 0;
      let allComplete = true;
      let anyHasMore = false;
      let latestSyncedAt = null;
      caches.forEach((cache, idx) => {
        const acct = targetAccts[idx];
        const acctTrades = extractClosedTrades(cache.items, acct);
        trades.push(...acctTrades);
        totalOrdersScanned += (cache.items || []).length;
        for (const row of cache.items || []) {
          for (const tx of (row.fill?.walletImpact?.taxes || [])) {
            totalOrderFees += Number(tx.quantity || 0);
          }
        }
        if (!cache.complete) allComplete = false;
        if (cache.nextPagePath) anyHasMore = true;
        if (cache.syncedAt && (!latestSyncedAt || cache.syncedAt > latestSyncedAt)) latestSyncedAt = cache.syncedAt;
      });
      if (targetAccts.length > 1) {
        trades.sort((a, b) => new Date(b.filledAt || 0) - new Date(a.filledAt || 0));
      }

      const acctMeta = loadAccountData(scope);
      sendJson(res, 200, {
        account: scope,
        syncedAt: latestSyncedAt,
        complete: allComplete,
        hasMore: anyHasMore,
        totalOrdersScanned,
        closedTradesCount: trades.length,
        totalOrderFees: +totalOrderFees.toFixed(2),
        symbolMap: acctMeta.symMap,
        trades
      });
      return;
    }

    // All-time daily portfolio performance (True Mark-to-Market: realised + unrealised) + MTM historical allocations per day
    if (reqUrl.pathname === '/api/history/performance') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'isa', true);
      const { orders, txs, divs, snap, symMap } = loadAccountData(scope);
      const benchmarks = readJsonFileSafe(path.join(__dirname, 'data', 'benchmarks_cache.json'));
      const priceCacheFile = path.join(__dirname, 'data', 'yahoo_daily_cache.json');

      const shortSym = (ticker) => {
        if (!ticker) return '--';
        if (symMap[ticker]) return symMap[ticker];
        return String(ticker).replace(/_US_EQ$/i, '').replace(/l_EQ$/i, '').replace(/_EQ$/i, '').replace(/([A-Z]{2,5})[a-z]$/, '$1');
      };
      const resolveYahooSym = (ticker, cur) => {
        const short = symMap[ticker] || String(ticker || '').replace(/_US_EQ$/i, '').replace(/[a-z]_EQ$/, '').replace(/_EQ$/i, '');
        if (cur === 'GBX' || /l_EQ$/.test(ticker)) return short.endsWith('.L') ? short : `${short}.L`;
        const exMap = { p: '.PA', d: '.DE', a: '.AS', s: '.SW', m: '.MC', b: '.BR', i: '.MI' };
        const em = String(ticker || '').match(/([a-z])_EQ$/);
        if (em && exMap[em[1]]) return short.endsWith(exMap[em[1]]) ? short : `${short}${exMap[em[1]]}`;
        return short;
      };

      const makeLookup = (mapObj) => {
        const sortedDays = Object.keys(mapObj || {}).sort();
        return (dayStr) => {
          if (!sortedDays.length) return null;
          if (mapObj[dayStr]) return mapObj[dayStr];
          let lo = 0, hi = sortedDays.length - 1, ans = sortedDays[0];
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (sortedDays[mid] <= dayStr) { ans = sortedDays[mid]; lo = mid + 1; }
            else hi = mid - 1;
          }
          return mapObj[ans] || null;
        };
      };
      const spLookup = makeLookup(benchmarks.sp500);
      const nqLookup = makeLookup(benchmarks.nasdaq);

      const events = [];
      for (const t of txs) {
        const ts = new Date(t.dateTime).getTime();
        if (!isFinite(ts)) continue;
        const rawAmt = Number(t.amount || 0);
        const tCur = String(t.currency || 'GBP').toUpperCase();
        const amt = tCur === 'USD' ? rawAmt / 1.27 : (tCur === 'EUR' ? rawAmt / 1.18 : rawAmt);
        const tType = String(t.type || '').toUpperCase();
        const acct = t._acct || scope;
        if (tType === 'INTEREST_ON_FREE_CASH' || tType === 'LENDING_INTEREST' || tType === 'CASHBACK') {
          events.push({ ts, kind: 'cash', acct, dep: 0, pnl: amt, fees: 0 });
        } else {
          events.push({ ts, kind: 'cash', acct, dep: amt, pnl: 0, fees: 0 });
        }
      }
      for (const d of divs) {
        const ts = new Date(d.paidOn).getTime();
        if (!isFinite(ts)) continue;
        events.push({ ts, kind: 'cash', acct: d._acct || scope, dep: 0, pnl: Number(d.amount || 0), fees: 0 });
      }
      for (const { row, acct, ts, seq } of sortOrdersByExecution(orders)) {
        const wi = row.fill?.walletImpact;
        if (!wi) continue;
        const ticker = row.order?.instrument?.ticker || row.order?.ticker || 'UNKNOWN';
        const cur = (row.order?.instrument?.currency || 'USD').toUpperCase();
        const side = (row.order?.side || (row.fill.quantity < 0 ? 'SELL' : 'BUY')).toUpperCase();
        const qty = Math.abs(Number(row.fill.quantity || 0));
        const price = Number(row.fill.price || 0);
        const netVal = Math.abs(Number(wi.netValue || 0));
        const taxes = Array.isArray(wi.taxes) ? wi.taxes.reduce((s, x) => s + Number(x.quantity || 0), 0) : 0;
        const pnl = typeof wi.realisedProfitLoss === 'number' ? Number(wi.realisedProfitLoss) : 0;
        events.push({ ts, seq, dayStr: new Date(ts).toISOString().slice(0, 10), kind: 'order', acct: row._acct || acct || scope, ticker, cur, side, qty, price, netVal, pnl, fees: taxes });
      }

      events.sort((a, b) => (a.ts - b.ts) || ((a.seq || 0) - (b.seq || 0)));
      if (!events.length) {
        sendJson(res, 200, { account: scope, points: 0, earliestDate: null, latestDate: null, netDeposits: 0, totalOrderFees: 0, valuationMode: 'mark-to-market', dailySeries: [] });
        return;
      }

      // Load persistent Yahoo daily closes (built & refreshed by /api/history/monthly)
      const priceDB = new Map();
      let diskPrices = {};
      try {
        if (fs.existsSync(priceCacheFile)) {
          const parsed = JSON.parse(fs.readFileSync(priceCacheFile, 'utf8'));
          diskPrices = parsed.prices || {};
          for (const [sym, entry] of Object.entries(diskPrices)) {
            if (entry && Array.isArray(entry.days) && entry.days.length) {
              const m = new Map();
              for (let i = 0; i < entry.days.length; i++) m.set(entry.days[i], entry.vals[i]);
              priceDB.set(sym, { days: entry.days, vals: entry.vals, map: m });
            }
          }
        }
      } catch {}

      const lookupPrice = (hist, dayStr) => {
        if (!hist || !hist.days.length) return null;
        if (hist.map.has(dayStr)) return hist.map.get(dayStr);
        let lo = 0, hi = hist.days.length - 1, ans = null;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (hist.days[mid] <= dayStr) { ans = hist.days[mid]; lo = mid + 1; }
          else hi = mid - 1;
        }
        return ans ? hist.map.get(ans) : hist.map.get(hist.days[0]);
      };

      const fxUsdHist = priceDB.get('GBPUSD=X');
      const fxEurHist = priceDB.get('GBPEUR=X');
      const liveCash = computeEffectiveCash(snap.summary);

      const firstDt = new Date(events[0].ts);
      const nowDt = new Date();
      const todayStr = nowDt.toISOString().slice(0, 10);
      const startCursor = new Date(Date.UTC(firstDt.getUTCFullYear(), firstDt.getUTCMonth(), firstDt.getUTCDate()));
      const endCursor = new Date(Date.UTC(nowDt.getUTCFullYear(), nowDt.getUTCMonth(), nowDt.getUTCDate()));

      let idx = 0, cash = 0, cashIsa = 0, cashInv = 0, netDep = 0, cumFees = 0;
      let spUnits = 0, nqUnits = 0;
      const lotsMap = new Map(); // `${acct}:${ticker}` -> lots[]
      const uniqueSyms = new Set();
      const dailySeries = [];

      for (let d = new Date(startCursor); d <= endCursor; d.setUTCDate(d.getUTCDate() + 1)) {
        const yr = d.getUTCFullYear();
        const mo = d.getUTCMonth();
        const dayNum = d.getUTCDate();
        const dow = d.getUTCDay();
        const dayStr = d.toISOString().slice(0, 10);
        const dayEndTs = Date.UTC(yr, mo, dayNum, 23, 59, 59, 999);
        const nextDay = new Date(Date.UTC(yr, mo, dayNum + 1));
        const isMonthEnd = nextDay.getUTCMonth() !== mo || dayStr === todayStr;
        const isLatestDay = dayStr === todayStr;

        const spPx = spLookup(dayStr);
        const nqPx = nqLookup(dayStr);

        let dayHadActivity = false;
        while (idx < events.length && events[idx].ts <= dayEndTs) {
          const ev = events[idx++];
          dayHadActivity = true;
          if (ev.kind === 'cash') {
            netDep += ev.dep;
            const deltaC = ev.dep + ev.pnl;
            cash += deltaC;
            if (ev.acct === 'invest') cashInv += deltaC;
            else cashIsa += deltaC;
            if (ev.dep !== 0) {
              if (spPx) spUnits += ev.dep / spPx;
              if (nqPx) nqUnits += ev.dep / nqPx;
            }
          } else {
            cumFees += ev.fees;
            const lotKey = `${ev.acct}:${ev.ticker}`;
            if (!lotsMap.has(lotKey)) lotsMap.set(lotKey, []);
            const lots = lotsMap.get(lotKey);
            if (ev.side === 'BUY' && ev.qty > 0) {
              const div = ev.cur === 'GBX' ? 100 : 1;
              lots.push({
                ticker: ev.ticker,
                qty: ev.qty,
                nativeCost: (ev.qty * ev.price) / div,
                gbpCost: Math.max(0, ev.netVal + ev.fees),
                buyDay: ev.dayStr,
                cur: ev.cur
              });
              cash -= ev.netVal;
              if (ev.acct === 'invest') cashInv -= ev.netVal;
              else cashIsa -= ev.netVal;
            } else if (ev.side === 'SELL' && ev.qty > 0) {
              const totQty = lots.reduce((s, l) => s + l.qty, 0);
              const keepFrac = totQty > 1e-9 ? Math.max(0, 1 - ev.qty / totQty) : 0;
              if (keepFrac < 1e-6) {
                lots.length = 0;
              } else {
                for (const l of lots) {
                  l.qty *= keepFrac;
                  l.nativeCost *= keepFrac;
                  l.gbpCost *= keepFrac;
                }
              }
              cash += ev.netVal;
              if (ev.acct === 'invest') cashInv += ev.netVal;
              else cashIsa += ev.netVal;
            }
          }
        }

        const isWeekday = dow !== 0 && dow !== 6;
        if (!isWeekday && !dayHadActivity && !isMonthEnd) continue;

        const fxUsd = lookupPrice(fxUsdHist, dayStr) || 1.27;
        const fxEur = lookupPrice(fxEurHist, dayStr) || 1.18;

        let eqMtm = 0, eqBook = 0;
        const allocBySym = new Map();
        for (const [lotKey, lots] of lotsMap.entries()) {
          if (!lots.length) continue;
          const isInvLot = lotKey.startsWith('invest:');
          const ticker = lots[0].ticker || lotKey.split(':').slice(1).join(':');
          const cur = lots[0].cur;
          const ySym = resolveYahooSym(ticker, cur);
          uniqueSyms.add(ySym);
          const ph = priceDB.get(ySym);
          const pm = lookupPrice(ph, dayStr);
          const fxRate = cur === 'EUR' ? fxEur : fxUsd;
          let hBook = 0, hMtm = 0;
          for (const lot of lots) {
            hBook += lot.gbpCost;
            const pb = lookupPrice(ph, lot.buyDay);
            if (pm && pb && pb > 0) {
              const nativeMtm = lot.nativeCost * (pm / pb);
              hMtm += (cur === 'GBP' || cur === 'GBX') ? nativeMtm : (nativeMtm / fxRate);
            } else {
              hMtm += lot.gbpCost;
            }
          }
          eqBook += hBook;
          eqMtm += hMtm;
          if (hMtm >= 0.5) {
            const sName = shortSym(ticker);
            const prev = allocBySym.get(sName);
            if (prev) {
              prev.val += hMtm;
              if (isInvLot) prev.invVal += hMtm;
              else prev.isaVal += hMtm;
            } else {
              allocBySym.set(sName, {
                sym: sName,
                val: hMtm,
                cur,
                isaVal: isInvLot ? 0 : hMtm,
                invVal: isInvLot ? hMtm : 0
              });
            }
          }
        }

        const totalVal = isLatestDay && snap.summary?.totalValue != null
          ? +Number(snap.summary.totalValue).toFixed(2)
          : +Math.max(0, cash + eqMtm).toFixed(2);
        const bookVal = isLatestDay && snap.summary?.investments?.totalCost != null
          ? +Math.max(0, liveCash + Number(snap.summary.investments.totalCost)).toFixed(2)
          : +Math.max(0, cash + eqBook).toFixed(2);
        const unrealised = +(totalVal - bookVal).toFixed(2);

        let alloc;
        if (isLatestDay && Array.isArray(snap.positions) && snap.positions.length) {
          const liveSorted = [...snap.positions]
            .filter(p => Number(p.walletImpact?.currentValue || 0) >= 0.5)
            .sort((a, b) => Number(b.walletImpact?.currentValue || 0) - Number(a.walletImpact?.currentValue || 0));
          alloc = liveSorted.map(p => {
            const baseTuple = [
              shortSym(p.instrument?.ticker || p.ticker),
              +Number(p.walletImpact?.currentValue || 0).toFixed(2),
              (p.instrument?.currency || 'GBP').toUpperCase()
            ];
            if (scope === 'both' && p.accountSplit) {
              baseTuple.push([+Number(p.accountSplit.isa || 0).toFixed(2), +Number(p.accountSplit.invest || 0).toFixed(2)]);
            }
            return baseTuple;
          });
          const liveEqSum = liveSorted.reduce((s, p) => s + Number(p.walletImpact?.currentValue || 0), 0);
          const cashValLive = Math.max(liveCash, Math.max(0, totalVal - liveEqSum));
          if (cashValLive >= 1) {
            const cashTuple = ['Cash', +cashValLive.toFixed(2), 'GBP'];
            if (scope === 'both' && snap.summary?.accountSplit) {
              cashTuple.push([
                +Number(snap.summary.accountSplit.isaCash || 0).toFixed(2),
                +Number(snap.summary.accountSplit.investCash || 0).toFixed(2)
              ]);
            }
            alloc.push(cashTuple);
          }
          alloc.sort((a, b) => b[1] - a[1]);
        } else {
          const holdingsForAlloc = [...allocBySym.values()].sort((a, b) => b.val - a.val);
          alloc = holdingsForAlloc.map(h => scope === 'both'
            ? [h.sym, +h.val.toFixed(2), h.cur, [+h.isaVal.toFixed(2), +h.invVal.toFixed(2)]]
            : [h.sym, +h.val.toFixed(2), h.cur]
          );
          const cashVal = Math.max(0, cash);
          if (cashVal >= 1) {
            if (scope === 'both') {
              const cIsa = Math.max(0, cashIsa);
              const cInv = Math.max(0, cashInv);
              alloc.push(['Cash', +cashVal.toFixed(2), 'GBP', [+cIsa.toFixed(2), +cInv.toFixed(2)]]);
            } else {
              alloc.push(['Cash', +cashVal.toFixed(2), 'GBP']);
            }
          }
          alloc.sort((a, b) => b[1] - a[1]);
        }

        const sp500Val = spPx ? +Math.max(0, spUnits * spPx).toFixed(2) : null;
        const nasdaqVal = nqPx ? +Math.max(0, nqUnits * nqPx).toFixed(2) : null;

        dailySeries.push({
          t: new Date(dayStr + 'T16:00:00Z').getTime(),
          v: totalVal,
          bookVal,
          unrealised,
          pnl: +(totalVal - netDep).toFixed(2),
          realisedOnly: +(bookVal - netDep).toFixed(2),
          netDeposits: +netDep.toFixed(2),
          sp500Val,
          sp500Pnl: sp500Val !== null ? +(sp500Val - netDep).toFixed(2) : null,
          nasdaqVal,
          nasdaqPnl: nasdaqVal !== null ? +(nasdaqVal - netDep).toFixed(2) : null,
          alloc
        });
      }

      const symbolsPriced = [...uniqueSyms].filter(s => priceDB.has(s)).length;
      sendJson(res, 200, {
        account: scope,
        valuationMode: symbolsPriced > 0 ? 'mark-to-market' : 'book-cost',
        symbolsPriced,
        symbolsTotal: uniqueSyms.size,
        points: dailySeries.length,
        earliestDate: dailySeries[0] ? new Date(dailySeries[0].t).toISOString().slice(0, 10) : null,
        latestDate: dailySeries.length ? new Date(dailySeries[dailySeries.length - 1].t).toISOString().slice(0, 10) : null,
        netDeposits: +netDep.toFixed(2),
        totalOrderFees: +cumFees.toFixed(2),
        dailySeries
      });
      return;
    }

    // True Mark-to-Market (Realised + Unrealised) Monthly Portfolio Valuation across all calendar months
    if (reqUrl.pathname === '/api/history/monthly') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'isa', true);
      const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
      const cacheFile = acctFile(scope, 'monthly_mtm_cache.json');
      const priceCacheFile = path.join(__dirname, 'data', 'yahoo_daily_cache.json');

      try {
        if (!forceRefresh && fs.existsSync(cacheFile)) {
          const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          const ageMs = Date.now() - new Date(cached.fetchedAt || 0).getTime();
          const hasDailyAndPos = Array.isArray(cached.months)
            && cached.months.length
            && Array.isArray(cached.months[0].days)
            && Array.isArray(cached.months[0].positions);
          if (hasDailyAndPos && ageMs < 30 * 60 * 1000) {
            sendJson(res, 200, { ...cached, account: scope, fromCache: true });
            return;
          }
        }
      } catch {}

      const { orders: ocItems, txs: tcItems, divs: dcItems, snap, symMap } = loadAccountData(scope);

      const shortSym = (ticker) => {
        if (!ticker) return '--';
        if (symMap[ticker]) return symMap[ticker];
        return String(ticker).replace(/_US_EQ$/i, '').replace(/l_EQ$/i, '').replace(/_EQ$/i, '').replace(/([A-Z]{2,5})[a-z]$/, '$1');
      };
      const resolveYahooSym = (ticker, cur) => {
        const short = symMap[ticker] || String(ticker || '').replace(/_US_EQ$/i, '').replace(/[a-z]_EQ$/, '').replace(/_EQ$/i, '');
        if (cur === 'GBX' || /l_EQ$/.test(ticker)) return short.endsWith('.L') ? short : `${short}.L`;
        const exMap = { p: '.PA', d: '.DE', a: '.AS', s: '.SW', m: '.MC', b: '.BR', i: '.MI' };
        const em = String(ticker || '').match(/([a-z])_EQ$/);
        if (em && exMap[em[1]]) return short.endsWith(exMap[em[1]]) ? short : `${short}${exMap[em[1]]}`;
        return short;
      };

      const events = [];
      for (const t of tcItems) {
        const ts = new Date(t.dateTime).getTime();
        if (!isFinite(ts)) continue;
        const rawAmt = Number(t.amount || 0);
        const tCur = String(t.currency || 'GBP').toUpperCase();
        const amt = tCur === 'USD' ? rawAmt / 1.27 : (tCur === 'EUR' ? rawAmt / 1.18 : rawAmt);
        const tType = String(t.type || '').toUpperCase();
        if (tType === 'INTEREST_ON_FREE_CASH' || tType === 'LENDING_INTEREST' || tType === 'CASHBACK') {
          events.push({ ts, kind: 'cash', dep: 0, pnl: amt });
        } else {
          events.push({ ts, kind: 'cash', dep: amt, pnl: 0 });
        }
      }
      for (const d of dcItems) {
        const ts = new Date(d.paidOn).getTime();
        if (!isFinite(ts)) continue;
        events.push({ ts, kind: 'cash', dep: 0, pnl: Number(d.amount || 0) });
      }
      for (const { row, acct, ts, seq } of sortOrdersByExecution(ocItems)) {
        const wi = row.fill?.walletImpact;
        if (!wi) continue;
        const ticker = row.order?.instrument?.ticker || row.order?.ticker;
        const cur = (row.order?.instrument?.currency || 'USD').toUpperCase();
        const side = (row.order?.side || (row.fill.quantity < 0 ? 'SELL' : 'BUY')).toUpperCase();
        const qty = Math.abs(Number(row.fill.quantity || 0));
        const price = Number(row.fill.price || 0);
        const netVal = Math.abs(Number(wi.netValue || 0));
        const taxes = (wi.taxes || []).reduce((s, x) => s + Number(x.quantity || 0), 0);
        const realisedPnl = Number(wi.realisedProfitLoss || 0);
        events.push({ ts, seq, dayStr: new Date(ts).toISOString().slice(0, 10), kind: 'order', acct: row._acct || acct || scope, ticker, cur, side, qty, price, netVal, fees: taxes, realisedPnl });
      }
      events.sort((a, b) => (a.ts - b.ts) || ((a.seq || 0) - (b.seq || 0)));
      if (!events.length) {
        sendJson(res, 200, { account: scope, fetchedAt: new Date().toISOString(), months: [] });
        return;
      }

      const firstDt = new Date(events[0].ts);
      const firstDayStr = firstDt.toISOString().slice(0, 10);
      const nowDt = new Date();
      const todayStr = nowDt.toISOString().slice(0, 10);
      const recentCutoffTs = Date.now() - 45 * 86400 * 1000;

      let idx = 0, cash = 0, netDep = 0;
      const lotsMap = new Map(); // `${acct}:${ticker}` -> lots[]
      const uniqueSymbols = new Set();
      const symFirstDay = new Map();
      const recentSymbols = new Set(['GBPUSD=X', 'GBPEUR=X']);
      const daySnapshots = [];
      const monthActivityMap = new Map(); // mk -> Map<ticker, { ticker, sym, cur, buys, sells, realisedPnl, peakBookCost }>

      const getMonthPosEntry = (mk, ticker, cur) => {
        if (!monthActivityMap.has(mk)) monthActivityMap.set(mk, new Map());
        const mMap = monthActivityMap.get(mk);
        if (!mMap.has(ticker)) {
          mMap.set(ticker, { ticker, sym: shortSym(ticker), cur: cur || 'USD', buys: 0, sells: 0, realisedPnl: 0, peakBookCost: 0 });
        }
        return mMap.get(ticker);
      };

      const startCursor = new Date(Date.UTC(firstDt.getUTCFullYear(), firstDt.getUTCMonth(), firstDt.getUTCDate()));
      const endCursor = new Date(Date.UTC(nowDt.getUTCFullYear(), nowDt.getUTCMonth(), nowDt.getUTCDate()));
      let activeMonthKey = null;

      for (let d = new Date(startCursor); d <= endCursor; d.setUTCDate(d.getUTCDate() + 1)) {
        const yr = d.getUTCFullYear();
        const mo = d.getUTCMonth();
        const dayNum = d.getUTCDate();
        const dow = d.getUTCDay();
        const dayStr = d.toISOString().slice(0, 10);
        const mk = `${yr}-${String(mo + 1).padStart(2, '0')}`;
        const dayEndTs = Date.UTC(yr, mo, dayNum, 23, 59, 59, 999);
        const nextDay = new Date(Date.UTC(yr, mo, dayNum + 1));
        const isMonthEnd = nextDay.getUTCMonth() !== mo || dayStr === todayStr;

        // Seed new month with all currently open holdings carried over from prior month
        if (mk !== activeMonthKey) {
          activeMonthKey = mk;
          if (!monthActivityMap.has(mk)) monthActivityMap.set(mk, new Map());
          const costByTicker = new Map();
          const curByTicker = new Map();
          for (const [lotKey, lots] of lotsMap.entries()) {
            if (!lots.length) continue;
            const ticker = lots[0].ticker || lotKey.split(':').slice(1).join(':');
            const costSum = lots.reduce((s, l) => s + l.gbpCost, 0);
            costByTicker.set(ticker, (costByTicker.get(ticker) || 0) + costSum);
            curByTicker.set(ticker, lots[0].cur);
          }
          for (const [ticker, costSum] of costByTicker.entries()) {
            const entry = getMonthPosEntry(mk, ticker, curByTicker.get(ticker));
            if (costSum > entry.peakBookCost) entry.peakBookCost = costSum;
          }
        }

        let dayHadActivity = false;
        let trCount = 0;
        let trPnl = 0;
        const trSyms = [];

        while (idx < events.length && events[idx].ts <= dayEndTs) {
          const ev = events[idx++];
          dayHadActivity = true;
          if (ev.kind === 'cash') {
            netDep += ev.dep;
            cash += ev.dep + ev.pnl;
          } else {
            const lotKey = `${ev.acct}:${ev.ticker}`;
            if (!lotsMap.has(lotKey)) lotsMap.set(lotKey, []);
            const lots = lotsMap.get(lotKey);
            const posRec = getMonthPosEntry(mk, ev.ticker, ev.cur);
            if (ev.side === 'BUY') {
              const div = ev.cur === 'GBX' ? 100 : 1;
              lots.push({
                ticker: ev.ticker,
                qty: ev.qty,
                nativeCost: (ev.qty * ev.price) / div,
                gbpCost: Math.max(0, ev.netVal + ev.fees),
                buyDay: ev.dayStr,
                cur: ev.cur
              });
              cash -= ev.netVal;
              posRec.buys += 1;
              const costNow = lots.reduce((s, l) => s + l.gbpCost, 0);
              if (costNow > posRec.peakBookCost) posRec.peakBookCost = costNow;
            } else {
              const totQty = lots.reduce((s, l) => s + l.qty, 0);
              const costBefore = lots.reduce((s, l) => s + l.gbpCost, 0);
              if (costBefore > posRec.peakBookCost) posRec.peakBookCost = costBefore;
              const keepFrac = totQty > 1e-9 ? Math.max(0, 1 - ev.qty / totQty) : 0;
              if (keepFrac < 1e-6) {
                lots.length = 0;
              } else {
                for (const l of lots) {
                  l.qty *= keepFrac;
                  l.nativeCost *= keepFrac;
                  l.gbpCost *= keepFrac;
                }
              }
              cash += ev.netVal;
              posRec.sells += 1;
              posRec.realisedPnl += ev.realisedPnl;
              trCount += 1;
              trPnl += ev.realisedPnl;
              const sName = shortSym(ev.ticker);
              if (!trSyms.includes(sName) && trSyms.length < 4) trSyms.push(sName);
            }
          }
        }

        const isWeekday = dow !== 0 && dow !== 6;
        if (!isWeekday && !dayHadActivity && !isMonthEnd) continue;

        const openHoldings = [];
        for (const [lotKey, lots] of lotsMap.entries()) {
          if (!lots.length) continue;
          const ticker = lots[0].ticker || lotKey.split(':').slice(1).join(':');
          const cur = lots[0].cur;
          const ySym = resolveYahooSym(ticker, cur);
          uniqueSymbols.add(ySym);
          if (!symFirstDay.has(ySym)) symFirstDay.set(ySym, dayStr);
          if (dayEndTs >= recentCutoffTs) recentSymbols.add(ySym);
          openHoldings.push({ ticker, ySym, cur, lots: lots.map(l => ({ ...l })) });
        }

        daySnapshots.push({
          dayStr,
          yr,
          mo,
          mk,
          isMonthEnd,
          isWeekday,
          dayHadActivity,
          cash: +cash.toFixed(2),
          netDep: +netDep.toFixed(2),
          openHoldings,
          tr: trCount,
          trPnl: +trPnl.toFixed(2),
          trSyms
        });
      }

      const fetchYahooDaily = async (sym) => {
        const p1 = Math.floor(events[0].ts / 1000) - 10 * 86400;
        const p2 = Math.floor(Date.now() / 1000) + 86400;
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${p1}&period2=${p2}&interval=1d`;
        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!r.ok) return null;
        const j = await r.json();
        const res0 = j?.chart?.result?.[0];
        const ts = res0?.timestamp || [];
        const closes = res0?.indicators?.quote?.[0]?.close || [];
        const map = new Map();
        for (let i = 0; i < ts.length; i++) {
          if (closes[i] != null && isFinite(closes[i]) && closes[i] > 0) {
            map.set(new Date(ts[i] * 1000).toISOString().slice(0, 10), +Number(closes[i]).toFixed(6));
          }
        }
        if (!map.size) return null;
        const days = [...map.keys()].sort();
        return { days, vals: days.map(k => map.get(k)), map };
      };

      const lookupPrice = (hist, dayStr) => {
        if (!hist || !hist.days.length) return null;
        if (hist.map.has(dayStr)) return hist.map.get(dayStr);
        let lo = 0, hi = hist.days.length - 1, ans = null;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (hist.days[mid] <= dayStr) { ans = hist.days[mid]; lo = mid + 1; }
          else hi = mid - 1;
        }
        return ans ? hist.map.get(ans) : hist.map.get(hist.days[0]);
      };

      try {
        // Load persistent Yahoo daily close cache so only missing, earlier-needed, or recently-active symbols are fetched
        let diskPrices = {};
        try {
          if (fs.existsSync(priceCacheFile)) {
            diskPrices = JSON.parse(fs.readFileSync(priceCacheFile, 'utf8')).prices || {};
          }
        } catch {}

        const allSyms = [...new Set([...uniqueSymbols, 'GBPUSD=X', 'GBPEUR=X'])];
        const priceDB = new Map();
        const toFetch = [];
        for (const s of allSyms) {
          const cachedSym = diskPrices[s];
          const needDay = symFirstDay.get(s) || firstDayStr;
          const needsEarlier = cachedSym?.days?.length && needDay < cachedSym.days[0] && cachedSym.earliestReq !== firstDayStr;
          const needsRefresh = forceRefresh || !cachedSym || recentSymbols.has(s) || needsEarlier;
          if (!needsRefresh && cachedSym && Array.isArray(cachedSym.days) && cachedSym.days.length) {
            const m = new Map();
            for (let i = 0; i < cachedSym.days.length; i++) m.set(cachedSym.days[i], cachedSym.vals[i]);
            priceDB.set(s, { days: cachedSym.days, vals: cachedSym.vals, map: m });
          } else {
            toFetch.push(s);
          }
        }

        // Fetch missing / recent / earlier-range symbols in polite batches of 15
        for (let b = 0; b < toFetch.length; b += 15) {
          const batch = toFetch.slice(b, b + 15);
          const results = await Promise.all(batch.map(async s => [s, await fetchYahooDaily(s).catch(() => null)]));
          for (const [s, hist] of results) {
            if (hist) {
              // Merge with any older cached days if existing cache started earlier
              const prev = diskPrices[s];
              if (prev?.days?.length && prev.days[0] < hist.days[0]) {
                const merged = new Map();
                for (let i = 0; i < prev.days.length; i++) merged.set(prev.days[i], prev.vals[i]);
                for (let i = 0; i < hist.days.length; i++) merged.set(hist.days[i], hist.vals[i]);
                const days = [...merged.keys()].sort();
                const vals = days.map(k => merged.get(k));
                priceDB.set(s, { days, vals, map: merged });
                diskPrices[s] = { days, vals, earliestReq: prev.earliestReq && prev.earliestReq < firstDayStr ? prev.earliestReq : firstDayStr };
              } else {
                priceDB.set(s, hist);
                diskPrices[s] = { days: hist.days, vals: hist.vals, earliestReq: firstDayStr };
              }
            } else if (diskPrices[s]?.days?.length) {
              const cachedSym = diskPrices[s];
              const m = new Map();
              for (let i = 0; i < cachedSym.days.length; i++) m.set(cachedSym.days[i], cachedSym.vals[i]);
              priceDB.set(s, { days: cachedSym.days, vals: cachedSym.vals, map: m });
              diskPrices[s].earliestReq = firstDayStr;
            } else {
              // Mark permanently missing/delisted so we don't re-fetch every time unless forceRefresh
              diskPrices[s] = { days: [], vals: [], earliestReq: firstDayStr };
            }
          }
        }

        try {
          fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
          fs.writeFileSync(priceCacheFile, JSON.stringify({ updatedAt: new Date().toISOString(), prices: diskPrices }));
        } catch {}

        const fxUsdHist = priceDB.get('GBPUSD=X');
        const fxEurHist = priceDB.get('GBPEUR=X');
        const liveCash = computeEffectiveCash(snap.summary);
        const livePosMap = new Map();
        for (const p of (snap.positions || [])) {
          const tk = p.instrument?.ticker || p.ticker;
          if (tk) livePosMap.set(tk, p);
        }

        let prevDayMtmPnl = 0, prevDayBookPnl = 0, prevDayEndV = 0, prevDayBookV = 0, prevDayDep = 0;
        let prevMonthMtmPnl = 0, prevMonthBookPnl = 0, prevMonthEndV = 0, prevMonthBookV = 0, prevMonthDep = 0;
        const daysByMonth = new Map();
        const months = [];

        for (let di = 0; di < daySnapshots.length; di++) {
          const ds = daySnapshots[di];
          const isLatestDay = di === daySnapshots.length - 1;
          const fxUsd = lookupPrice(fxUsdHist, ds.dayStr) || 1.27;
          const fxEur = lookupPrice(fxEurHist, ds.dayStr) || 1.18;

          let eqMtm = 0, eqBook = 0;
          const holdingValuations = new Map(); // ticker -> { endQty, bookCost, mtmVal, cur }

          for (const h of ds.openHoldings) {
            const ph = priceDB.get(h.ySym);
            const pm = lookupPrice(ph, ds.dayStr);
            const fxRate = h.cur === 'EUR' ? fxEur : fxUsd;
            let hBook = 0, hMtm = 0, hQty = 0;
            for (const lot of h.lots) {
              hQty += lot.qty;
              hBook += lot.gbpCost;
              const pb = lookupPrice(ph, lot.buyDay);
              if (pm && pb && pb > 0) {
                const nativeMtm = lot.nativeCost * (pm / pb);
                hMtm += (h.cur === 'GBP' || h.cur === 'GBX') ? nativeMtm : (nativeMtm / fxRate);
              } else {
                hMtm += lot.gbpCost;
              }
            }
            eqBook += hBook;
            eqMtm += hMtm;
            const prevHv = holdingValuations.get(h.ticker);
            if (prevHv) {
              prevHv.endQty += hQty;
              prevHv.bookCost += hBook;
              prevHv.mtmVal += hMtm;
            } else {
              holdingValuations.set(h.ticker, { endQty: hQty, bookCost: hBook, mtmVal: hMtm, cur: h.cur });
            }
          }

          const totalVal = isLatestDay && snap.summary?.totalValue != null
            ? +Number(snap.summary.totalValue).toFixed(2)
            : +(ds.cash + eqMtm).toFixed(2);
          const bookVal = isLatestDay && snap.summary?.investments?.totalCost != null
            ? +(liveCash + Number(snap.summary.investments.totalCost)).toFixed(2)
            : +(ds.cash + eqBook).toFixed(2);

          const cumMtmPnl = +(totalVal - ds.netDep).toFixed(2);
          const cumBookPnl = +(bookVal - ds.netDep).toFixed(2);
          const dayPnl = +(cumMtmPnl - prevDayMtmPnl).toFixed(2);
          const dayBookPnl = +(cumBookPnl - prevDayBookPnl).toFixed(2);
          const dayDep = +(ds.netDep - prevDayDep).toFixed(2);
          const capDayMtm = Math.max(prevDayEndV + Math.max(0, dayDep), totalVal - dayPnl, 1);
          const capDayBook = Math.max(prevDayBookV + Math.max(0, dayDep), bookVal - dayBookPnl, 1);

          if (!daysByMonth.has(ds.mk)) daysByMonth.set(ds.mk, []);
          daysByMonth.get(ds.mk).push({
            d: ds.dayStr,
            v: totalVal,
            bookV: bookVal,
            unrl: +(totalVal - bookVal).toFixed(2),
            pnl: dayPnl,
            pct: +((dayPnl / capDayMtm) * 100).toFixed(2),
            bPnl: dayBookPnl,
            bPct: +((dayBookPnl / capDayBook) * 100).toFixed(2),
            dep: dayDep,
            tr: ds.tr,
            trPnl: ds.trPnl,
            trSyms: ds.trSyms
          });

          prevDayMtmPnl = cumMtmPnl;
          prevDayBookPnl = cumBookPnl;
          prevDayEndV = totalVal;
          prevDayBookV = bookVal;
          prevDayDep = ds.netDep;

          if (ds.isMonthEnd) {
            const monthPnl = +(cumMtmPnl - prevMonthMtmPnl).toFixed(2);
            const bookMonthPnl = +(cumBookPnl - prevMonthBookPnl).toFixed(2);
            const netDepAdded = +(ds.netDep - prevMonthDep).toFixed(2);
            const capBaseMtm = Math.max(prevMonthEndV + Math.max(0, netDepAdded), totalVal - monthPnl, 1);
            const capBaseBook = Math.max(prevMonthBookV + Math.max(0, netDepAdded), bookVal - bookMonthPnl, 1);
            const endCash = isLatestDay && snap.summary?.cash ? +liveCash.toFixed(2) : ds.cash;

            // Build complete positions list for this month (both held at month-end and closed during month)
            const mAct = monthActivityMap.get(ds.mk) || new Map();
            const positions = [];
            for (const rec of mAct.values()) {
              const hv = holdingValuations.get(rec.ticker);
              const livePos = isLatestDay ? livePosMap.get(rec.ticker) : null;
              const isHeld = Boolean(livePos || (hv && hv.endQty > 1e-6));
              let endQty = 0, bookCost = 0, mtmVal = 0, unrealised = 0;
              if (livePos) {
                endQty = Number(livePos.quantity || 0);
                bookCost = Number(livePos.walletImpact?.totalCost ?? (hv?.bookCost || 0));
                mtmVal = Number(livePos.walletImpact?.currentValue ?? (hv?.mtmVal || 0));
                unrealised = Number(livePos.walletImpact?.unrealizedProfitLoss ?? (mtmVal - bookCost));
              } else if (hv && hv.endQty > 1e-6) {
                endQty = hv.endQty;
                bookCost = hv.bookCost;
                mtmVal = hv.mtmVal;
                unrealised = mtmVal - bookCost;
              }
              const unrealisedPct = bookCost > 0.01 ? (unrealised / bookCost) * 100 : 0;
              const weight = totalVal > 0.01 && isHeld ? (mtmVal / totalVal) * 100 : 0;
              positions.push({
                ticker: rec.ticker,
                sym: rec.sym,
                cur: rec.cur,
                status: isHeld ? 'held' : 'closed',
                endQty: +endQty.toFixed(4),
                bookCost: +bookCost.toFixed(2),
                mtmVal: +mtmVal.toFixed(2),
                weight: +weight.toFixed(2),
                unrealised: +unrealised.toFixed(2),
                unrealisedPct: +unrealisedPct.toFixed(2),
                peakBookCost: +Math.max(rec.peakBookCost, bookCost).toFixed(2),
                buys: rec.buys,
                sells: rec.sells,
                realisedPnl: +rec.realisedPnl.toFixed(2)
              });
            }
            positions.sort((a, b) => {
              if (a.status !== b.status) return a.status === 'held' ? -1 : 1;
              if (a.status === 'held') return b.mtmVal - a.mtmVal;
              return (Math.abs(b.realisedPnl) + b.peakBookCost * 0.25) - (Math.abs(a.realisedPnl) + a.peakBookCost * 0.25);
            });

            months.push({
              key: ds.mk,
              yr: ds.yr,
              mo: ds.mo,
              startTs: Date.UTC(ds.yr, ds.mo, 1),
              endTs: Date.UTC(ds.yr, ds.mo + 1, 0, 23, 59, 59),
              totalVal,
              bookVal,
              endCash,
              unrealised: +(totalVal - bookVal).toFixed(2),
              netDep: ds.netDep,
              netDepAdded,
              pnl: monthPnl,
              pct: +((monthPnl / capBaseMtm) * 100).toFixed(2),
              bookPnl: bookMonthPnl,
              bookPct: +((bookMonthPnl / capBaseBook) * 100).toFixed(2),
              startV: prevMonthEndV || totalVal,
              days: daysByMonth.get(ds.mk) || [],
              positions
            });

            prevMonthMtmPnl = cumMtmPnl;
            prevMonthBookPnl = cumBookPnl;
            prevMonthEndV = totalVal;
            prevMonthBookV = bookVal;
            prevMonthDep = ds.netDep;
          }
        }

        const payload = {
          fetchedAt: new Date().toISOString(),
          symbolsPriced: allSyms.filter(s => priceDB.get(s)).length,
          symbolsTotal: allSyms.length,
          months
        };
        try {
          fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
          fs.writeFileSync(cacheFile, JSON.stringify(payload));
        } catch {}
        sendJson(res, 200, payload);
      } catch (err) {
        if (fs.existsSync(cacheFile)) {
          sendJson(res, 200, { ...JSON.parse(fs.readFileSync(cacheFile, 'utf8')), stale: true });
        } else {
          sendJson(res, 502, { error: `Monthly MTM failed: ${err.message}` });
        }
      }
      return;
    }

    // Real Intraday Portfolio OHLC Candles (1m over 7d, 5m over 60d, 1h over 2y) with exact historical share-count & cash replay
    if (reqUrl.pathname === '/api/history/intraday') {
      const scope = normalizeAccountScope(reqUrl.searchParams.get('account') || req.headers['x-t212-account'] || 'isa', true);
      const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
      const cacheFile = acctFile(scope, 'intraday_cache.json');
      try {
        if (!forceRefresh && fs.existsSync(cacheFile)) {
          const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          const ageMs = Date.now() - new Date(cached.fetchedAt || 0).getTime();
          if (cached.historicalReplay === true && cached.m1?.length && cached.h1?.length && ageMs < 60 * 1000) {
            sendJson(res, 200, { ...cached, account: scope, fromCache: true });
            return;
          }
        }
      } catch {}

      const { orders: oc, txs: tc, divs: dc, snap, symMap } = loadAccountData(scope);
      const dailyCache = readJsonFileSafe(path.join(__dirname, 'data', 'yahoo_daily_cache.json')).prices || {};

      const walletCur = (snap.summary?.currency || 'GBP').toUpperCase();
      const liveCash = computeEffectiveCash(snap.summary);
      const livePositions = (snap.positions || []).filter(p => Number(p.quantity || 0) > 0);
      const livePosMap = new Map();
      for (const p of livePositions) {
        const raw = p.instrument?.ticker || p.ticker;
        if (raw) livePosMap.set(raw, p);
      }

      // Build chronological account events (deposits, withdrawals, interest, dividends, order fills)
      const events = [];
      for (const t of tc) {
        const ts = new Date(t.dateTime).getTime();
        if (!isFinite(ts)) continue;
        const rawAmt = Number(t.amount || 0);
        const tCur = String(t.currency || 'GBP').toUpperCase();
        const amt = tCur === 'USD' ? rawAmt / 1.27 : (tCur === 'EUR' ? rawAmt / 1.18 : rawAmt);
        const tType = String(t.type || '').toUpperCase();
        if (tType === 'INTEREST_ON_FREE_CASH' || tType === 'LENDING_INTEREST' || tType === 'CASHBACK') {
          events.push({ ts, kind: 'cash', dep: 0, pnl: amt });
        } else {
          events.push({ ts, kind: 'cash', dep: amt, pnl: 0 });
        }
      }
      for (const d of dc) {
        const ts = new Date(d.paidOn).getTime();
        if (!isFinite(ts)) continue;
        events.push({ ts, kind: 'cash', dep: 0, pnl: Number(d.amount || 0) });
      }
      for (const { row, ts, seq } of sortOrdersByExecution(oc)) {
        const wi = row.fill?.walletImpact;
        if (!wi) continue;
        const ticker = row.order?.instrument?.ticker || row.order?.ticker;
        if (!ticker) continue;
        const cur = (row.order?.instrument?.currency || 'USD').toUpperCase();
        const side = (row.order?.side || (row.fill.quantity < 0 ? 'SELL' : 'BUY')).toUpperCase();
        const qty = Math.abs(Number(row.fill.quantity || 0));
        const price = Number(row.fill.price || 0);
        const netVal = Math.abs(Number(wi.netValue || 0));
        const fees = Array.isArray(wi.taxes) ? wi.taxes.reduce((s, x) => s + Number(x.quantity || 0), 0) : 0;
        events.push({ ts, seq, dayStr: new Date(ts).toISOString().slice(0, 10), kind: 'order', ticker, cur, side, qty, price, netVal, fees });
      }
      events.sort((a, b) => (a.ts - b.ts) || ((a.seq || 0) - (b.seq || 0)));

      if (!events.length && !livePositions.length) {
        sendJson(res, 200, { account: scope, fetchedAt: new Date().toISOString(), currency: walletCur, historicalReplay: true, positionsUsed: [], h1: [], m1: [], m5: [] });
        return;
      }

      // Compute exact end-of-replay cash so we can anchor to live Trading 212 cash (offset is ~£0 when caches are synced)
      let finalReplayCash = 0;
      for (const ev of events) {
        if (ev.kind === 'cash') finalReplayCash += ev.dep + ev.pnl;
        else if (ev.side === 'BUY') finalReplayCash -= ev.netVal;
        else finalReplayCash += ev.netVal;
      }
      const cashOffset = snap.summary ? (liveCash - finalReplayCash) : 0;

      const makeSpec = (raw, instCurRaw) => {
        const instCur = (instCurRaw || 'USD').toUpperCase();
        const short = symMap[raw] || raw.replace(/_US_EQ$/i, '').replace(/[a-z]_EQ$/, '').replace(/_EQ$/i, '');
        let yahooSym = short;
        let divisor = 1;
        const exMap = { p: '.PA', d: '.DE', a: '.AS', s: '.SW', m: '.MC', b: '.BR', i: '.MI' };
        const em = String(raw || '').match(/([a-z])_EQ$/);
        if (instCur === 'GBX' || /l_EQ$/.test(raw)) {
          yahooSym = short.endsWith('.L') ? short : `${short}.L`;
          if (instCur === 'GBX') divisor = 100;
        } else if (em && exMap[em[1]]) {
          yahooSym = short.endsWith(exMap[em[1]]) ? short : `${short}${exMap[em[1]]}`;
        }
        const quoteCur = instCur === 'GBX' ? 'GBP' : instCur;
        const fxPair = quoteCur === walletCur ? null : `${walletCur}${quoteCur}=X`;
        const livePos = livePosMap.get(raw);
        let fallbackFx = quoteCur === 'EUR' ? 1.18 : 1.27;
        if (livePos) {
          const nativeVal = (Number(livePos.quantity || 0) * Number(livePos.currentPrice || 0)) / divisor;
          const walletVal = Number(livePos.walletImpact?.currentValue || 0);
          if (nativeVal > 0 && walletVal > 0) fallbackFx = nativeVal / walletVal;
        }
        return { raw, short, yahooSym, divisor, quoteCur, fxPair, fallbackFx };
      };

      const lookupDailyFallback = (ySym, dayStr) => {
        const entry = dailyCache[ySym];
        if (!entry || !Array.isArray(entry.days) || !entry.days.length) return null;
        let lo = 0, hi = entry.days.length - 1, ans = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (entry.days[mid] <= dayStr) { ans = mid; lo = mid + 1; }
          else hi = mid - 1;
        }
        return entry.vals[ans] ?? null;
      };

      const fetchYahooIntraday = async (sym, range, interval, withSplits = false) => {
        const prePost = interval === '1m' ? 'true' : 'false';
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=${prePost}${withSplits ? '&events=splits' : ''}`;
        const r = await fetch(url, {
          signal: AbortSignal.timeout(15_000),
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!r.ok) return withSplits ? { map: new Map(), splits: [] } : new Map();
        const j = await r.json();
        const res0 = j?.chart?.result?.[0];
        const ts = res0?.timestamp || [];
        const q = res0?.indicators?.quote?.[0] || {};
        const map = new Map();
        for (let i = 0; i < ts.length; i++) {
          const c = q.close?.[i];
          if (c != null && isFinite(c)) {
            map.set(ts[i] * 1000, {
              o: q.open?.[i] != null && isFinite(q.open[i]) ? q.open[i] : c,
              h: q.high?.[i] != null && isFinite(q.high[i]) ? q.high[i] : c,
              l: q.low?.[i] != null && isFinite(q.low[i]) ? q.low[i] : c,
              c,
              vol: q.volume?.[i] != null && isFinite(q.volume[i]) ? q.volume[i] : 0
            });
          }
        }
        if (!withSplits) return map;
        const rawSplits = res0?.events?.splits || {};
        const splits = Object.values(rawSplits)
          .filter(s => s && Number(s.date) > 0 && Number(s.numerator) > 0 && Number(s.denominator) > 0)
          .map(s => [Number(s.date), Number(s.numerator), Number(s.denominator)])
          .sort((a, b) => a[0] - b[0]);
        return { map, splits };
      };

      const buildPortfolioBars = async (range, interval, intervalMs, lookbackDays) => {
        // Identify every ticker held or traded at any point during this intraday window
        const windowCutoff = Date.now() - lookbackDays * 86400 * 1000;
        const tickerCurMap = new Map();
        const dryQty = new Map();
        const dryCur = new Map();
        for (const ev of events) {
          if (ev.ts >= windowCutoff) {
            for (const [tk, q] of dryQty.entries()) {
              if (q > 1e-6) tickerCurMap.set(tk, dryCur.get(tk) || 'USD');
            }
          }
          if (ev.kind === 'order') {
            dryCur.set(ev.ticker, ev.cur);
            const curQ = dryQty.get(ev.ticker) || 0;
            const nextQ = ev.side === 'BUY' ? curQ + ev.qty : Math.max(0, curQ - ev.qty);
            if (nextQ < 1e-5) dryQty.delete(ev.ticker);
            else dryQty.set(ev.ticker, nextQ);
            if (ev.ts >= windowCutoff) tickerCurMap.set(ev.ticker, ev.cur);
          }
        }
        for (const [tk, q] of dryQty.entries()) {
          if (q > 1e-6) tickerCurMap.set(tk, dryCur.get(tk) || 'USD');
        }
        for (const p of livePositions) {
          const raw = p.instrument?.ticker || p.ticker;
          if (raw && !tickerCurMap.has(raw)) tickerCurMap.set(raw, p.instrument?.currency || 'USD');
        }

        const specs = [...tickerCurMap.entries()].map(([raw, cur]) => makeSpec(raw, cur));
        if (!specs.length) return { bars: [], tickersUsed: [] };
        const specIndexByRaw = new Map(specs.map((s, idx) => [s.raw, idx]));

        const fxPairs = [...new Set(specs.map(s => s.fxPair).filter(Boolean))];
        const [stockMaps, fxMaps] = await Promise.all([
          Promise.all(specs.map(s => fetchYahooIntraday(s.yahooSym, range, interval).catch(() => new Map()))),
          Promise.all(fxPairs.map(pair => fetchYahooIntraday(pair, range, interval).catch(() => new Map())))
        ]);

        // Sort each FX series so we can advance a pointer with fxTs <= t (FX prints 24h & can sit on different minutes)
        const fxSortedByPair = new Map();
        fxPairs.forEach((pair, idx) => {
          const entries = [...fxMaps[idx].entries()].sort((a, b) => a[0] - b[0]);
          fxSortedByPair.set(pair, { entries, ptr: 0 });
        });

        // Union of all equity timestamps across all tickers held in this window
        const tsSet = new Set();
        for (const m of stockMaps) {
          for (const t of m.keys()) tsSet.add(t);
        }
        const sortedTs = [...tsSet].sort((a, b) => a - b);
        if (!sortedTs.length) return { bars: [], tickersUsed: specs.map(s => s.short) };

        const firstDayStr = new Date(sortedTs[0]).toISOString().slice(0, 10);
        const lastFx = new Map();
        for (const s of specs) {
          if (!s.fxPair || lastFx.has(s.fxPair)) continue;
          const fxObj = fxSortedByPair.get(s.fxPair);
          const dailyFx = lookupDailyFallback(s.fxPair, firstDayStr);
          const initRate = dailyFx || (fxObj?.entries.length ? fxObj.entries[0][1].c : s.fallbackFx);
          lastFx.set(s.fxPair, initRate);
        }

        // Pre-seed each ticker's carry-forward price (daily close before window -> first intraday open -> live price)
        const lastClose = specs.map((s, idx) => {
          const dailyPx = lookupDailyFallback(s.yahooSym, firstDayStr);
          if (dailyPx && dailyPx > 0) return dailyPx;
          const m = stockMaps[idx];
          if (m && m.size) {
            for (const b of m.values()) return b.o;
          }
          const lp = livePosMap.get(s.raw);
          return lp ? Number(lp.currentPrice || 0) : 0;
        });

        // Replay state
        const useHistoricalReplay = events.length > 0;
        let evIdx = 0;
        let cash = useHistoricalReplay ? cashOffset : liveCash;
        let netDep = 0;
        const qtyArr = new Float64Array(specs.length);
        if (!useHistoricalReplay) {
          for (let i = 0; i < specs.length; i++) {
            const lp = livePosMap.get(specs[i].raw);
            qtyArr[i] = lp ? Number(lp.quantity || 0) : 0;
          }
        }

        const applyEvent = (ev) => {
          if (ev.kind === 'cash') {
            netDep += ev.dep;
            cash += ev.dep + ev.pnl;
          } else {
            const idx = specIndexByRaw.get(ev.ticker);
            if (ev.side === 'BUY') {
              if (idx !== undefined) {
                qtyArr[idx] += ev.qty;
                if (ev.price > 0 && lastClose[idx] <= 0) lastClose[idx] = ev.price;
              }
              cash -= ev.netVal;
            } else {
              if (idx !== undefined) {
                qtyArr[idx] = Math.max(0, qtyArr[idx] - ev.qty);
                if (qtyArr[idx] < 1e-5) qtyArr[idx] = 0;
              }
              cash += ev.netVal;
            }
          }
        };

        const bars = [];
        for (const t of sortedTs) {
          // Advance FX pointers up to bar open timestamp t
          for (const pair of fxPairs) {
            const fxObj = fxSortedByPair.get(pair);
            if (!fxObj) continue;
            while (fxObj.ptr < fxObj.entries.length && fxObj.entries[fxObj.ptr][0] <= t) {
              lastFx.set(pair, fxObj.entries[fxObj.ptr][1].c);
              fxObj.ptr++;
            }
          }

          // Advance all events that happened at or before bar open t
          if (useHistoricalReplay) {
            while (evIdx < events.length && events[evIdx].ts <= t) {
              applyEvent(events[evIdx++]);
            }
          }

          const cashOpen = cash;
          const qtyOpen = Float64Array.from(qtyArr);

          // Advance events that executed inside (t, t + intervalMs)
          let hadEventInBar = false;
          if (useHistoricalReplay) {
            const barEndTs = t + intervalMs - 1;
            while (evIdx < events.length && events[evIdx].ts <= barEndTs) {
              applyEvent(events[evIdx++]);
              hadEventInBar = true;
            }
          }

          let sumO = cashOpen, sumC = cash, sumH = cash, sumL = cash, sumVol = 0;
          let anyActive = false;

          for (let i = 0; i < specs.length; i++) {
            const s = specs[i];
            const qOpen = qtyOpen[i];
            const qClose = qtyArr[i];
            const rawBar = stockMaps[i].get(t);
            const prevPx = lastClose[i];
            const pxO = rawBar ? rawBar.o : prevPx;
            const pxH = rawBar ? rawBar.h : prevPx;
            const pxL = rawBar ? rawBar.l : prevPx;
            const pxC = rawBar ? rawBar.c : prevPx;
            if (rawBar) lastClose[i] = rawBar.c;

            if (qOpen <= 0 && qClose <= 0) continue;
            if (rawBar) {
              anyActive = true;
              sumVol += rawBar.vol || 0;
            }
            const fx = s.fxPair ? (lastFx.get(s.fxPair) || s.fallbackFx) : 1;
            const denom = s.divisor * fx;
            if (qOpen > 0) sumO += (qOpen * pxO) / denom;
            if (qClose > 0) sumC += (qClose * pxC) / denom;
            if (!hadEventInBar && qClose > 0) {
              sumH += (qClose * pxH) / denom;
              sumL += (qClose * pxL) / denom;
            }
          }

          // Include bars where a held stock printed OR a trade/cash event happened OR at least one window ticker printed while all-cash
          if (!anyActive && !hadEventInBar) {
            // If portfolio is 100% cash during market hours, still print flat bar so timeline stays continuous
            let totalHeld = 0;
            for (let i = 0; i < qtyArr.length; i++) totalHeld += qtyArr[i];
            if (totalHeld > 0) continue;
          }

          const o = +sumO.toFixed(2);
          const c = +sumC.toFixed(2);
          const h = hadEventInBar ? +Math.max(o, c).toFixed(2) : +Math.max(o, c, sumH).toFixed(2);
          const l = hadEventInBar ? +Math.min(o, c).toFixed(2) : +Math.min(o, c, sumL).toFixed(2);
          bars.push({
            t,
            o,
            h,
            l,
            c,
            v: c,
            vol: Math.round(sumVol),
            netDeposits: useHistoricalReplay ? +netDep.toFixed(2) : undefined
          });
        }
        return { bars, tickersUsed: specs.map(s => s.short) };
      };

      // Exact split-adjusted hourly (1h) portfolio candle replay across Yahoo's 730-trading-day window (Jan 2024 -> m5 start)
      const buildHourlyPortfolioBars = async (endBeforeTs) => {
        if (!events.length) return { bars: [], symbolsPriced: 0, symbolsTotal: 0 };
        const hourlyCacheFile = path.join(__dirname, 'data', 'yahoo_hourly_cache.json');
        let hourlyDisk = { calendar: [], fx: {}, bars: {}, splits: {} };
        try {
          if (fs.existsSync(hourlyCacheFile)) {
            const parsed = JSON.parse(fs.readFileSync(hourlyCacheFile, 'utf8'));
            hourlyDisk = {
              calendar: Array.isArray(parsed.calendar) ? parsed.calendar : [],
              fx: parsed.fx || {},
              bars: parsed.bars || {},
              splits: parsed.splits || {}
            };
          }
        } catch {}

        const hourlyStartFloor = Date.UTC(2024, 0, 1);
        const heldWindows = new Map(); // rawTicker -> { cur, minTs, maxTs }
        const dryQty = new Map();
        const dryCur = new Map();
        const recordHeld = (tk, cur, ts) => {
          const prev = heldWindows.get(tk);
          if (!prev) heldWindows.set(tk, { cur: cur || 'USD', minTs: ts, maxTs: ts });
          else {
            if (ts < prev.minTs) prev.minTs = ts;
            if (ts > prev.maxTs) prev.maxTs = ts;
            if (cur) prev.cur = cur;
          }
        };

        for (const ev of events) {
          if (ev.ts > endBeforeTs) break;
          if (ev.ts >= hourlyStartFloor) {
            for (const [tk, q] of dryQty.entries()) {
              if (q > 1e-6) recordHeld(tk, dryCur.get(tk) || 'USD', ev.ts);
            }
          }
          if (ev.kind === 'order') {
            dryCur.set(ev.ticker, ev.cur);
            const curQ = dryQty.get(ev.ticker) || 0;
            const nextQ = ev.side === 'BUY' ? curQ + ev.qty : Math.max(0, curQ - ev.qty);
            if (nextQ < 1e-5) dryQty.delete(ev.ticker);
            else dryQty.set(ev.ticker, nextQ);
            if (ev.ts >= hourlyStartFloor) recordHeld(ev.ticker, ev.cur, ev.ts);
          }
        }
        for (const [tk, q] of dryQty.entries()) {
          if (q > 1e-6) recordHeld(tk, dryCur.get(tk) || 'USD', endBeforeTs);
        }

        const specs = [...heldWindows.entries()].map(([raw, win]) => ({
          ...makeSpec(raw, win.cur),
          minTs: Math.max(hourlyStartFloor, win.minTs) - 7 * 86400 * 1000,
          maxTs: Math.min(endBeforeTs, win.maxTs) + 3 * 86400 * 1000
        }));

        // Fetch canonical US regular-session hourly calendar (SPY) + FX hourly if missing
        let dirtyCache = false;
        if (!hourlyDisk.calendar.length) {
          const spyMap = await fetchYahooIntraday('SPY', '730d', '1h').catch(() => new Map());
          if (spyMap.size) {
            hourlyDisk.calendar = [...spyMap.keys()].sort((a, b) => a - b).map(t => Math.floor(t / 1000));
            dirtyCache = true;
          }
        }
        for (const fxPair of ['GBPUSD=X', 'GBPEUR=X']) {
          if (!Array.isArray(hourlyDisk.fx[fxPair]) || !hourlyDisk.fx[fxPair].length) {
            const fm = await fetchYahooIntraday(fxPair, '730d', '1h').catch(() => new Map());
            if (fm.size) {
              hourlyDisk.fx[fxPair] = [...fm.entries()].sort((a, b) => a[0] - b[0]).map(([t, b]) => [Math.floor(t / 1000), +b.c.toFixed(6)]);
              dirtyCache = true;
            }
          }
        }

        // Group specs by yahooSym and merge their held windows
        const byYahooSym = new Map();
        for (const s of specs) {
          const prev = byYahooSym.get(s.yahooSym);
          if (!prev) byYahooSym.set(s.yahooSym, { minTs: s.minTs, maxTs: s.maxTs });
          else {
            if (s.minTs < prev.minTs) prev.minTs = s.minTs;
            if (s.maxTs > prev.maxTs) prev.maxTs = s.maxTs;
          }
        }

        const missingSyms = [];
        for (const ySym of byYahooSym.keys()) {
          if (!Object.prototype.hasOwnProperty.call(hourlyDisk.bars, ySym) || !Object.prototype.hasOwnProperty.call(hourlyDisk.splits, ySym)) {
            missingSyms.push(ySym);
          }
        }

        // Fetch missing symbols with exact split events in polite batches of 15
        for (let b = 0; b < missingSyms.length; b += 15) {
          const batch = missingSyms.slice(b, b + 15);
          const results = await Promise.all(batch.map(async ySym => [ySym, await fetchYahooIntraday(ySym, '730d', '1h', true).catch(() => ({ map: new Map(), splits: [] }))]));
          for (const [ySym, resObj] of results) {
            const win = byYahooSym.get(ySym);
            const m = resObj?.map;
            hourlyDisk.splits[ySym] = Array.isArray(resObj?.splits) ? resObj.splits : [];
            if (m && m.size) {
              const trimmed = [];
              for (const [t, bar] of [...m.entries()].sort((a, c) => a[0] - c[0])) {
                if (t >= win.minTs && t <= win.maxTs) {
                  trimmed.push([Math.floor(t / 1000), +bar.o.toFixed(5), +bar.h.toFixed(5), +bar.l.toFixed(5), +bar.c.toFixed(5)]);
                }
              }
              hourlyDisk.bars[ySym] = trimmed;
            } else {
              hourlyDisk.bars[ySym] = [];
            }
            dirtyCache = true;
          }
        }

        if (dirtyCache) {
          try {
            fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
            fs.writeFileSync(hourlyCacheFile, JSON.stringify({ updatedAt: new Date().toISOString(), ...hourlyDisk }));
          } catch {}
        }

        const sortedTs = hourlyDisk.calendar
          .map(sec => sec * 1000)
          .filter(t => t >= hourlyStartFloor && t < endBeforeTs);
        if (!sortedTs.length) return { bars: [], symbolsPriced: 0, symbolsTotal: byYahooSym.size };

        const barMapBySym = new Map();
        const barArrBySym = new Map();
        let symbolsPriced = 0;
        for (const ySym of byYahooSym.keys()) {
          const arr = hourlyDisk.bars[ySym];
          if (Array.isArray(arr) && arr.length) {
            symbolsPriced++;
            barArrBySym.set(ySym, arr);
            const m = new Map();
            for (const row of arr) m.set(row[0] * 1000, { o: row[1], h: row[2], l: row[3], c: row[4] });
            barMapBySym.set(ySym, m);
          }
        }

        const getSplitFactorAfter = (ySym, tsMs) => {
          const sp = hourlyDisk.splits[ySym];
          if (!Array.isArray(sp) || !sp.length) return 1;
          let factor = 1;
          for (const [dateSec, num, den] of sp) {
            if (dateSec * 1000 > tsMs && num > 0 && den > 0) {
              factor *= (num / den);
            }
          }
          return factor;
        };

        const lookupHourlyAt = (ySym, tsMs, dayStr) => {
          const arr = barArrBySym.get(ySym);
          if (arr && arr.length) {
            const tsSec = Math.floor(tsMs / 1000);
            if (tsSec >= arr[0][0] - 86400) {
              let lo = 0, hi = arr.length - 1, ans = 0;
              while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (arr[mid][0] <= tsSec) { ans = mid; lo = mid + 1; }
                else hi = mid - 1;
              }
              return arr[ans][4];
            }
          }
          return lookupDailyFallback(ySym, dayStr);
        };

        // FX pointers
        const fxState = {};
        for (const pair of ['GBPUSD=X', 'GBPEUR=X']) {
          const arr = Array.isArray(hourlyDisk.fx[pair]) ? hourlyDisk.fx[pair] : [];
          const initRate = lookupDailyFallback(pair, new Date(sortedTs[0]).toISOString().slice(0, 10)) || (pair === 'GBPEUR=X' ? 1.18 : 1.27);
          fxState[pair] = { arr, ptr: 0, rate: initRate };
        }

        // Exact corporate-action split-adjusted chronological replay across sortedTs
        const specByRaw = new Map(specs.map(s => [s.raw, s]));
        const posMap = new Map(); // rawTicker -> { spec, qty, effQty, unpricedCost, lastPx }
        let evIdx = 0, cash = cashOffset, netDep = 0;

        const applyEv = (ev) => {
          if (ev.kind === 'cash') {
            netDep += ev.dep;
            cash += ev.dep + ev.pnl;
            return;
          }
          const spec = specByRaw.get(ev.ticker) || makeSpec(ev.ticker, ev.cur);
          let pos = posMap.get(ev.ticker);
          if (!pos) {
            pos = { spec, qty: 0, effQty: 0, unpricedCost: 0, lastPx: 0 };
            posMap.set(ev.ticker, pos);
          }
          if (ev.side === 'BUY' && ev.qty > 0) {
            const div = ev.cur === 'GBX' ? 100 : 1;
            const gbpCost = Math.max(0, ev.netVal + (ev.fees || 0));
            const hasHourly = barMapBySym.has(spec.yahooSym);
            if (hasHourly) {
              const splitFactor = getSplitFactorAfter(spec.yahooSym, ev.ts);
              const adjQty = (ev.qty * splitFactor) / div;
              pos.effQty += adjQty;
              if (pos.lastPx <= 0 && ev.price > 0) pos.lastPx = ev.price / splitFactor;
            } else {
              pos.unpricedCost += gbpCost;
            }
            pos.qty += ev.qty;
            cash -= ev.netVal;
          } else if (ev.side === 'SELL' && ev.qty > 0) {
            const keepFrac = pos.qty > 1e-9 ? Math.max(0, 1 - ev.qty / pos.qty) : 0;
            if (keepFrac < 1e-6) {
              posMap.delete(ev.ticker);
            } else {
              pos.qty *= keepFrac;
              pos.effQty *= keepFrac;
              pos.unpricedCost *= keepFrac;
            }
            cash += ev.netVal;
          }
        };

        const bars = [];
        for (const t of sortedTs) {
          const dayStr = new Date(t).toISOString().slice(0, 10);
          const tsSec = Math.floor(t / 1000);
          for (const pair of ['GBPUSD=X', 'GBPEUR=X']) {
            const fxo = fxState[pair];
            if (fxo.arr.length && tsSec >= fxo.arr[0][0]) {
              while (fxo.ptr < fxo.arr.length && fxo.arr[fxo.ptr][0] <= tsSec) {
                fxo.rate = fxo.arr[fxo.ptr][1];
                fxo.ptr++;
              }
            } else {
              const dfx = lookupDailyFallback(pair, dayStr);
              if (dfx && dfx > 0) fxo.rate = dfx;
            }
          }

          while (evIdx < events.length && events[evIdx].ts <= t) {
            applyEv(events[evIdx++]);
          }

          const cashOpen = cash;
          const openSnapshot = [];
          for (const [tk, pos] of posMap.entries()) {
            openSnapshot.push({ tk, spec: pos.spec, effQty: pos.effQty, unpricedCost: pos.unpricedCost, lastPx: pos.lastPx });
          }

          let hadEventInBar = false;
          const barEndTs = t + 3600 * 1000 - 1;
          while (evIdx < events.length && events[evIdx].ts <= barEndTs) {
            applyEv(events[evIdx++]);
            hadEventInBar = true;
          }

          // Update carry-forward prices for all active tickers & evaluate O/H/L/C
          let sumO = cashOpen, sumC = cash, sumH = cash, sumL = cash;

          // Open value from openSnapshot
          for (const op of openSnapshot) {
            sumO += op.unpricedCost;
            if (op.effQty <= 0) continue;
            const bm = barMapBySym.get(op.spec.yahooSym);
            const rawBar = bm ? bm.get(t) : null;
            let pxO = rawBar ? rawBar.o : op.lastPx;
            if (!pxO || pxO <= 0) pxO = lookupHourlyAt(op.spec.yahooSym, t, dayStr) || 0;
            const fx = op.spec.fxPair ? (fxState[op.spec.fxPair]?.rate || op.spec.fallbackFx) : 1;
            sumO += (op.effQty * pxO) / fx;
          }

          // Close / High / Low from post-event posMap
          for (const pos of posMap.values()) {
            sumC += pos.unpricedCost;
            if (!hadEventInBar) {
              sumH += pos.unpricedCost;
              sumL += pos.unpricedCost;
            }
            if (pos.effQty <= 0) continue;
            const bm = barMapBySym.get(pos.spec.yahooSym);
            const rawBar = bm ? bm.get(t) : null;
            if (rawBar) {
              pos.lastPx = rawBar.c;
            } else if (!pos.lastPx || pos.lastPx <= 0) {
              pos.lastPx = lookupHourlyAt(pos.spec.yahooSym, t, dayStr) || 0;
            }
            const pxC = rawBar ? rawBar.c : pos.lastPx;
            const pxH = rawBar ? rawBar.h : pos.lastPx;
            const pxL = rawBar ? rawBar.l : pos.lastPx;
            const fx = pos.spec.fxPair ? (fxState[pos.spec.fxPair]?.rate || pos.spec.fallbackFx) : 1;
            sumC += (pos.effQty * pxC) / fx;
            if (!hadEventInBar) {
              sumH += (pos.effQty * pxH) / fx;
              sumL += (pos.effQty * pxL) / fx;
            }
          }

          const o = +Math.max(0, sumO).toFixed(2);
          const c = +Math.max(0, sumC).toFixed(2);
          const h = hadEventInBar ? +Math.max(o, c).toFixed(2) : +Math.max(o, c, sumH).toFixed(2);
          const l = hadEventInBar ? +Math.min(o, c).toFixed(2) : +Math.max(0, Math.min(o, c, sumL)).toFixed(2);
          bars.push({
            t,
            o,
            h,
            l,
            c,
            v: c,
            vol: 0,
            netDeposits: +netDep.toFixed(2)
          });
        }
        return { bars, symbolsPriced, symbolsTotal: byYahooSym.size };
      };

      try {
        const [res1, res5] = await Promise.all([
          buildPortfolioBars('7d', '1m', 60 * 1000, 10),
          buildPortfolioBars('60d', '5m', 5 * 60 * 1000, 65)
        ]);
        const h1EndCutoff = res5.bars.length ? res5.bars[0].t : Date.now();
        const resH1 = await buildHourlyPortfolioBars(h1EndCutoff);
        const payload = {
          fetchedAt: new Date().toISOString(),
          currency: walletCur,
          historicalReplay: events.length > 0,
          positionsUsed: livePositions.map(p => ({
            ticker: symMap[p.instrument?.ticker] || p.instrument?.ticker,
            qty: Number(p.quantity || 0)
          })),
          tickersReplayed: [...new Set([...res1.tickersUsed, ...res5.tickersUsed])],
          hourlySymbolsPriced: resH1.symbolsPriced,
          hourlySymbolsTotal: resH1.symbolsTotal,
          h1: resH1.bars,
          m1: res1.bars,
          m5: res5.bars
        };
        try {
          fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
          fs.writeFileSync(cacheFile, JSON.stringify(payload));
        } catch {}
        sendJson(res, 200, payload);
      } catch (err) {
        if (fs.existsSync(cacheFile)) {
          sendJson(res, 200, { ...JSON.parse(fs.readFileSync(cacheFile, 'utf8')), stale: true });
        } else {
          sendJson(res, 502, { error: `Intraday feed failed: ${err.message}` });
        }
      }
      return;
    }

    // Trading 212 Read-Only Proxy
    if (reqUrl.pathname.startsWith('/api/t212/')) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'This dashboard proxy is strictly read-only (GET requests only).' });
        return;
      }

      // Support account selection via header OR ?account= query param (stripped before upstream call)
      const queryAcct = reqUrl.searchParams.get('account');
      const queryEnv = reqUrl.searchParams.get('env');
      const forwardParams = new URLSearchParams(reqUrl.searchParams);
      forwardParams.delete('account');
      forwardParams.delete('env');
      const forwardQs = forwardParams.toString();
      const t212SubPath = reqUrl.pathname.slice('/api/t212'.length) + (forwardQs ? `?${forwardQs}` : '');

      const rule = matchAllowedEndpoint(t212SubPath);
      if (!rule) {
        sendJson(res, 403, { error: `Endpoint not in read-only allowlist: ${reqUrl.pathname}` });
        return;
      }

      const rawEnv = String(req.headers['x-t212-env'] || queryEnv || DEFAULT_ENV).toLowerCase();
      const env = rawEnv === 'demo' ? 'demo' : 'live';
      const account = String(req.headers['x-t212-account'] || queryAcct || 'default').toLowerCase();
      const authHeader = String(req.headers['x-t212-auth'] || '').trim() || buildEnvAuthHeader(account);

      if (!authHeader) {
        sendJson(res, 401, {
          error: 'No Trading 212 credentials provided. Set T212_API_KEY + T212_API_SECRET in .env or connect via the dashboard modal.'
        });
        return;
      }

      const cacheKey = `${env}|${authHeader.slice(-10)}|${t212SubPath}`;
      const cached = responseCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        for (const [hk, hv] of Object.entries(cached.rateHeaders)) {
          res.setHeader(hk, hv);
        }
        res.setHeader('x-proxy-cache', 'HIT');
        res.writeHead(cached.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(cached.body);
        return;
      }

      // Prune expired cache entries if map grows large
      if (responseCache.size > 200) {
        const nowTs = Date.now();
        for (const [k, v] of responseCache.entries()) {
          if (v.expiresAt + 60_000 < nowTs) responseCache.delete(k);
        }
        while (responseCache.size > 250) {
          const oldest = responseCache.keys().next().value;
          if (oldest === undefined) break;
          responseCache.delete(oldest);
        }
      }

      const targetUrl = `${UPSTREAM_HOSTS[env]}/api/v0${t212SubPath}`;
      const fetchUpstream = async () => fetch(targetUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(12_000),
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
          'User-Agent': 'Trading212-Portfolio-Tracker/1.0'
        }
      });

      const serveStaleIfPossible = () => {
        if (!cached || cached.status !== 200) return false;
        for (const [hk, hv] of Object.entries(cached.rateHeaders || {})) {
          res.setHeader(hk, hv);
        }
        res.setHeader('x-proxy-cache', 'STALE');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(cached.body);
        return true;
      };

      try {
        let upstream;
        try {
          upstream = await fetchUpstream();
          if (upstream.status >= 500) {
            await new Promise(r => setTimeout(r, 350));
            upstream = await fetchUpstream();
          }
        } catch (firstErr) {
          await new Promise(r => setTimeout(r, 350));
          upstream = await fetchUpstream();
        }

        const bodyText = await upstream.text();
        if ((upstream.status >= 500 || upstream.status === 429) && serveStaleIfPossible()) {
          return;
        }

        const rateHeaders = {};
        for (const h of ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-period', 'x-ratelimit-used']) {
          const v = upstream.headers.get(h);
          if (v !== null) {
            rateHeaders[h] = v;
            res.setHeader(h, v);
          }
        }

        if (upstream.ok && rule.ttlMs > 0) {
          responseCache.set(cacheKey, {
            status: upstream.status,
            body: bodyText,
            rateHeaders,
            expiresAt: Date.now() + rule.ttlMs
          });
          if (!process.env.SKIP_DOTENV && (rule.prefix === '/equity/account/summary' || rule.prefix === '/equity/positions' || rule.prefix === '/equity/orders')) {
            try {
              const acctKey = normalizeAccountScope(account, false);
              const parsed = JSON.parse(bodyText);
              if (rule.prefix === '/equity/account/summary') recordSnapshot(parsed, acctKey);
              const snapPath = acctFile(acctKey, 'latest_snapshot.json');
              let curSnap = {};
              if (fs.existsSync(snapPath)) {
                try { curSnap = JSON.parse(fs.readFileSync(snapPath, 'utf8')); } catch {}
              }
              if (rule.prefix === '/equity/account/summary') curSnap.summary = parsed;
              if (rule.prefix === '/equity/positions') curSnap.positions = parsed;
              if (rule.prefix === '/equity/orders') curSnap.orders = parsed;
              curSnap.syncedAt = new Date().toISOString();
              fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
              const tmpSnap = `${snapPath}.${process.pid}.${Date.now()}.tmp`;
              fs.writeFileSync(tmpSnap, JSON.stringify(curSnap, null, 2));
              fs.renameSync(tmpSnap, snapPath);
            } catch {}
          }
        }

        res.setHeader('x-proxy-cache', 'MISS');
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8'
        });
        res.end(bodyText);
      } catch (err) {
        if (serveStaleIfPossible()) return;
        sendJson(res, 502, {
          error: `Upstream Trading 212 request failed: ${err.message}`
        });
      }
      return;
    }

    // PWA Manifest, Service Worker & App Icons (Android / Mobile installable app)
    const PWA_ASSETS = {
      '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8', cache: 'no-cache' },
      '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8', cache: 'no-cache' },
      '/icon-192.png': { file: 'icon-192.png', type: 'image/png', cache: 'public, max-age=86400' },
      '/icon-512.png': { file: 'icon-512.png', type: 'image/png', cache: 'public, max-age=86400' },
      '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8', cache: 'public, max-age=86400' }
    };
    if (PWA_ASSETS[reqUrl.pathname]) {
      const asset = PWA_ASSETS[reqUrl.pathname];
      const filePath = path.join(__dirname, 'public', asset.file);
      try {
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': asset.type,
          'Cache-Control': asset.cache
        });
        res.end(buf);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Asset not found');
      }
      return;
    }

    // Real HTTP Download for clean PC + Android App ZIP (zero credentials/data inside)
    if (reqUrl.pathname === '/download/trading212-portfolio-tracker.zip') {
      const zipPath = path.join(__dirname, 'data', 'export_bundle.zip');
      try {
        const buf = fs.readFileSync(zipPath);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="trading212-portfolio-tracker.zip"',
          'Content-Length': String(buf.length),
          'Cache-Control': 'no-store'
        });
        res.end(buf);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bundle not prepared yet.');
      }
      return;
    }

    if (reqUrl.pathname === '/download') {
      const dlHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Download Trading 212 Live Portfolio Tracker (Windows PC + Android)</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0b0f17; color:#f1f5f9; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:24px; }
    .card { max-width:520px; width:100%; background:#121826; border:1px solid #232c3d; border-radius:16px; padding:28px; box-shadow:0 20px 50px rgba(0,0,0,.45); }
    h1 { margin:0 0 8px; font-size:20px; }
    p { margin:0 0 18px; color:#94a3b8; font-size:14px; line-height:1.5; }
    .btn { display:inline-flex; align-items:center; justify-content:center; gap:10px; width:100%; box-sizing:border-box; padding:14px 18px; border-radius:10px; background:#0ea5e9; color:#04131c; font-weight:700; font-size:15px; text-decoration:none; }
    .btn:hover { opacity:.92; }
    ol { margin:20px 0 0; padding-left:20px; color:#cbd5e1; font-size:13.5px; line-height:1.7; }
    code { background:#1b2434; padding:2px 6px; border-radius:5px; font-size:12.5px; color:#38bdf8; }
    .note { margin-top:16px; padding:10px 12px; border-radius:8px; background:#0f1520; border:1px solid #1c2433; color:#94a3b8; font-size:12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Trading 212 Live Portfolio Tracker</h1>
    <p>Windows PC App + Installable Android App · 20 files · Zero PowerShell · Zero API keys inside</p>
    <a class="btn" href="/download/trading212-portfolio-tracker.zip" download="trading212-portfolio-tracker.zip">Download trading212-portfolio-tracker.zip</a>
    <ol>
      <li>Right-click the downloaded ZIP in <strong>Downloads</strong> &rarr; <strong>Extract All</strong>.</li>
      <li>Install free <strong>Node.js (LTS)</strong> from <a href="https://nodejs.org" target="_blank" style="color:#38bdf8">nodejs.org</a> (Next &rarr; Next &rarr; Finish).</li>
      <li>Open the extracted folder and double-click <code>Start-Portfolio-Tracker.bat</code>.</li>
      <li>Paste your Trading 212 API keys once (saved only on your PC) &mdash; your live dashboard opens right away!</li>
    </ol>
    <div class="note">Runs <strong>only while open</strong> &mdash; close the small launcher window when finished and it stops completely (0% background usage).</div>
  </div>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(dlHtml);
      return;
    }

    // Inline SVG Favicon (avoids browser 404 console error)
    if (reqUrl.pathname === '/favicon.ico') {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0ea5e9"/><path d="M7 22l5.5-7.5 4.5 3.5L24.5 9" fill="none" stroke="#ffffff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(svg);
      return;
    }

    // Serve Dashboard UI
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
      try {
        const html = fs.readFileSync(publicIndex, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Dashboard index.html not found.');
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

// Start server only when executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on('SIGHUP', () => {});
  process.on('uncaughtException', err => console.error('Uncaught error:', err.message));
  process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));

  const server = createServer();
  server.on('error', err => console.error('Server error:', err.message));
  server.listen(PORT, HOST, () => {
    const mode = buildEnvAuthHeader() ? `server .env credentials (${DEFAULT_ENV.toUpperCase()})` : 'session modal credentials';
    console.log(`Trading 212 Portfolio Tracker running at http://127.0.0.1:${PORT}`);
    try {
      const nets = os.networkInterfaces();
      const lanIps = [];
      for (const list of Object.values(nets)) {
        for (const info of (list || [])) {
          if (info.family === 'IPv4' && !info.internal) lanIps.push(info.address);
        }
      }
      if (lanIps.length) {
        console.log(`Phone / Wi-Fi URL: http://${lanIps[0]}:${PORT}`);
      }
    } catch {}
    console.log(`Read-only API proxy active at http://${HOST}:${PORT}/api/t212/* using ${mode}`);
  });
}
