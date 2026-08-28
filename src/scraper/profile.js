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
      } catch (_) {}
    }
  });

  let status = 'ok';
  const warnings = [];

  try {
    const resp = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (page.url().includes('/checkpoint/')) {
      status = 'checkpoint_required';
    } else if (resp.status() === 404) {
      status = 'profile_not_found';
    } else {
      await page.waitForTimeout(3000);
    }
  } catch (e) {
    status = 'error';
    warnings.push(e.message);
  }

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
