const { chromium } = require('playwright');

// Use the same UA everywhere (login + scrape) so cookies aren't invalidated by fingerprint mismatch.
// Linux Chrome matches the Playwright Docker image on Heroku.
const BROWSER_UA =
  process.env.BROWSER_UA ||
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const VIEWPORT = { width: 1280, height: 800 };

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
    args: ['--disable-blink-features=AutomationControlled'],
  });
}

module.exports = { BROWSER_UA, VIEWPORT, contextOptions, launchBrowser };
