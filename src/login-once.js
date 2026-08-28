require('dotenv').config();
const { chromium } = require('playwright');
const { saveSession } = require('./auth/session-store');
const readline = require('readline');

function waitForEnter(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(prompt, () => { rl.close(); resolve(); }));
}

(async () => {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);

  const isAlreadyOnFeed = page.url().includes('/feed');

  if (!isAlreadyOnFeed) {
    try {
      await page.waitForSelector('#username', { timeout: 10000 });
      await page.fill('#username', process.env.LINKEDIN_EMAIL);
      await page.fill('#password', process.env.LINKEDIN_PASSWORD);
      await page.click('button[type="submit"]');
    } catch (e) {
      console.log('Login form not found immediately — check the browser window manually.');
    }
  }

  console.log('\n>>> If LinkedIn shows a checkpoint (PIN, CAPTCHA, "verify it\'s you"), solve it manually in the browser window now.');
  await waitForEnter('>>> Once you are fully logged in and see your LinkedIn feed, press ENTER here to continue...\n');

  const storageState = await context.storageState();
  await saveSession(storageState);
  console.log('Session saved to database.');

  await browser.close();
  process.exit(0);
})();
