const { chromium } = require('playwright');

// Use the same UA everywhere (login + scrape) so cookies aren't invalidated by fingerprint mismatch.
// Linux Chrome matches the Playwright Docker image on Heroku.
const BROWSER_UA =
  process.env.BROWSER_UA ||
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const VIEWPORT = { width: 1280, height: 720 };

function contextOptions(storageState = undefined) {
  return {
    ...(storageState ? { storageState } : {}),
    userAgent: BROWSER_UA,
    viewport: VIEWPORT,
    locale: 'en-US',
    timezoneId: 'America/New_York',
  };
}

async function launchBrowser({ headed = false } = {}) {
  return chromium.launch({
    headless: !headed,
    args: [
      '--disable-blink-features=AutomationControlled',
      // Required in Docker/Heroku — prevents Chromium from using /dev/shm and OOMing.
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-zygote',
      '--disable-extensions',
      '--disable-background-networking',
    ],
  });
}

/** Launch a browser, run fn(browser), then always close it (keeps Heroku memory in check). */
async function withBrowser(fn, { headed = false } = {}) {
  const browser = await launchBrowser({ headed });
  try {
    return await fn(browser);
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { BROWSER_UA, VIEWPORT, contextOptions, launchBrowser, withBrowser };
