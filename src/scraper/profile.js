const { getContext } = require('../auth/session');

async function scrapeProfile(browser, profileUrl) {
  const context = await getContext(browser);
  const page = await context.newPage();

  let status = 'ok';
  const warnings = [];

  try {
    const resp = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (page.url().includes('/checkpoint/') || page.url().includes('/authwall')) {
      status = 'checkpoint_required';
    } else if (resp.status() === 404) {
      status = 'profile_not_found';
    } else {
      await page.waitForTimeout(4000);
      // scroll to trigger lazy-loaded sections (experience, education, skills)
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(2000);
    }
  } catch (e) {
    status = 'error';
    warnings.push(e.message);
  }

  if (status !== 'ok') {
    await context.close();
    return { status, warnings };
  }

  const profile = await page.evaluate(() => {
    const getText = (sel) => document.querySelector(sel)?.innerText?.trim() || null;

    // top card
    const name = getText('main h1');
    const headline = getText('main h1 + div') || getText('.text-body-medium.break-words');
    const location = getText('.text-body-small.inline.t-black--light.break-words');

    // about
    const aboutSection = Array.from(document.querySelectorAll('section')).find(s =>
      s.innerText?.startsWith('About')
    );
    const about = aboutSection ? aboutSection.innerText.replace(/^About\s*/, '').trim() : null;

    // experience
    const expSection = Array.from(document.querySelectorAll('section')).find(s =>
      s.innerText?.startsWith('Experience')
    );
    const experience = [];
    if (expSection) {
      expSection.querySelectorAll('li').forEach(li => {
        const text = li.innerText?.trim();
        if (text) experience.push({ raw: text });
      });
    }

    // education
    const eduSection = Array.from(document.querySelectorAll('section')).find(s =>
      s.innerText?.startsWith('Education')
    );
    const education = [];
    if (eduSection) {
      eduSection.querySelectorAll('li').forEach(li => {
        const text = li.innerText?.trim();
        if (text) education.push({ raw: text });
      });
    }

    // skills
    const skillsSection = Array.from(document.querySelectorAll('section')).find(s =>
      s.innerText?.startsWith('Skills')
    );
    const skills = [];
    if (skillsSection) {
      skillsSection.querySelectorAll('span[aria-hidden="true"]').forEach(el => {
        const text = el.innerText?.trim();
        if (text && text.length < 60) skills.push(text);
      });
    }

    const profileImg = document.querySelector('img.pv-top-card-profile-picture__image, img.evi-image')?.src || null;

    return {
      name,
      headline,
      location,
      about,
      experience,
      education,
      skills: [...new Set(skills)],
      certifications: [],
      languages: [],
      images: { profile: profileImg, background: null },
    };
  });

  await context.close();

  const hasData = profile.name || profile.headline;
  if (!hasData) warnings.push('Extraction returned mostly empty fields — selectors may need adjustment.');

  return {
    status: hasData ? 'ok' : 'partial_success',
    warnings,
    profile,
  };
}

module.exports = { scrapeProfile };
