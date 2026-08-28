require('dotenv').config();
const { pingSession } = require('./auth/session');
const { getSessionMeta } = require('./auth/session-store');
const { launchBrowser } = require('./auth/browser');

(async () => {
  const browser = await launchBrowser({ headed: false });
  const meta = await getSessionMeta();
  if (meta) {
    console.log(`Last saved: ${meta.updated_at} (${meta.cookieCount} cookies)`);
  }

  const result = await pingSession(browser);
  console.log(JSON.stringify(result, null, 2));

  if (result.alive) {
    const after = await getSessionMeta();
    console.log(`Session refreshed at ${after?.updated_at}`);
  } else {
    console.log('\nSession is dead — run: node src/login-once.js');
  }

  await browser.close();
  process.exit(result.alive ? 0 : 1);
})();
