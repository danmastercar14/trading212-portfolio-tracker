import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const envPath = path.join(rootDir, '.env');

function parseEnv(filePath) {
  const map = {};
  if (!fs.existsSync(filePath)) return map;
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
    map[k] = v;
  }
  return map;
}

function mask(val) {
  if (!val) return '(not set)';
  if (val.length <= 8) return '****';
  return `${val.slice(0, 4)}...${val.slice(-4)}`;
}

async function main() {
  const existing = parseEnv(envPath);
  const rl = readline.createInterface({ input, output });

  console.log('');
  console.log('==============================================================');
  console.log('   Trading 212 Portfolio Tracker — Local API Key Setup');
  console.log('==============================================================');
  console.log('');
  console.log('Your API keys are saved ONLY on this PC inside your private .env file.');
  console.log('They are NEVER uploaded to GitHub or shared anywhere.');
  console.log('');
  console.log('How to find your read-only keys in the Trading 212 app:');
  console.log('  Settings -> API (Beta) -> Generate API Key');
  console.log('  (Enable Read permissions: Account, Portfolio, Orders, History)');
  console.log('');
  if (fs.existsSync(envPath)) {
    console.log('Existing .env detected! Press ENTER on any line to keep its current value.');
    console.log('');
  }

  try {
    const ask = async (label, currentVal) => {
      const hint = currentVal ? ` [current: ${mask(currentVal)}]` : '';
      const ans = (await rl.question(`${label}${hint}: `)).trim();
      return ans || currentVal || '';
    };

    console.log('--- 1) Stocks ISA Account (leave blank to skip) ---');
    const isaKey = await ask('  Stocks ISA API Key   ', existing.T212_API_KEY || existing.T212_API_KEY_STOCKS_ISA);
    const isaSecret = isaKey
      ? await ask('  Stocks ISA Secret Key', existing.T212_API_SECRET || existing.T212_API_SECRET_STOCKS_ISA)
      : '';

    console.log('');
    console.log('--- 2) Invest Account (leave blank to skip) ---');
    const invKey = await ask('  Invest API Key       ', existing.T212_API_KEY_INVEST);
    const invSecret = invKey
      ? await ask('  Invest Secret Key    ', existing.T212_API_SECRET_INVEST)
      : '';

    const envMode = (existing.T212_ENV || 'live').toLowerCase() === 'demo' ? 'demo' : 'live';
    const host = existing.HOST || '0.0.0.0';
    const port = existing.PORT || '3212';

    const lines = [
      '# Trading 212 Local Credentials (stays private on your PC — gitignored)',
      `T212_ENV=${envMode}`,
      `HOST=${host}`,
      `PORT=${port}`,
      ''
    ];
    if (isaKey && isaSecret) {
      lines.push('# Stocks ISA Account');
      lines.push(`T212_API_KEY=${isaKey}`);
      lines.push(`T212_API_SECRET=${isaSecret}`);
      lines.push('');
    }
    if (invKey && invSecret) {
      lines.push('# Invest Account');
      lines.push(`T212_API_KEY_INVEST=${invKey}`);
      lines.push(`T212_API_SECRET_INVEST=${invSecret}`);
      lines.push('');
    }

    fs.writeFileSync(envPath, lines.join('\n'), 'utf8');
    console.log('');
    if (!isaKey && !invKey) {
      console.log('No keys entered yet — saved template .env. You can re-run Setup-API-Keys.bat anytime.');
    } else {
      const configured = [isaKey && isaSecret ? 'Stocks ISA' : null, invKey && invSecret ? 'Invest' : null].filter(Boolean);
      console.log(`Saved ${configured.join(' + ')} credentials to .env successfully!`);
    }
    console.log('');
  } finally {
    rl.close();
  }
}

main().catch(err => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});
