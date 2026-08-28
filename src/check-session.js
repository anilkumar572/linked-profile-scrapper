require('dotenv').config();
const { loadSession, getSessionMeta } = require('./auth/session-store');
const { pingSession } = require('./auth/session');
const { launchBrowser } = require('./auth/browser');

(async () => {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set in .env');
    process.exit(1);
  }

  const session = await loadSession();
  if (!session) {
    console.log('No session in database. Run: node src/login-once.js');
    process.exit(1);
  }

  const meta = await getSessionMeta();
  console.log(`Session found: ${meta.cookieCount} cookies, last saved ${meta.updated_at}`);

  const browser = await launchBrowser({ headed: false });
  const result = await pingSession(browser);
  console.log(`Feed check (session alive): ${result.alive ? 'YES' : 'NO'}`);
  if (result.url) console.log(`Final URL: ${result.url}`);

  if (process.argv[2]) {
    const { getContext } = require('./auth/session');
    const context = await getContext(browser);
    const page = await context.newPage();
    await page.goto(process.argv[2], { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3000);
    console.log(`Profile URL after load: ${page.url()}`);
    const snippet = await page.evaluate(() => (document.body?.innerText || '').slice(0, 400));
    console.log(`Page text preview:\n${snippet.replace(/\n+/g, '\n')}`);
    await context.close();
  }

  await browser.close();

  if (!result.alive) {
    console.log('\nSession expired. Run: node src/login-once.js');
    process.exit(1);
  }
})();
