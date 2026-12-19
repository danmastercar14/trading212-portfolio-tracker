import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
const envPath = path.join(rootDir, '.env');

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k && !(k in process.env)) process.env[k] = v;
  }
}

loadDotEnv(envPath);

const ENV = (process.env.T212_ENV || 'live').toLowerCase() === 'demo' ? 'demo' : 'live';
const BASE_URL = ENV === 'demo' ? 'https://demo.trading212.com' : 'https://live.trading212.com';

function makeAuth(key, secret) {
  if (!key || !secret) return null;
  return `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`;
}

function getAccounts() {
  const list = [];
  const isaAuth = makeAuth(
    process.env.T212_API_KEY_STOCKS_ISA || process.env.T212_API_KEY,
    process.env.T212_API_SECRET_STOCKS_ISA || process.env.T212_API_SECRET
  );
  if (isaAuth) list.push({ id: 'isa', label: 'Stocks ISA', prefix: '', auth: isaAuth });

  const invAuth = makeAuth(process.env.T212_API_KEY_INVEST, process.env.T212_API_SECRET_INVEST);
  if (invAuth) list.push({ id: 'invest', label: 'Invest', prefix: 'invest_', auth: invAuth });
  return list;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function t212Fetch(urlPath, auth, retries = 4) {
  const fullUrl = urlPath.startsWith('http') ? urlPath : `${BASE_URL}${urlPath}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(fullUrl, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: auth,
        Accept: 'application/json',
        'User-Agent': 'Trading212-Portfolio-Tracker/1.0'
      }
    });
    if (res.status === 429) {
      const resetEpoch = Number(res.headers.get('x-ratelimit-reset') || 0);
      const waitMs = resetEpoch > Math.floor(Date.now() / 1000)
        ? Math.min(25_000, (resetEpoch - Math.floor(Date.now() / 1000) + 1) * 1000)
        : 6000;
      process.stdout.write(` (rate-limited, waiting ${Math.ceil(waitMs / 1000)}s...)`);
      await sleep(waitMs);
      continue;
    }
    if (res.status >= 500 && attempt < retries) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${urlPath}`);
    }
    const rem = Number(res.headers.get('x-ratelimit-remaining') ?? 5);
    const data = await res.json();
    if (rem <= 1) await sleep(2200);
    else await sleep(650);
    return data;
  }
  throw new Error(`Failed after retries: ${urlPath}`);
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

async function paginateAll(initialPath, auth, label, idFn) {
  const items = [];
  const seen = new Set();
  let nextPath = initialPath;
  let pageNum = 0;
  while (nextPath && pageNum < 120) {
    pageNum++;
    const page = await t212Fetch(nextPath, auth);
    const batch = Array.isArray(page.items) ? page.items : [];
    for (const it of batch) {
      const k = idFn(it);
      if (!seen.has(k)) {
        seen.add(k);
        items.push(it);
      }
    }
    process.stdout.write(`\r  ${label}: ${items.length} items (page ${pageNum})...   `);
    if (!page.nextPagePath) break;
    nextPath = page.nextPagePath.startsWith('/api/v0') ? page.nextPagePath : `/api/v0${page.nextPagePath}`;
  }
  process.stdout.write(`\r  ${label}: ${items.length} items synced!                \n`);
  return items;
}

async function syncAccount(acct) {
  console.log(`\nSyncing ${acct.label} (${ENV.toUpperCase()})...`);

  // 1. Live snapshot
  try {
    const [summary, positions, orders] = await Promise.all([
      t212Fetch('/api/v0/equity/account/summary', acct.auth),
      t212Fetch('/api/v0/equity/positions', acct.auth),
      t212Fetch('/api/v0/equity/orders', acct.auth).catch(() => [])
    ]);
    writeJsonAtomic(path.join(dataDir, `${acct.prefix}latest_snapshot.json`), {
      syncedAt: new Date().toISOString(),
      summary,
      positions,
      orders
    });
    console.log(`  Live snapshot: OK (${positions.length} open position${positions.length === 1 ? '' : 's'})`);
  } catch (err) {
    console.log(`  Live snapshot warning: ${err.message}`);
  }

  // 2. Full order history
  try {
    const orders = await paginateAll(
      '/api/v0/equity/history/orders?limit=50',
      acct.auth,
      'Filled orders',
      it => String(it.fill?.id || it.order?.id || JSON.stringify(it))
    );
    writeJsonAtomic(path.join(dataDir, `${acct.prefix}orders_cache.json`), {
      syncedAt: new Date().toISOString(),
      totalOrders: orders.length,
      nextPagePath: null,
      items: orders
    });
  } catch (err) {
    console.log(`\n  Filled orders warning: ${err.message}`);
  }

  // 3. Full transactions (deposits, withdrawals, transfers)
  try {
    const txs = await paginateAll(
      '/api/v0/equity/history/transactions?limit=50',
      acct.auth,
      'Transactions',
      it => String(it.reference || `${it.dateTime}|${it.type}|${it.amount}`)
    );
    writeJsonAtomic(path.join(dataDir, `${acct.prefix}transactions_cache.json`), {
      syncedAt: new Date().toISOString(),
      items: txs
    });
  } catch (err) {
    console.log(`\n  Transactions warning: ${err.message}`);
  }

  // 4. Full dividends
  try {
    const divs = await paginateAll(
      '/api/v0/equity/history/dividends?limit=50',
      acct.auth,
      'Dividends',
      it => String(it.reference || `${it.paidOn}|${it.ticker}|${it.amount}`)
    );
    writeJsonAtomic(path.join(dataDir, `${acct.prefix}dividends_cache.json`), {
      syncedAt: new Date().toISOString(),
      items: divs
    });
  } catch (err) {
    console.log(`\n  Dividends warning: ${err.message}`);
  }
}

async function main() {
  const accounts = getAccounts();
  if (!accounts.length) {
    console.log('No Trading 212 API keys found in .env yet. Run Setup-API-Keys.bat first.');
    return;
  }
  console.log('==============================================================');
  console.log('   Trading 212 — First-Time Full History Sync');
  console.log('   (This runs once so your charts & heatmaps have full history)');
  console.log('==============================================================');
  for (const acct of accounts) {
    await syncAccount(acct);
  }
  console.log('\nFull history sync complete! Starting dashboard...\n');
}

main().catch(err => {
  console.error('History sync error:', err.message);
  process.exit(1);
});
