require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { scrapeProfile } = require('../scraper/profile');
const { pingSession } = require('../auth/session');
const { getSessionMeta } = require('../auth/session-store');
const { withBrowser } = require('../auth/browser');
const { RequestQueue } = require('../queue/queue');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../../public')));

// Single queue serializes all Playwright work — prevents two Chromium instances OOMing the dyno.
const queue = new RequestQueue({ delayMs: 2000 });
const cache = new Map();
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || '3600000', 10);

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
    const result = await queue.push(() => withBrowser((browser) => scrapeProfile(browser, url)));

    if (result.status === 'ok' || result.status === 'partial_success') {
      const emptyExp =
        result.profile?.name &&
        !result.profile?.experience?.length &&
        !result.profile?.education?.length;
      if (!emptyExp) {
        cache.set(url, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
      }
    }

    const statusCode = result.status === 'checkpoint_required' ? 503
      : result.status === 'profile_not_found' ? 404
      : result.status === 'profile_redirected' ? 409
      : result.status === 'error' ? 502
      : 200;

    res.status(statusCode).json(result);
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Lightweight health — no browser launch (avoids memory spike on every health check).
app.get('/health', async (req, res) => {
  try {
    const meta = await getSessionMeta();
    const body = {
      status: 'ok',
      sessionInDb: Boolean(meta),
      sessionUpdatedAt: meta?.updated_at ?? null,
      cookieCount: meta?.cookieCount ?? 0,
    };

    if (req.query.ping === '1') {
      const result = await queue.push(() => withBrowser((browser) => pingSession(browser)));
      body.sessionAlive = result.alive;
      body.pingUrl = result.url ?? null;
    }

    res.json(body);
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

const KEEPALIVE_MS = parseInt(process.env.SESSION_KEEPALIVE_MS || '21600000', 10);

function scheduleKeepAlive() {
  queue
    .push(() =>
      withBrowser(async (browser) => {
        const result = await pingSession(browser);
        console.log(`[keepalive] alive=${result.alive} url=${result.url || result.error || 'n/a'}`);
        return result;
      })
    )
    .catch((e) => console.error('[keepalive] failed:', e.message));
}

setInterval(scheduleKeepAlive, KEEPALIVE_MS);
// Delay first keepalive so it doesn't collide with the first profile request after deploy.
setTimeout(scheduleKeepAlive, 5 * 60 * 1000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Listening on ' + PORT));
