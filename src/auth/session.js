const { loadSession } = require('./session-store');

async function getContext(browser) {
  const storageState = await loadSession();
  if (!storageState) {
    throw new Error('No session found in DB. Run login-once.js first.');
  }
  return browser.newContext({ storageState });
}

async function isSessionAlive(browser) {
  const context = await getContext(browser);
  const page = await context.newPage();
  try {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 15000 });
    const alive = page.url().includes('/feed');
    await context.close();
    return alive;
  } catch (e) {
    await context.close();
    return false;
  }
}

module.exports = { getContext, isSessionAlive };