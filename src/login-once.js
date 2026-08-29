require('dotenv').config();
const readline = require('readline');
const { saveSession } = require('./auth/session-store');
const { launchBrowser, contextOptions } = require('./auth/browser');

function waitForEnter(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(prompt, () => {
      rl.close();
      resolve();
    })
  );
}

async function runLogin({ headed = true } = {}) {
  const browser = await launchBrowser({ headed });
  const context = await browser.newContext(contextOptions());
  const page = await context.newPage();

  try {
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) {
    await browser.close().catch(() => {});
    throw new Error(
      `Browser closed while opening LinkedIn login (${e.message}). ` +
        'If this keeps happening, update Playwright browsers: npx playwright install chromium'
    );
  }

  await page.waitForTimeout(3000);

  if (!page.url().includes('/feed')) {
    try {
      await page.waitForSelector('#username', { timeout: 10000 });
      await page.fill('#username', process.env.LINKEDIN_EMAIL);
      await page.fill('#password', process.env.LINKEDIN_PASSWORD);
      await page.click('button[type="submit"]');
    } catch {
      console.log('Login form not found — complete login manually in the browser window.');
    }
  }

  console.log('\n>>> If LinkedIn shows a checkpoint (PIN, CAPTCHA), solve it in the browser window.');
  await waitForEnter('>>> When you see your LinkedIn feed, press ENTER to save the session...\n');

  await saveSession(await context.storageState());
  console.log('Session saved to database.');

  await browser.close();
}

module.exports = { runLogin };

if (require.main === module) {
  runLogin({ headed: process.env.HEADED !== '0' })
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
