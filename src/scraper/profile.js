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
      // Scroll to trigger lazy-loaded sections (experience, education, skills)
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

  let profile;
  try {
    profile = await page.evaluate(() => {
      // --- helpers (run in browser context) ---

      const emptyProfile = () => ({
        name: null,
        headline: null,
        location: null,
        about: null,
        experience: [],
        education: [],
        skills: [],
        certifications: [],
        languages: [],
        images: { profile: null, background: null },
      });

      const safe = (fn, fallback = null) => {
        try {
          return fn();
        } catch {
          return fallback;
        }
      };

      // LinkedIn sections are usually <section> blocks; heading text often appears
      // at the start of innerText even when the DOM uses obfuscated class names.
      const findSection = (headingPrefix) => {
        const sections = document.querySelectorAll('section');
        for (const section of sections) {
          const text = section.innerText?.trim() || '';
          if (text.startsWith(headingPrefix)) return section;

          const heading = section.querySelector('h2, h3');
          const headingText = heading?.innerText?.trim() || '';
          if (headingText === headingPrefix || headingText.startsWith(headingPrefix)) {
            return section;
          }
        }
        return null;
      };

      const getMain = () => document.querySelector('main') || document.body;

      // Avoid nested <li> duplicates when a card wraps sub-items.
      const getTopLevelListItems = (section) => {
        const all = Array.from(section.querySelectorAll('li'));
        return all.filter((li) => !all.some((other) => other !== li && other.contains(li)));
      };

      const DATE_PATTERN =
        /(\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.*\d{4}|\d{4}\s*[-–—]\s*(\d{4}|Present))/i;

      const findDurationLineIndex = (lines) =>
        lines.findIndex((line) => DATE_PATTERN.test(line) || (/\d+\s*(yr|yrs|mo|mos)/i.test(line) && line.includes('·')));

      const looksLikeLocation = (text) => {
        if (!text || text.length > 120) return false;
        if (/,\s*\S/.test(text)) return true;
        if (/\b(Area|Region|Metropolitan|United States|India|United Kingdom|Canada|Australia)\b/i.test(text)) {
          return true;
        }
        return text.split(',').length >= 2 && text.length < 80;
      };

      const isNoiseLine = (line) =>
        /^(Contact info|\d+\+?\s*connections?|\d+\+?\s*followers?|Message|Connect|Follow)$/i.test(line);

      // --- name: first non-empty <h1> inside main content ---
      const extractName = () => {
        const main = getMain();
        for (const h1 of main.querySelectorAll('h1')) {
          const text = h1.innerText?.trim();
          if (text) return text;
        }
        return null;
      };

      // --- top card: section containing the profile name, or first main section ---
      const getTopCard = (nameH1) => {
        const main = getMain();
        if (nameH1) {
          let node = nameH1;
          while (node && node !== main) {
            if (node.tagName === 'SECTION') return node;
            node = node.parentElement;
          }
        }
        return main.querySelector('section') || main;
      };

      // --- headline: text associated with the name in the top card (multiple fallbacks) ---
      const extractHeadline = (topCard, nameH1) => {
        if (!nameH1) return null;
        const nameText = nameH1.innerText?.trim();

        // Fallback 1: walk element siblings immediately after <h1>
        let sibling = nameH1.nextElementSibling;
        while (sibling) {
          const text = sibling.innerText?.trim();
          if (
            text &&
            text.length > 2 &&
            text.length < 500 &&
            text !== nameText &&
            !looksLikeLocation(text) &&
            !isNoiseLine(text.split('\n')[0])
          ) {
            return text.split('\n')[0].trim();
          }
          sibling = sibling.nextElementSibling;
        }

        // Fallback 2: known LinkedIn headline class fragments (may change, but cheap to try)
        const classMatch = topCard?.querySelector(
          '[class*="text-body-medium"][class*="break-words"], .text-body-medium.break-words'
        );
        const classText = classMatch?.innerText?.trim();
        if (classText && classText !== nameText && !looksLikeLocation(classText)) {
          return classText.split('\n')[0].trim();
        }

        // Fallback 3: parse top-card lines — first substantive line after the name
        if (topCard) {
          const lines = topCard.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
          const nameIdx = lines.findIndex((l) => l === nameText);
          if (nameIdx >= 0) {
            for (let i = nameIdx + 1; i < Math.min(nameIdx + 4, lines.length); i++) {
              const line = lines[i];
              if (!looksLikeLocation(line) && !isNoiseLine(line)) return line;
            }
          }
        }

        return null;
      };

      // --- location: small geographic text near the top card (multiple fallbacks) ---
      const extractLocation = (topCard, nameH1, headline) => {
        // Fallback 1: common LinkedIn location class fragments
        const selectors = [
          '.text-body-small.inline.t-black--light.break-words',
          '[class*="text-body-small"][class*="break-words"]',
          'span.text-body-small',
        ];
        for (const selector of selectors) {
          const el = topCard?.querySelector(selector) || getMain().querySelector(selector);
          const text = el?.innerText?.trim();
          if (text && looksLikeLocation(text)) return text;
        }

        // Fallback 2: scan a few lines below name/headline in the top card text
        if (topCard) {
          const lines = topCard.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
          const nameText = nameH1?.innerText?.trim();
          const startIdx = lines.findIndex((l) => l === nameText);
          if (startIdx >= 0) {
            for (let i = startIdx + 1; i < Math.min(startIdx + 6, lines.length); i++) {
              const line = lines[i];
              if (line === headline) continue;
              if (/Contact info/i.test(line)) break;
              if (looksLikeLocation(line)) return line;
            }
          }
        }

        return null;
      };

      // --- about: section whose text starts with "About", strip the heading ---
      const extractAbout = () => {
        const section = findSection('About');
        if (!section) return null;
        const text = section.innerText?.trim() || '';
        return text.replace(/^About\s*/i, '').replace(/\s*Show (all|more).*$/i, '').trim() || null;
      };

      // Split a list item's innerText into title / subtitle / dates / description lines.
      const parseExperienceItem = (rawText) => {
        const lines = rawText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !/^Show (all|more)/i.test(l));
        if (!lines.length) return null;

        const durationIdx = findDurationLineIndex(lines);
        const entry = { title: lines[0], company: null, duration: null, description: null };

        if (lines.length > 1 && durationIdx !== 1) {
          const companyLine = lines[1];
          entry.company = companyLine.includes('·') ? companyLine.split('·')[0].trim() : companyLine;
        }

        if (durationIdx >= 0) {
          entry.duration = lines[durationIdx].split('·')[0].trim();
        }

        const used = new Set([0, 1, durationIdx].filter((i) => i >= 0));
        const descLines = lines.filter((line, i) => !used.has(i) && !looksLikeLocation(line));
        if (descLines.length) entry.description = descLines.join('\n');

        return entry;
      };

      const parseEducationItem = (rawText) => {
        const lines = rawText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !/^Show (all|more)/i.test(l));
        if (!lines.length) return null;

        const durationIdx = findDurationLineIndex(lines);
        const entry = { school: lines[0], degree: null, duration: null, description: null };

        if (lines.length > 1 && durationIdx !== 1) {
          entry.degree = lines[1];
        }

        if (durationIdx >= 0) {
          entry.duration = lines[durationIdx].split('·')[0].trim();
        }

        const used = new Set([0, 1, durationIdx].filter((i) => i >= 0));
        const descLines = lines.filter((_, i) => !used.has(i));
        if (descLines.length) entry.description = descLines.join('\n');

        return entry;
      };

      const extractExperience = () => {
        const section = findSection('Experience');
        if (!section) return [];
        return getTopLevelListItems(section)
          .map((li) => safe(() => parseExperienceItem(li.innerText?.trim()), null))
          .filter(Boolean);
      };

      const extractEducation = () => {
        const section = findSection('Education');
        if (!section) return [];
        return getTopLevelListItems(section)
          .map((li) => safe(() => parseEducationItem(li.innerText?.trim()), null))
          .filter(Boolean);
      };

      // --- skills: deduped short labels inside the Skills section ---
      const extractSkills = () => {
        const section = findSection('Skills');
        if (!section) return [];
        const skills = new Set();
        const noise = /^(Skills|Show all \d+|Show all|Endorse|endorse)$/i;

        // Primary: aria-hidden mirror spans (common LinkedIn pattern)
        section.querySelectorAll('span[aria-hidden="true"]').forEach((el) => {
          const text = el.innerText?.trim();
          if (text && text.length >= 2 && text.length < 60 && !noise.test(text)) {
            skills.add(text);
          }
        });

        // Fallback: list items / skill links when aria-hidden spans aren't present
        if (skills.size === 0) {
          section.querySelectorAll('li, a[href*="skill"]').forEach((el) => {
            const text = el.innerText?.trim().split('\n')[0];
            if (text && text.length >= 2 && text.length < 60 && !noise.test(text)) {
              skills.add(text);
            }
          });
        }

        return [...skills];
      };

      const extractCertifications = () => {
        const section = findSection('Licenses & certifications') || findSection('Certifications');
        if (!section) return [];
        return getTopLevelListItems(section)
          .map((li) => {
            const lines = li.innerText?.trim().split('\n').map((l) => l.trim()).filter(Boolean);
            if (!lines.length) return null;
            return { name: lines[0], authority: lines[1] || null };
          })
          .filter(Boolean);
      };

      const extractLanguages = () => {
        const section = findSection('Languages');
        if (!section) return [];
        return getTopLevelListItems(section)
          .map((li) => li.innerText?.trim().split('\n')[0])
          .filter(Boolean);
      };

      // --- profile image: any img whose class/alt suggests a profile photo ---
      const extractProfileImage = () => {
        const imgs = document.querySelectorAll('img');
        for (const img of imgs) {
          const src = img.src || img.getAttribute('src') || '';
          if (!src || src.startsWith('data:') || /ghost|default|placeholder/i.test(src)) continue;

          const alt = (img.alt || '').toLowerCase();
          const cls = (typeof img.className === 'string' ? img.className : '').toLowerCase();
          if (
            alt.includes('profile') ||
            alt.includes('photo') ||
            cls.includes('profile-picture') ||
            cls.includes('pv-top-card') ||
            cls.includes('evi-image')
          ) {
            return src;
          }
        }

        // Fallback: first reasonably sized image in the top card / main area
        const topCard = getMain().querySelector('section') || getMain();
        for (const img of topCard.querySelectorAll('img')) {
          const src = img.src || '';
          if (!src || src.startsWith('data:') || /logo|icon|badge/i.test(src)) continue;
          const size = img.width || img.naturalWidth || 0;
          if (size >= 48) return src;
        }

        return null;
      };

      // --- assemble profile; each field isolated so one failure doesn't block others ---
      const profile = emptyProfile();

      const nameH1 = safe(() => {
        const main = getMain();
        return Array.from(main.querySelectorAll('h1')).find((h1) => h1.innerText?.trim()) || null;
      }, null);

      profile.name = safe(extractName);
      const topCard = safe(() => getTopCard(nameH1), getMain());
      profile.headline = safe(() => extractHeadline(topCard, nameH1));
      profile.location = safe(() => extractLocation(topCard, nameH1, profile.headline));
      profile.about = safe(extractAbout);
      profile.experience = safe(extractExperience, []);
      profile.education = safe(extractEducation, []);
      profile.skills = safe(extractSkills, []);
      profile.certifications = safe(extractCertifications, []);
      profile.languages = safe(extractLanguages, []);
      profile.images.profile = safe(extractProfileImage);

      return profile;
    });
  } catch (e) {
    warnings.push(`DOM extraction failed: ${e.message}`);
    profile = {
      name: null,
      headline: null,
      location: null,
      about: null,
      experience: [],
      education: [],
      skills: [],
      certifications: [],
      languages: [],
      images: { profile: null, background: null },
    };
  }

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
