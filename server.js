import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdir, readFile } from 'node:fs/promises';
import { db } from './db.js';
import analyze from './api/analyze.js';
import dashboard from './api/dashboard.js';
import { publicMarket } from './lib/market.js';
import { trackAiSignals } from './lib/signal-journal.js';
import { sendTelegram } from './lib/telegram.js';
import { persistMarketZones } from './lib/zone-journal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '5mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

function requireAdmin(req, res, next) {
  const configured = process.env.ADMIN_API_KEY;
  if (!configured) return res.status(503).json({ error: 'ADMIN_API_KEY is not configured' });
  const supplied = String(req.get('x-admin-key') || req.get('authorization')?.replace(/^Bearer\s+/i, '') || '');
  if (supplied.length !== configured.length || supplied !== configured) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }
  next();
}

async function migrate() {
  const dir = path.join(__dirname, 'migrations');
  const files = (await readdir(dir)).filter(x => x.endsWith('.sql')).sort();
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for (const filename of files) {
    const exists = await db.query('SELECT 1 FROM schema_migrations WHERE filename=$1', [filename]);
    if (exists.rowCount) continue;
    const sql = await readFile(path.join(dir, filename), 'utf8');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(filename) VALUES($1)', [filename]);
      await client.query('COMMIT');
      console.log('Applied migration:', filename);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'ai-trader-pro' }));
app.post('/api/analyze', analyze);
app.get('/api/dashboard', dashboard);

let telegramTestLastSentAt = 0;
app.post('/api/telegram/test', async (req, res) => {
  // Only accept browser requests originating from this exact dashboard host.
  const origin = req.get('origin');
  const host = req.get('host');
  let originHost = '';
  try { originHost = new URL(origin || '').host; } catch {}
  if (!origin || originHost !== host) {
    return res.status(403).json({ ok: false, error: 'Same-origin request required' });
  }
  const now = Date.now();
  const remainingMs = 60000 - (now - telegramTestLastSentAt);
  if (remainingMs > 0) {
    return res.status(429).json({ ok: false, error: 'Please wait before sending another test message', retryAfterSeconds: Math.ceil(remainingMs / 1000) });
  }
  try {
    await sendTelegram([
      '<b>✅ AI TRADER PRO · TEST TELEGRAM</b>',
      'Koneksi Telegram berhasil.',
      'Notifikasi limit order dan status trade siap dikirim.',
      '<i>Test message · Paper tracking only · No broker order</i>'
    ].join('\\n'));
    telegramTestLastSentAt = Date.now();
    console.log('Telegram test notification delivered successfully');
    res.json({ ok: true, message: 'Test message delivered to Telegram' });
  } catch (error) {
    console.error('Telegram test notification failed:', error.message);
    const status = error.code === 'TELEGRAM_NOT_CONFIGURED' ? 503 : 502;
    res.status(status).json({ ok: false, error: status === 503 ? error.message : 'Telegram could not deliver the test message. Check bot access and chat ID.' });
  }
});
const mt5Disabled = (_req,res) => res.status(410).json({error:'MT5 bridge and broker execution are disabled. AI Signal / Paper Tracking mode is active.'});
app.post('/api/bridge/push', mt5Disabled);
app.get('/api/bridge/commands', mt5Disabled);
app.post('/api/bridge/result', mt5Disabled);
app.post('/api/bridge/token', mt5Disabled);
app.post('/api/execute', mt5Disabled);

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

let signalMonitorRunning = false;
async function runSignalMonitor() {
  if (signalMonitorRunning || !process.env.DATABASE_URL) return;
  signalMonitorRunning = true;
  try {
    for (const symbol of ['XAUUSD','BTCUSD']) {
      for (const timeframe of ['M5','M15']) {
        try {
          const market = await publicMarket(symbol,timeframe);
          await persistMarketZones(market);
          await trackAiSignals(market);
        } catch (error) { console.error('AI signal monitor failed for',symbol,timeframe,error.message); }
      }
    }
  } finally { signalMonitorRunning = false; }
}

const port = Number(process.env.PORT || 3000);
try {
  if (process.env.DATABASE_URL) await migrate();
  else console.warn('Skipping database migrations: DATABASE_URL is missing.');
  app.listen(port, '0.0.0.0', () => {
    console.log(`AI Trader Pro listening on ${port}`);
    if (process.env.DATABASE_URL) {
      void runSignalMonitor();
      const monitor = setInterval(runSignalMonitor, 60000);
      monitor.unref?.();
      console.log('AI market/zone monitor enabled (M5/M15, XAUUSD + BTCUSD, every 60s); entry tracking restricted to M5/M15.');
    }
  });
} catch (err) {
  console.error('Startup failed:', err);
  process.exit(1);
}
