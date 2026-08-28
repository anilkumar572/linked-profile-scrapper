const { loadSession, saveSession } = require('./session-store');
const { contextOptions } = require('./browser');

async function getContext(browser) {
  const storageState = await loadSession();
  if (!storageState) {
    throw new Error('No session found in DB. Run login-once.js first.');
  }
  return browser.newContext(contextOptions(storageState));
}

/** Visit the feed and write refreshed cookies back to Postgres. */
async function pingSession(browser) {
  const context = await getContext(browser);
  const page = await context.newPage();
  try {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2000);
    const url = page.url();
    const alive =
      url.includes('/feed') &&
      !url.includes('/login') &&
      !url.includes('/authwall') &&
      !url.includes('/checkpoint/');

    if (alive) {
      await saveSession(await context.storageState());
    }

    return { alive, url };
  } catch (e) {
    return { alive: false, url: null, error: e.message };
  } finally {
    await context.close();
  }
}

async function isSessionAlive(browser) {
  const result = await pingSession(browser);
  return result.alive;
}

async function persistContextSession(context) {
  await saveSession(await context.storageState());
}

module.exports = { getContext, isSessionAlive, pingSession, persistContextSession };
