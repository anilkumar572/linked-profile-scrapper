require('dotenv').config();
const { scrapeProfile } = require('./scraper/profile');
const { isSessionAlive } = require('./auth/session');
const { launchBrowser } = require('./auth/browser');

(async () => {
  const url = process.argv[2];
  if (!url) {
    console.log('Usage: node src/test-local.js <linkedin-profile-url>');
    process.exit(1);
  }

  const browser = await launchBrowser({ headed: process.env.HEADED === '1' });

  const alive = await isSessionAlive(browser);
  if (!alive) {
    console.error('Session is not alive. Run: node src/login-once.js');
    await browser.close();
    process.exit(1);
  }

  const result = await scrapeProfile(browser, url);
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
  process.exit(result.status === 'ok' ? 0 : 1);
})();
