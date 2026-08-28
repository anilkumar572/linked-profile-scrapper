require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { chromium } = require('playwright');
const { scrapeProfile } = require('../scraper/profile');
const { isSessionAlive } = require('../auth/session');
const { RequestQueue } = require('../queue/queue');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../../public')));

const queue = new RequestQueue({ delayMs: 4000 });
const cache = new Map();
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || '3600000', 10);

let browser;
async function getBrowser() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({ headless: true });
  }
  return browser;
}

app.post('/profile', async (req, res) => {
  const { url } = req.body;
  if (!url || !url.includes('linkedin.com/in/')) {
    return res.status(400).json({ status: 'invalid_request', message: 'Provide a valid LinkedIn profile URL.' });
  }

  const cached = cache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return res.json({ ...cached.data, cached: true });
  }

  try {
    const result = await queue.push(async () => {
      const b = await getBrowser();
      return scrapeProfile(b, url);
    });

    if (result.status === 'ok' || result.status === 'partial_success') {
      cache.set(url, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
    }

    const statusCode = result.status === 'checkpoint_required' ? 503
      : result.status === 'profile_not_found' ? 404
      : result.status === 'error' ? 502
      : 200;

    res.status(statusCode).json(result);
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

app.get('/health', async (req, res) => {
  try {
    const b = await getBrowser();
    const alive = await isSessionAlive(b);
    res.json({ status: 'ok', sessionAlive: alive });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Listening on ' + PORT));
