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
const queue = new RequestQueue({ delayMs: 1500 });
const cache = new Map();
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || '3600000', 10);
// Finish before Heroku's 30s router timeout so clients get JSON, not an HTML error page.
const SCRAPE_TIMEOUT_MS = parseInt(
  process.env.SCRAPE_TIMEOUT_MS || (process.env.DYNO ? '25000' : '28000'),
  10
);

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
    }),
  ]);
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
    const result = await queue.push(() =>
      withBrowser((browser) => withTimeout(scrapeProfile(browser, url), SCRAPE_TIMEOUT_MS, 'scrape'))
    );

    if (result.status === 'ok' || result.status === 'partial_success') {
      const edu = result.profile?.education || [];
      const eduLooksPolluted =
        edu.length > 6 &&
        edu.filter((e) => !e.degree && !e.duration).length > edu.length * 0.6;
      const emptyCore =
        result.profile?.name &&
        !result.profile?.experience?.length &&
        !result.profile?.education?.length;
      if (!emptyCore && !eduLooksPolluted) {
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
    if (/scrape_timeout/i.test(e.message)) {
      return res.status(504).json({
        status: 'timeout',
        message:
          'Scrape exceeded the server time limit (Heroku ~30s). Try again, or refresh the LinkedIn session with login-heroku.js.',
      });
    }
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

const KEEPALIVE_MS = parseInt(process.env.SESSION_KEEPALIVE_MS || '10800000', 10); // default 3h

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
// Delay first keepalive — early keepalive + /profile was OOMing the Basic dyno (R15).
setTimeout(scheduleKeepAlive, 30 * 60 * 1000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Listening on ' + PORT));
