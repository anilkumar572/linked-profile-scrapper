const fs = require('fs');
const { chromium } = require('playwright');

// Use the same UA everywhere (login + scrape) so cookies aren't invalidated by fingerprint mismatch.
// Linux Chrome matches the Playwright Docker image on Heroku.
const BROWSER_UA =
  process.env.BROWSER_UA ||
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const VIEWPORT = { width: 1024, height: 720 };

function contextOptions(storageState = undefined) {
  return {
    ...(storageState ? { storageState } : {}),
    userAgent: BROWSER_UA,
    viewport: VIEWPORT,
    locale: 'en-US',
    timezoneId: 'America/New_York',
  };
}

/**
 * Cursor IDE terminals sometimes set PLAYWRIGHT_BROWSERS_PATH to a sandbox cache
 * that does not contain Chromium, which makes the browser exit immediately.
 */
function ensurePlaywrightBrowser() {
  let exe = chromium.executablePath();
  if (fs.existsSync(exe)) return;

  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    exe = chromium.executablePath();
  }

  if (!fs.existsSync(exe)) {
    throw new Error(
      `Playwright Chromium not found at ${exe}. Install it with:\n  npx playwright install chromium`
    );
  }
}

function launchArgs({ headed = false } = {}) {
  const args = [
    '--disable-blink-features=AutomationControlled',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    '--mute-audio',
  ];

  // These flags save RAM on Heroku but crash headed Chromium on macOS
  // ("Target page, context or browser has been closed").
  if (!headed) {
    args.push(
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-zygote',
      '--single-process',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-translate',
      '--renderer-process-limit=1'
    );
  }

  return args;
}

async function launchBrowser({ headed = false } = {}) {
  ensurePlaywrightBrowser();
  return chromium.launch({
    headless: !headed,
    args: launchArgs({ headed }),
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
