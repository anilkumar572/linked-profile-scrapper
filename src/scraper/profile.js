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
    const main = document.querySelector('main') || document.body;

    // NOTE: LinkedIn's current UI uses hashed/obfuscated class names
    // (e.g. "_31136337 f6586794") that change frequently and cannot be
    // relied on. We extract based on tag structure and text position instead.

    // Name: first non-empty <h2> in the page (LinkedIn's top card uses h2, not h1)
    const h2s = Array.from(main.querySelectorAll('h2'));
    const nameEl = h2s.find(h => h.innerText?.trim().length > 0);
    const name = nameEl?.innerText?.trim() || null;

    // Headline: look for the text block immediately following the name's
    // containing section — usually a sibling <div> or <span> with a short
    // line of text right after the h2's parent chain
    let headline = null;
    if (nameEl) {
      // walk up to a reasonable container, then look at what comes after
      let container = nameEl.closest('div');
      let probe = container?.parentElement?.nextElementSibling || container?.nextElementSibling;
      let attempts = 0;
      while (probe && attempts < 5) {
        const text = probe.innerText?.trim();
        if (text && text.length > 0 && text.length < 220 && !text.includes('\n\n')) {
          headline = text.split('\n')[0].trim();
          break;
        }
        probe = probe.nextElementSibling;
        attempts++;
      }
    }

    // Location: look for a short text pattern with a comma near the top card
    // (heuristic: short line of text containing a comma, within first 2000px)
    let location = null;
    const topCardTextNodes = Array.from(main.querySelectorAll('span, div'))
      .slice(0, 200)
      .map(el => el.innerText?.trim())
      .filter(t => t && t.length > 0 && t.length < 80);
    location = topCardTextNodes.find(t => /,/.test(t) && !/@|http/.test(t)) || null;

    // About: section whose text starts with "About"
    const sections = Array.from(document.querySelectorAll('section'));
    const aboutSection = sections.find(s => s.innerText?.trim().startsWith('About'));
    const about = aboutSection
      ? aboutSection.innerText.replace(/^About\s*/, '').trim()
      : null;

    // Experience / Education: sections whose text starts with the heading
    const findSection = (heading) =>
      sections.find(s => s.innerText?.trim().startsWith(heading));

    const extractEntries = (section) => {
      if (!section) return [];
      const entries = [];
      // each entry is typically a list item or a repeated block; split by <li> first,
      // fall back to top-level child divs if no <li> found
      let items = Array.from(section.querySelectorAll('li'));
      if (items.length === 0) {
        items = Array.from(section.querySelectorAll(':scope > div > div > div'));
      }
      items.forEach(item => {
        const text = item.innerText?.trim();
        if (text && text.length > 5) {
          const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
          entries.push({
            title: lines[0] || null,
            subtitle: lines[1] || null,
            duration: lines.find(l => /\d{4}/.test(l)) || null,
            raw: text,
          });
        }
      });
      return entries;
    };

    const experience = extractEntries(findSection('Experience'));
    const education = extractEntries(findSection('Education'));

    const skillsSection = findSection('Skills');
    const skills = [];
    if (skillsSection) {
      const skillItems = Array.from(skillsSection.querySelectorAll('li'));
      skillItems.forEach(li => {
        const text = li.innerText?.trim().split('\n')[0];
        if (text && text.length > 1 && text.length < 60) skills.push(text);
      });
    }

    const profileImg = document.querySelector('img[alt="Cover photo"]')
      ? Array.from(document.querySelectorAll('img')).find(img =>
          img.src?.includes('profile-displayphoto')
        )?.src || null
      : null;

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
