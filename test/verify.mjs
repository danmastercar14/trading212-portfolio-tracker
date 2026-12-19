import assert from 'node:assert/strict';
import http from 'node:http';

let upstreamHits = 0;
let lastAuthHeader = '';

// Mock Trading 212 API v0 upstream server
const mockUpstream = http.createServer((req, res) => {
  upstreamHits++;
  lastAuthHeader = req.headers.authorization || '';
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('x-ratelimit-limit', '50');
  res.setHeader('x-ratelimit-remaining', String(Math.max(0, 50 - upstreamHits)));
  res.setHeader('x-ratelimit-reset', String(Math.floor(Date.now() / 1000) + 60));

  if (req.url === '/api/v0/equity/account/summary') {
    res.writeHead(200);
    res.end(JSON.stringify({
      id: 99887766,
      currency: 'GBP',
      totalValue: 12500.50,
      cash: { availableToTrade: 1500.50, inPies: 0, reservedForOrders: 0 },
      investments: { currentValue: 11000.00, totalCost: 9500.00, realizedProfitLoss: 320.00, unrealizedProfitLoss: 1500.00 }
    }));
    return;
  }

  if (req.url === '/api/v0/equity/positions') {
    res.writeHead(200);
    res.end(JSON.stringify([
      {
        averagePricePaid: 180.0,
        currentPrice: 225.0,
        createdAt: '2025-01-10T10:00:00Z',
        quantity: 20,
        quantityAvailableForTrading: 15,
        quantityInPies: 5,
        instrument: { ticker: 'AAPL_US_EQ', name: 'Apple Inc.', isin: 'US0378331005', currency: 'USD' },
        walletImpact: { currency: 'GBP', currentValue: 3546.0, totalCost: 2836.8, unrealizedProfitLoss: 709.2, fxImpact: -12.4 }
      }
    ]));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Mock endpoint not found' }));
});

await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
const mockPort = mockUpstream.address().port;

// Point proxy upstream hosts to our local mock before dynamically importing server.mjs
process.env.SKIP_DOTENV = '1';
process.env.T212_LIVE_ORIGIN = `http://127.0.0.1:${mockPort}`;
process.env.T212_DEMO_ORIGIN = `http://127.0.0.1:${mockPort}`;
delete process.env.T212_API_KEY;
delete process.env.T212_API_SECRET;

const { createServer } = await import('../server.mjs');
const proxy = createServer();
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;
const base = `http://127.0.0.1:${proxyPort}`;

try {
  // 1. Dashboard UI serves cleanly
  const uiRes = await fetch(`${base}/`);
  assert.equal(uiRes.status, 200);
  const uiHtml = await uiRes.text();
  assert.ok(uiHtml.includes('Trading 212'), 'HTML should include Trading 212 title');

  // 2. Health endpoint
  const healthRes = await fetch(`${base}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.readOnly, true);
  assert.equal(health.hasServerCredentials, false);

  // 3. Read-only enforcement: POST must return 405
  const postRes = await fetch(`${base}/api/t212/equity/orders/market`, { method: 'POST' });
  assert.equal(postRes.status, 405);

  // 4. Disallowed path must return 403
  const badPathRes = await fetch(`${base}/api/t212/equity/pies/123`);
  assert.equal(badPathRes.status, 403);

  // 5. Missing credentials must return 401
  const noAuthRes = await fetch(`${base}/api/t212/equity/account/summary`);
  assert.equal(noAuthRes.status, 401);

  // 6. Authenticated proxy request + HTTP Basic Auth forwarding + rate limit headers
  const expectedAuth = 'Basic ' + Buffer.from('testKeyId:testSecretKey', 'utf8').toString('base64');
  const sumRes1 = await fetch(`${base}/api/t212/equity/account/summary`, {
    headers: { 'x-t212-env': 'live', 'x-t212-auth': expectedAuth }
  });
  assert.equal(sumRes1.status, 200);
  assert.equal(lastAuthHeader, expectedAuth);
  assert.equal(sumRes1.headers.get('x-proxy-cache'), 'MISS');
  assert.equal(sumRes1.headers.get('x-ratelimit-limit'), '50');
  const sumJson = await sumRes1.json();
  assert.equal(sumJson.id, 99887766);
  assert.equal(sumJson.currency, 'GBP');

  // 7. Second immediate request hits short-TTL cache (protects T212 1 req/5s rate limit)
  const hitsBeforeCache = upstreamHits;
  const sumRes2 = await fetch(`${base}/api/t212/equity/account/summary`, {
    headers: { 'x-t212-env': 'live', 'x-t212-auth': expectedAuth }
  });
  assert.equal(sumRes2.status, 200);
  assert.equal(sumRes2.headers.get('x-proxy-cache'), 'HIT');
  assert.equal(upstreamHits, hitsBeforeCache);

  // 8. Positions endpoint forwarding
  const posRes = await fetch(`${base}/api/t212/equity/positions`, {
    headers: { 'x-t212-env': 'demo', 'x-t212-auth': expectedAuth }
  });
  assert.equal(posRes.status, 200);
  const posJson = await posRes.json();
  assert.equal(posJson.length, 1);
  assert.equal(posJson[0].instrument.ticker, 'AAPL_US_EQ');

  console.log('ALL 8 INTEGRATION CHECKS PASSED');
} finally {
  proxy.close();
  mockUpstream.close();
}
