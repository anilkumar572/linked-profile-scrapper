require('dotenv').config();
const { chromium } = require('playwright');
const { scrapeProfile } = require('./scraper/profile');

(async () => {
  const url = process.argv[2];
  if (!url) {
    console.log('Usage: node src/test-local.js <linkedin-profile-url>');
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const result = await scrapeProfile(browser, url);
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
  process.exit(0);
})();
