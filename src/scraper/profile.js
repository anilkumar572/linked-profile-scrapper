const { getContext } = require('../auth/session');
const { mapProfile } = require('./mapper');

async function scrapeProfile(browser, profileUrl) {
  const context = await getContext(browser);
  const page = await context.newPage();

  const voyagerPayloads = [];

  page.on('response', async (response) => {
    const url = response.url();
    if (url.includes('/voyager/api/') && response.status() === 200) {
      try {
        const json = await response.json();
        voyagerPayloads.push({ url, json });
        console.log('VOYAGER HIT:', url);
      } catch (_) {}
    }
  });

  let status = 'ok';
  const warnings = [];

  try {
    const resp = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    console.log('Navigated. Final URL:', page.url(), 'Status code:', resp.status());

    if (page.url().includes('/checkpoint/') || page.url().includes('/authwall')) {
      status = 'checkpoint_required';
      console.log('Hit checkpoint/authwall. URL:', page.url());
    } else if (resp.status() === 404) {
      status = 'profile_not_found';
    } else {
      await page.waitForTimeout(5000);
      console.log('Voyager payloads captured so far:', voyagerPayloads.length);
    }
  } catch (e) {
    status = 'error';
    warnings.push(e.message);
    console.log('Navigation error:', e.message);
  }

  const pageTitle = await page.title().catch(() => 'unknown');
  console.log('Page title:', pageTitle);

  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 300)).catch(() => 'could not read body');
  console.log('Body text preview:', bodyText);

  let domFallback = null;
  if (status === 'ok' && voyagerPayloads.length === 0) {
    domFallback = await page.evaluate(() => ({
      name: document.querySelector('h1')?.innerText || null,
      headline: document.querySelector('.text-body-medium')?.innerText || null,
    }));
    warnings.push('Voyager payloads not captured; used DOM fallback (partial data).');
  }

  await context.close();

  if (status !== 'ok') {
    return { status, warnings };
  }

  const profile = mapProfile(voyagerPayloads, domFallback);
  return {
    status: warnings.length ? 'partial_success' : 'ok',
    warnings,
    profile,
  };
}

module.exports = { scrapeProfile };
