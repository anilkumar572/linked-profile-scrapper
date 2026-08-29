const { getContext, persistContextSession } = require('../auth/session');

/** Login interstitial pages that expose a name-like heading but are not profile content. */
function looksLikeAuthWall(profile) {
  const name = profile.name?.trim() || '';
  const headline = profile.headline?.trim() || '';
  if (/^Join LinkedIn$/i.test(name)) return true;
  if (/^Not you\?$/i.test(headline)) return true;
  if (/sign in to linkedin|^sign in$/i.test(name)) return true;
  return false;
}

/** Retry evaluate when LinkedIn SPA navigation destroys the execution context. */
async function safeEvaluate(page, fn, arg, retries = 3) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
      return arg !== undefined ? await page.evaluate(fn, arg) : await page.evaluate(fn);
    } catch (e) {
      lastError = e;
      if (!/Execution context was destroyed|navigation/i.test(e.message) || attempt === retries - 1) {
        throw e;
      }
      await page.waitForTimeout(1500);
    }
  }
  throw lastError;
}

/** Extract linkedin.com/in/<slug> for comparing requested vs loaded profile. */
function extractProfileSlug(url) {
  const match = (url || '').match(/linkedin\.com\/in\/([^/?#]+)/i);
  return match ? match[1].toLowerCase().replace(/\/$/, '') : null;
}

async function waitForProfileReady(page, profileUrl) {
  const expectedSlug = extractProfileSlug(profileUrl);

  // Wait until we land on the requested profile slug (or auth wall), not another /in/ page.
  await page
    .waitForURL(
      (url) => {
        const href = url.toString();
        if (/\/authwall|\/checkpoint\/|\/login/.test(href)) return true;
        if (!/\/in\//.test(href)) return false;
        if (!expectedSlug) return true;
        return href.toLowerCase().includes(`/in/${expectedSlug}`);
      },
      { timeout: 20000 }
    )
    .catch(() => {});
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(2000);
}

async function scrollToLoadSections(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});

  const viewport = page.viewportSize()?.height || 720;
  const step = Math.max(viewport, 800);
  let scrollHeight = await safeEvaluate(page, () => document.body.scrollHeight);

  // Cap scroll steps — full-page scrolling on heavy LinkedIn DOM uses a lot of memory on small dynos.
  const maxSteps = 6;
  let steps = 0;
  for (let y = 0; y < scrollHeight && steps < maxSteps; y += step, steps++) {
    await safeEvaluate(page, (scrollY) => window.scrollTo(0, scrollY), y);
    await page.waitForTimeout(500);
  }

  await safeEvaluate(page, () => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(2000);

  await page
    .waitForFunction(
      () =>
        ['Experience', 'Education', 'Skills', 'About'].some((heading) =>
          document.body?.innerText?.includes(heading)
        ),
      { timeout: 8000 }
    )
    .catch(() => {});
}

/** Detect login/auth interstitial without matching footer links like "Sign in to LinkedIn". */
async function detectAuthBlock(page) {
  return safeEvaluate(page, () => {
    const url = location.href;
    if (/\/checkpoint\/|\/authwall|\/login|\/uas\//.test(url)) {
      return { blocked: true, reason: `redirected to ${url}` };
    }

    if (document.querySelector('input[name="session_key"], #username, form.login__form')) {
      return { blocked: true, reason: 'login form present' };
    }

    const main = document.querySelector('main') || document.body;
    const topText = (main.innerText || '').slice(0, 1200);
    const headings = Array.from(main.querySelectorAll('h1, h2'))
      .map((el) => el.innerText?.trim())
      .filter(Boolean);

    if (headings.some((t) => /^Join LinkedIn$/i.test(t))) {
      return { blocked: true, reason: 'main heading is "Join LinkedIn"' };
    }
    if (headings.some((t) => /^Sign in$/i.test(t)) && document.querySelector('#username, input[name="session_key"]')) {
      return { blocked: true, reason: 'sign-in heading with login fields' };
    }
    if (/^Not you\?$/m.test(topText)) {
      return { blocked: true, reason: '"Not you?" session picker shown' };
    }

    return { blocked: false, reason: null };
  });
}

async function scrapeProfile(browser, profileUrl) {
  const context = await getContext(browser);
  const page = await context.newPage();

  let status = 'ok';
  const warnings = [];
  let finalUrl = profileUrl;

  try {
    const resp = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForProfileReady(page, profileUrl);
    finalUrl = page.url();

    const requestedSlug = extractProfileSlug(profileUrl);
    const resolvedSlug = extractProfileSlug(finalUrl);
    if (requestedSlug && resolvedSlug && requestedSlug !== resolvedSlug) {
      status = 'profile_redirected';
      warnings.push(
        `LinkedIn opened a different profile than requested (wanted /in/${requestedSlug}, got /in/${resolvedSlug}). Data may be from the logged-in account's page, not the URL you sent.`
      );
    }

    if (resp.status() === 404) {
      status = 'profile_not_found';
    } else {
      const auth = await detectAuthBlock(page);
      if (auth.blocked) {
        status = 'checkpoint_required';
        warnings.push(`Auth block detected: ${auth.reason}`);
      } else {
        try {
          await scrollToLoadSections(page);
        } catch (e) {
          warnings.push(`Scroll/lazy-load step failed: ${e.message}`);
        }
      }
    }
  } catch (e) {
    status = 'error';
    warnings.push(e.message);
  }

  if (status !== 'ok' && status !== 'profile_redirected') {
    await context.close();
    const sessionWarnings =
      status === 'checkpoint_required'
        ? [
            `Final URL: ${finalUrl}`,
            'Session expired or login page shown. Run: node src/login-once.js',
          ]
        : [];
    return {
      status,
      warnings: [...sessionWarnings, ...warnings],
      requestedUrl: profileUrl,
      resolvedUrl: finalUrl,
    };
  }

  let profile;
  try {
    profile = await safeEvaluate(page, () => {
      const safe = (fn, fallback = null) => {
        try {
          return fn();
        } catch {
          return fallback;
        }
      };

      const main = document.querySelector('main') || document.body;

      // LinkedIn obfuscates class names; locate sections by heading text instead.
      const findSection = (heading) => {
        const isActivitySection = (el) => {
          if (!el) return false;
          const label = (el.getAttribute?.('aria-label') || '').toLowerCase();
          const snippet = (el.innerText || '').slice(0, 300).toLowerCase();
          return /activity|recent posts|feed posts/.test(label) || snippet.startsWith('activity');
        };

        const sections = document.querySelectorAll('section');
        for (const section of sections) {
          if (isActivitySection(section)) continue;
          const text = section.innerText?.trim() || '';
          if (text.startsWith(heading)) return section;

          const h = section.querySelector('h2, h3');
          const hText = h?.innerText?.trim() || '';
          if (hText === heading || hText.startsWith(heading)) return section;

          const label = section.getAttribute('aria-label') || '';
          if (label.includes(heading)) return section;
        }

        for (const h of document.querySelectorAll('h2, h3')) {
          const hText = h.innerText?.trim() || '';
          if (hText === heading || hText.startsWith(heading)) {
            const container =
              h.closest('section') ||
              h.closest('[componentkey]')?.parentElement ||
              h.parentElement?.closest('[data-view-name]') ||
              h.parentElement;
            if (!isActivitySection(container)) return container;
          }
        }

        for (const el of document.querySelectorAll('[aria-label], [id*="profile.card" i]')) {
          const label = el.getAttribute('aria-label') || el.id || '';
          if (label.toLowerCase().includes(heading.toLowerCase()) && !isActivitySection(el)) return el;
        }

        return null;
      };

      const isFeedPostText = (text) =>
        /reposted this|\d+\s+reactions?|\d+\s+comments?|\d+\s+reposts?|^Like$|^Comment$|^Repost$|^Send$|Apply at .+@/i.test(
          text
        );

      const isPronounLine = (line) =>
        /^(He\/Him|She\/Her|They\/Them|He\/They|She\/They|Ze\/Zir|Any pronouns)$/i.test(line);

      const isNoiseLine = (line) =>
        !line ||
        /^Show (all|more)/i.test(line) ||
        /^Contact info$/i.test(line) ||
        /^·$/.test(line) ||
        isPronounLine(line) ||
        /followers?|following|connections?/i.test(line) ||
        /^\d{1,3}(,\d{3})+\+?\s*(followers?|following|connections?)?/i.test(line) ||
        /^\d+\+?\s*(connections?|followers?|following)$/i.test(line) ||
        /^(Message|Connect|Follow|More|Verified)$/i.test(line);

      const looksLikeLocation = (line) => {
        if (!line || line.length >= 100) return false;
        if (/@|https?:\/\//i.test(line)) return false;
        if (isNoiseLine(line)) return false;
        // Require "City, Region" — not "1,301 followers" (comma between digits).
        return /,\s*[A-Za-z]/.test(line) && !/^\d/.test(line.trim());
      };

      const looksLikeHeadline = (line) =>
        line &&
        line.length <= 220 &&
        !isNoiseLine(line) &&
        !looksLikeLocation(line) &&
        !isPronounLine(line);

      const cleanLocation = (raw) => {
        if (!raw) return null;
        const firstLine = raw.split('\n').map((l) => l.trim()).find(looksLikeLocation);
        if (firstLine) return firstLine.split('·')[0].trim();
        const commaPart = raw.split('·')[0].trim();
        return looksLikeLocation(commaPart) ? commaPart : null;
      };

      const DATE_PATTERN =
        /(\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.*\d{4}|\d{4}\s*[-–—]\s*(\d{4}|Present))/i;

      const findDurationLineIndex = (lines) =>
        lines.findIndex(
          (line) => DATE_PATTERN.test(line) || (/\d+\s*(yr|yrs|mo|mos)/i.test(line) && line.includes('·'))
        );

      const getTopLevelListItems = (section) => {
        const all = Array.from(section.querySelectorAll('li'));
        const top = all.filter((li) => !all.some((other) => other !== li && other.contains(li)));
        if (top.length) return top;

        // SDUI profiles sometimes use nested divs instead of <li>.
        const blocks = Array.from(section.querySelectorAll('[componentkey], [data-view-name]'));
        return blocks.filter((el) => {
          const text = el.innerText?.trim() || '';
          return text.length > 10 && text.length < 1200 && el.querySelectorAll('[componentkey]').length <= 2;
        });
      };

      const parseExperienceItem = (rawText) => {
        if (!rawText || isFeedPostText(rawText)) return null;

        const lines = rawText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !/^Show (all|more)/i.test(l));
        if (!lines.length) return null;

        const durationIdx = findDurationLineIndex(lines);
        const entry = { title: lines[0], company: null, duration: null, description: null };

        if (lines.length > 1 && durationIdx !== 1) {
          const line = lines[1];
          entry.company = line.includes('·') ? line.split('·')[0].trim() : line;
        }
        if (durationIdx >= 0) entry.duration = lines[durationIdx].split('·')[0].trim();

        // Real jobs almost always have a date line; skip feed-style blocks with no dates.
        if (durationIdx < 0 && isFeedPostText(lines[0])) return null;

        const used = new Set([0, 1, durationIdx].filter((i) => i >= 0));
        const desc = lines.filter((line, i) => !used.has(i) && !looksLikeLocation(line));
        if (desc.length) entry.description = desc.join('\n');
        return entry;
      };

      const parseEducationItem = (rawText) => {
        if (!rawText) return null;
        const lines = rawText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !/^Show (all|more)/i.test(l));
        if (!lines.length) return null;

        const durationIdx = findDurationLineIndex(lines);
        const entry = { school: lines[0], degree: null, duration: null, description: null };

        if (lines.length > 1 && durationIdx !== 1) entry.degree = lines[1];
        if (durationIdx >= 0) entry.duration = lines[durationIdx].split('·')[0].trim();

        const used = new Set([0, 1, durationIdx].filter((i) => i >= 0));
        const desc = lines.filter((_, i) => !used.has(i));
        if (desc.length) entry.description = desc.join('\n');
        return entry;
      };

      const parseSectionEntries = (section, heading, parser) => {
        if (section) {
          const items = getTopLevelListItems(section);
          const parsed = items.map((el) => safe(() => parser(el.innerText?.trim()), null)).filter(Boolean);
          if (parsed.length) return parsed;

          const body = (section.innerText || '')
            .trim()
            .replace(new RegExp(`^${heading}\\s*`), '')
            .replace(/\s*Show all.*$/i, '')
            .trim();
          const fromSection = body
            .split(/\n{2,}/)
            .map((block) => safe(() => parser(block.trim()), null))
            .filter(Boolean);
          if (fromSection.length) return fromSection;
        }

        // Last resort: parse from full page text between section headings.
        const bodyText = document.body?.innerText || '';
        const start = bodyText.indexOf(heading);
        if (start === -1) return [];

        const after = bodyText.slice(start + heading.length).trim();
        const nextHeadings = ['About', 'Experience', 'Education', 'Skills', 'Licenses', 'Languages', 'Interests', 'Recommendations', 'Activity'];
        let end = after.length;
        for (const next of nextHeadings) {
          if (next === heading) continue;
          const idx = after.indexOf('\n' + next);
          if (idx > 0 && idx < end) end = idx;
        }

        return after
          .slice(0, end)
          .split(/\n{2,}/)
          .map((block) => block.trim())
          .filter((block) => block.length > 5 && !/^Show (all|more)/i.test(block))
          .map((block) => safe(() => parser(block), null))
          .filter(Boolean);
      };

      // --- Name: LinkedIn SDUI uses <h2> in the top card; older UI uses <h1> ---
      const nameEl =
        Array.from(main.querySelectorAll('h1, h2')).find((el) => el.innerText?.trim()) || null;
      const name = nameEl?.innerText?.trim() || null;

      // --- Top card container (componentkey/id often contains "topcard") ---
      const topCard =
        document.querySelector('[id*="topcard" i], [componentkey*="topcard" i]') ||
        nameEl?.closest('section') ||
        main.querySelector('section');

      let headline = null;
      let geoLocation = null;

      // Parse ordered lines from the top card: name → headline → location.
      if (topCard && name) {
        const lines = topCard.innerText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && l !== name && !isNoiseLine(l));

        for (const line of lines) {
          if (/contact info/i.test(line)) break;
          if (looksLikeLocation(line)) {
            geoLocation = cleanLocation(line);
            continue;
          }
          if (!headline && looksLikeHeadline(line)) {
            headline = line.split('·')[0].trim();
          }
        }
      }

      // Headline fallback: first short text block after the name element in DOM order.
      if (!headline && nameEl) {
        let node = nameEl.parentElement;
        for (let depth = 0; depth < 4 && node && !headline; depth++) {
          let sib = node.nextElementSibling;
          while (sib && !headline) {
            const text = sib.innerText?.trim().split('\n')[0];
            if (text && text !== name && looksLikeHeadline(text)) {
              headline = text;
              break;
            }
            sib = sib.nextElementSibling;
          }
          node = node.parentElement;
        }
      }

      // If headline still empty, take the next non-noise line after name (may be absent on profile).
      if (!headline && topCard && name) {
        const lines = topCard.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
        const nameIdx = lines.indexOf(name);
        if (nameIdx >= 0) {
          headline =
            lines.slice(nameIdx + 1).find((line) => looksLikeHeadline(line))?.split('·')[0].trim() || null;
        }
      }

      // Location fallback: smallest leaf node with a comma (avoids parent divs that include "Contact info").
      if (!geoLocation) {
        const candidates = Array.from(topCard?.querySelectorAll('span, div, p') || [])
          .map((el) => el.innerText?.trim())
          .filter(looksLikeLocation)
          .sort((a, b) => a.length - b.length);
        geoLocation = cleanLocation(candidates[0]);
      }

      const aboutSection = findSection('About');
      const about = aboutSection
        ? aboutSection.innerText.replace(/^About\s*/i, '').replace(/\s*Show (all|more).*$/i, '').trim() || null
        : null;

      const experience = parseSectionEntries(findSection('Experience'), 'Experience', parseExperienceItem);
      const education = parseSectionEntries(findSection('Education'), 'Education', parseEducationItem);

      const skillsSection = findSection('Skills');
      const skills = [];
      if (skillsSection) {
        const noise = /^(Skills|Show all \d+|Show all|Endorse|endorse)$/i;
        skillsSection.querySelectorAll('span[aria-hidden="true"], li, a[href*="skill"]').forEach((el) => {
          const text = el.innerText?.trim().split('\n')[0];
          if (text && text.length >= 2 && text.length < 60 && !noise.test(text)) skills.push(text);
        });
      }
      if (skills.length === 0) {
        const bodyText = document.body?.innerText || '';
        const start = bodyText.indexOf('Skills');
        if (start !== -1) {
          const after = bodyText.slice(start + 6, start + 2000);
          const end = after.search(/\n(Interests|Recommendations|Languages|Experience|Education|About)\n/i);
          const block = end > 0 ? after.slice(0, end) : after;
          block.split('\n').forEach((line) => {
            const text = line.trim();
            if (text && text.length >= 2 && text.length < 60 && !/^Show all|Endorse/i.test(text)) {
              skills.push(text);
            }
          });
        }
      }

      const profileImg =
        Array.from(document.querySelectorAll('img')).find(
          (img) =>
            img.src?.includes('profile-displayphoto') ||
            (img.alt || '').toLowerCase().includes('profile') ||
            img.closest('[aria-label="Profile photo"]')
        )?.src || null;

      const backgroundImg =
        Array.from(document.querySelectorAll('img')).find(
          (img) =>
            img.src?.includes('profile-displaybackgroundimage') ||
            (img.alt || '').toLowerCase().includes('cover photo')
        )?.src || null;

      return {
        name,
        headline,
        location: geoLocation,
        about,
        experience,
        education,
        skills: [...new Set(skills)],
        certifications: [],
        languages: [],
        images: { profile: profileImg, background: backgroundImg },
        profileUrl: window.location.href.split('?')[0],
      };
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

  // Write refreshed cookies back while the authenticated page is still open.
  try {
    const url = page.url();
    if (url.includes('/in/') && !looksLikeAuthWall(profile)) {
      await persistContextSession(context);
    }
  } catch (_) {}

  await context.close();

  if (looksLikeAuthWall(profile)) {
    return {
      status: 'checkpoint_required',
      warnings: [
        'Session expired or login page shown instead of profile content. Run login-once.js against your DATABASE_URL to refresh the session.',
        ...warnings,
      ],
    };
  }

  const hasData = profile.name || profile.headline || profile.about;
  if (!hasData) warnings.push('Extraction returned mostly empty fields — selectors may need adjustment.');
  if (profile.name && !profile.experience.length && !profile.education.length) {
    warnings.push('Experience and education sections were empty — they may still be lazy-loading or hidden on this profile view.');
  }

  return {
    status: status === 'profile_redirected' ? 'partial_success' : hasData ? 'ok' : 'partial_success',
    warnings,
    requestedUrl: profileUrl,
    resolvedUrl: profile.profileUrl || finalUrl,
    profile,
  };
}

module.exports = { scrapeProfile };
