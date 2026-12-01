import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '10mb' }));

  const DATA_DIR = path.resolve(process.cwd(), 'data');
  const DATA_FILE = path.join(DATA_DIR, 'cloud_sync.json');

  if (!fs.existsSync(DATA_DIR)) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {
      console.warn('Could not create data dir:', e);
    }
  }

  // Cached Yahoo Oil price so frequent Binance polling doesn't hit Yahoo rate limits
  let cachedOil: { price: number; high: number; low: number; change: number } | null = null;
  let lastOilFetch = 0;

  // Live Commodities: Gold & Silver Spot Prices from Binance + Oil from Yahoo Finance
  app.get('/api/commodities', async (_req, res) => {
    try {
      const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
      const now = Date.now();
      const shouldFetchOil = !cachedOil || now - lastOilFetch > 20000;

      const [
        goldTickerRes,
        goldIndexRes,
        paxgSpotRes,
        silverTickerRes,
        silverIndexRes,
        oilRes,
      ] = await Promise.allSettled([
        fetch('https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=XAUUSDT', { headers }).then(r => r.json()),
        fetch('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=XAUUSDT', { headers }).then(r => r.json()),
        fetch('https://api.binance.com/api/v3/ticker/24hr?symbol=PAXGUSDT', { headers }).then(r => r.json()),
        fetch('https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=XAGUSDT', { headers }).then(r => r.json()),
        fetch('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=XAGUSDT', { headers }).then(r => r.json()),
        shouldFetchOil
          ? fetch('https://query1.finance.yahoo.com/v8/finance/chart/CL=F?interval=1d&range=5d', { headers }).then(r => r.json())
          : Promise.resolve(null),
      ]);

      const results: Record<string, { price: number; high: number; low: number; change: number; source?: string }> = {};

      // Gold (XAUUSDm) from Binance Spot Index (XAUUSDT indexPrice) with PAXGUSDT spot fallback
      const goldTicker = goldTickerRes.status === 'fulfilled' ? goldTickerRes.value : null;
      const goldIndex = goldIndexRes.status === 'fulfilled' ? goldIndexRes.value : null;
      const goldSpotPrice = parseFloat(goldIndex?.indexPrice || goldTicker?.lastPrice || '0');

      if (goldSpotPrice > 0) {
        results['XAUUSDm'] = {
          price: goldSpotPrice,
          high: parseFloat(goldTicker?.highPrice || '0') || goldSpotPrice,
          low: parseFloat(goldTicker?.lowPrice || '0') || goldSpotPrice,
          change: parseFloat(goldTicker?.priceChangePercent || '0') || 0,
          source: 'Binance Spot',
        };
      } else if (paxgSpotRes.status === 'fulfilled' && paxgSpotRes.value?.lastPrice) {
        const p = paxgSpotRes.value;
        const price = parseFloat(p.lastPrice);
        if (price > 0) {
          results['XAUUSDm'] = {
            price,
            high: parseFloat(p.highPrice || '0') || price,
            low: parseFloat(p.lowPrice || '0') || price,
            change: parseFloat(p.priceChangePercent || '0') || 0,
            source: 'Binance Spot',
          };
        }
      }

      // Silver (XAGUSDm) from Binance Spot Index (XAGUSDT indexPrice)
      const silverTicker = silverTickerRes.status === 'fulfilled' ? silverTickerRes.value : null;
      const silverIndex = silverIndexRes.status === 'fulfilled' ? silverIndexRes.value : null;
      const silverSpotPrice = parseFloat(silverIndex?.indexPrice || silverTicker?.lastPrice || '0');

      if (silverSpotPrice > 0) {
        results['XAGUSDm'] = {
          price: silverSpotPrice,
          high: parseFloat(silverTicker?.highPrice || '0') || silverSpotPrice,
          low: parseFloat(silverTicker?.lowPrice || '0') || silverSpotPrice,
          change: parseFloat(silverTicker?.priceChangePercent || '0') || 0,
          source: 'Binance Spot',
        };
      }

      if (shouldFetchOil && oilRes.status === 'fulfilled' && oilRes.value?.chart?.result?.[0]?.meta) {
        const m = oilRes.value.chart.result[0].meta;
        cachedOil = {
          price: m.regularMarketPrice,
          high: m.regularMarketDayHigh || m.fiftyTwoWeekHigh || m.regularMarketPrice,
          low: m.regularMarketDayLow || m.fiftyTwoWeekLow || m.regularMarketPrice,
          change: m.regularMarketChangePercent || 0,
        };
        lastOilFetch = now;
      }

      if (cachedOil) {
        results['USOILm'] = { ...cachedOil, source: 'NYMEX Live' };
      }

      res.json(results);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  // Persistent Sync API
  app.get('/api/sync', (req, res) => {
    try {
      const clientId = (req.query.clientId as string) || 'default';
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf-8');
        const allData = JSON.parse(raw);
        if (allData[clientId]) {
          return res.json({ success: true, data: allData[clientId] });
        }
      }
      res.json({ success: true, data: null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  app.post('/api/sync', (req, res) => {
    try {
      const { clientId = 'default', accounts, positions, historyDeals } = req.body;
      let allData: Record<string, unknown> = {};
      if (fs.existsSync(DATA_FILE)) {
        try {
          allData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
        } catch {
          allData = {};
        }
      }
      allData[clientId] = {
        accounts,
        positions,
        historyDeals,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(allData, null, 2), 'utf-8');
      res.json({ success: true, timestamp: new Date().toISOString() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(process.cwd(), 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(process.cwd(), 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MT5 Server running at http://localhost:${PORT}`);
  });
}

startServer();
