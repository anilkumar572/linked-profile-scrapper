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

/** Build /details/<section>/ URL for the profile (LinkedIn's dedicated list pages). */
function detailsUrl(profileUrl, section) {
  const base = (profileUrl || '').split('?')[0].replace(/\/$/, '');
  return `${base}/details/${section}/`;
}

/**
 * Fallback when the main profile page didn't yield experience/education/skills.
 * LinkedIn detail pages often render a simpler list that is easier to parse.
 */
async function fillFromDetailsPages(page, profileUrl, profile, warnings) {
  const needExp = !profile.experience?.length;
  const needEdu = !profile.education?.length;
  const needSkills = !profile.skills?.length;
  if (!needExp && !needEdu && !needSkills) return profile;

  const parseListFromPage = async (kind) => {
    await page.waitForTimeout(1500);
    return safeEvaluate(page, (sectionKind) => {
      const DATE_PATTERN =
        /(\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.*\d{4}|\d{4}\s*[-–—]\s*(\d{4}|Present))/i;
      const isFeed = (text) =>
        !text ||
        /reposted this|\d+\s+reactions?|We'?re hiring|• Edited •|Applications are now/i.test(text);

      const findDuration = (lines) =>
        lines.findIndex(
          (line) => DATE_PATTERN.test(line) || (/\d+\s*(yr|yrs|mo|mos)/i.test(line) && line.includes('·'))
        );

      const allLis = Array.from(document.querySelectorAll('main li, section li, li'));
      const topLis = allLis.filter((li) => !allLis.some((other) => other !== li && other.contains(li)));
      const texts = topLis
        .map((el) => (el.innerText || '').trim())
        .filter((t) => t.length > 2 && !/^(Experience|Education|Skills)$/i.test(t));

      if (!texts.length) {
        const body = (document.querySelector('main') || document.body)?.innerText || '';
        const cleaned = body
          .replace(/^(Experience|Education|Skills|Licenses & certifications)[\s\S]*?\n/i, '')
          .replace(/\nShow all[\s\S]*$/i, '');
        cleaned.split(/\n{2,}/).forEach((b) => {
          const t = b.trim();
          if (t.length > 2 && !/^Show (all|more)/i.test(t)) texts.push(t);
        });
      }

      const unique = [...new Set(texts)].slice(0, 30);

      if (sectionKind === 'skills') {
        const skills = [];
        unique.forEach((block) => {
          block.split('\n').forEach((line) => {
            const t = line.trim();
            if (t && t.length >= 2 && t.length < 60 && !/^Show all|Endorse|Skills$/i.test(t)) skills.push(t);
          });
        });
        document.querySelectorAll('a[href*="skill"], span[aria-hidden="true"]').forEach((el) => {
          const t = el.innerText?.trim().split('\n')[0];
          if (t && t.length >= 2 && t.length < 60 && !/^Show all|Endorse|Skills$/i.test(t)) skills.push(t);
        });
        return [...new Set(skills)].slice(0, 50);
      }

      return unique
        .filter((t) => !isFeed(t))
        .map((raw) => {
          const lines = raw
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !/^Show (all|more)/i.test(l));
          if (!lines.length) return null;
          const durationIdx = findDuration(lines);
          if (sectionKind === 'experience') {
            const entry = { title: lines[0], company: null, duration: null, description: null };
            if (lines.length > 1 && durationIdx !== 1) {
              const line = lines[1];
              entry.company = line.includes('·') ? line.split('·')[0].trim() : line;
            }
            if (durationIdx >= 0) entry.duration = lines[durationIdx].split('·')[0].trim();
            if (isFeed(entry.title)) return null;
            return entry;
          }
          const entry = { school: lines[0], degree: null, duration: null, description: null };
          if (lines.length > 1 && durationIdx !== 1) entry.degree = lines[1];
          if (durationIdx >= 0) entry.duration = lines[durationIdx].split('·')[0].trim();
          if (/^(Education|Experience|Skills)$/i.test(entry.school)) return null;
          return entry;
        })
        .filter(Boolean);
    }, kind);
  };

  try {
    if (needExp) {
      await page.goto(detailsUrl(profileUrl, 'experience'), { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      if (!/\/checkpoint\/|\/authwall|\/login/.test(page.url())) {
        const items = await parseListFromPage('experience');
        if (items?.length) {
          profile.experience = items;
          warnings.push('Experience filled from /details/experience/ fallback.');
        }
      }
    }
    if (needEdu) {
      await page.goto(detailsUrl(profileUrl, 'education'), { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      if (!/\/checkpoint\/|\/authwall|\/login/.test(page.url())) {
        const items = await parseListFromPage('education');
        if (items?.length) {
          profile.education = items;
          warnings.push('Education filled from /details/education/ fallback.');
        }
      }
    }
    if (needSkills) {
      await page.goto(detailsUrl(profileUrl, 'skills'), { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      if (!/\/checkpoint\/|\/authwall|\/login/.test(page.url())) {
        const items = await parseListFromPage('skills');
        if (items?.length) {
          profile.skills = items;
          warnings.push('Skills filled from /details/skills/ fallback.');
        }
      }
    }
  } catch (e) {
    warnings.push(`Details-page fallback failed: ${e.message}`);
  }

  return profile;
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
  const step = Math.max(Math.floor(viewport * 0.75), 600);
  let scrollHeight = await safeEvaluate(page, () => document.body.scrollHeight);

  // Cap scroll steps — full-page scrolling on heavy LinkedIn DOM uses a lot of memory on small dynos.
  const maxSteps = 10;
  let steps = 0;
  for (let y = 0; y < scrollHeight && steps < maxSteps; y += step, steps++) {
    await safeEvaluate(page, (scrollY) => window.scrollTo(0, scrollY), y);
    await page.waitForTimeout(700);
    // LinkedIn grows the page as sections lazy-load.
    scrollHeight = await safeEvaluate(page, () => document.body.scrollHeight);
  }

  await safeEvaluate(page, () => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(2500);

  // Expand collapsed "Show all …" links for core sections when present.
  await safeEvaluate(page, () => {
    const links = Array.from(document.querySelectorAll('a, button'));
    for (const el of links) {
      const text = (el.innerText || el.getAttribute('aria-label') || '').trim();
      if (/^Show all\s+\d*\s*(experiences?|educations?|skills?|about)/i.test(text) || /^Show all \d+ experiences?/i.test(text)) {
        try {
          el.click();
        } catch (_) {}
      }
    }
  }).catch(() => {});
  await page.waitForTimeout(1500);

  // Wait until at least one core section heading is present (text or heading node).
  await page
    .waitForFunction(
      () => {
        const labels = ['Experience', 'Education', 'Skills', 'About'];
        const body = document.body?.innerText || '';
        if (labels.some((h) => body.includes(h))) return true;
        return Array.from(document.querySelectorAll('h2, h3, [aria-label]')).some((el) => {
          const text = (el.innerText || el.getAttribute('aria-label') || '').trim();
          return labels.some((h) => text === h || text.startsWith(h + ' ') || text.startsWith(h + '\n'));
        });
      },
      { timeout: 10000 }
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
          const key = (el.getAttribute?.('componentkey') || el.id || '').toLowerCase();
          const snippet = (el.innerText || '').slice(0, 300).toLowerCase();
          return (
            /activity|recent posts|feed posts/.test(label) ||
            /activity|feed/.test(key) ||
            snippet.startsWith('activity')
          );
        };

        const headingMatches = (text) => {
          const t = (text || '').trim();
          return (
            t === heading ||
            t.startsWith(heading + '\n') ||
            t.startsWith(heading + ' ') ||
            new RegExp(`^${heading}\\s*\\d*$`, 'i').test(t)
          );
        };

        const candidates = [];

        for (const section of document.querySelectorAll('section')) {
          if (isActivitySection(section)) continue;
          const text = section.innerText?.trim() || '';
          const h = section.querySelector('h2, h3');
          const hText = h?.innerText?.trim() || '';
          if (headingMatches(text.split('\n')[0]) || headingMatches(hText)) {
            candidates.push(section);
          }
        }

        for (const h of document.querySelectorAll('h2, h3')) {
          const hText = h.innerText?.trim() || '';
          if (!headingMatches(hText)) continue;
          const container =
            h.closest('section') ||
            h.closest('[componentkey]') ||
            h.parentElement?.closest('[data-view-name]') ||
            h.parentElement?.parentElement ||
            h.parentElement;
          if (container && !isActivitySection(container)) candidates.push(container);
        }

        for (const el of document.querySelectorAll('[aria-label]')) {
          const label = (el.getAttribute('aria-label') || '').trim();
          if (headingMatches(label) && !isActivitySection(el)) candidates.push(el);
        }

        // Prefer containers that actually hold entries (lis / multi-line body), not bare headings.
        const unique = [...new Set(candidates)].filter(Boolean);
        if (!unique.length) return null;

        const scored = unique.map((el) => {
          const text = (el.innerText || '').trim();
          const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
          const liCount = el.querySelectorAll('li').length;
          const contentBeyondHeading = Math.max(0, text.length - heading.length);
          // Penalize giant blobs (likely whole-page / Activity) and tiny heading-only nodes.
          const tooBig = text.length > 12000 ? -5000 : 0;
          const tooSmall = contentBeyondHeading < 20 ? -1000 : 0;
          const score = liCount * 200 + Math.min(contentBeyondHeading, 4000) + lines.length * 10 + tooBig + tooSmall;
          return { el, score, textLen: text.length };
        });

        scored.sort((a, b) => b.score - a.score);
        return scored[0].el;
      };

      const isFeedPostText = (text) =>
        !text ||
        /reposted this|\d+\s+reactions?|\d+\s+comments?|\d+\s+reposts?|^Like$|^Comment$|^Repost$|^Send$|Apply at .+@|\d+[wmhd]\s*•|• Edited •|UPDATE:|Applications are now|This position has been filled|We'?re hiring|looking for a .+ (Intern|Engineer|Developer)/i.test(
          text
        );

      const DATE_PATTERN =
        /(\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.*\d{4}|\d{4}\s*[-–—]\s*(\d{4}|Present))/i;

      const isValidExperienceEntry = (entry) => {
        if (!entry?.title || entry.title.length < 2) return false;
        if (isFeedPostText(entry.title)) return false;
        const blob = [entry.title, entry.company, entry.duration, entry.description].filter(Boolean).join('\n');
        if (isFeedPostText(blob)) return false;
        // Prefer dated roles / company lines; still allow short title+company student jobs.
        if (entry.duration && DATE_PATTERN.test(entry.duration)) return true;
        if (entry.company && entry.company.length > 1 && !isFeedPostText(entry.company)) return true;
        // Title-only only if it does not look like a feed fragment.
        return entry.title.length >= 3 && entry.title.length < 120 && !/^•/.test(entry.title);
      };

      const isValidEducationEntry = (entry) => {
        if (!entry?.school || entry.school.length < 2) return false;
        if (isFeedPostText(entry.school)) return false;
        if (/^(Education|Show all|About|Experience|Skills)$/i.test(entry.school)) return false;
        // School name alone is enough — many student profiles omit dates/degree in the card.
        return true;
      };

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
        /^(Message|Connect|Follow|More|Verified)$/i.test(line) ||
        /^Followed by /i.test(line);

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

      const findDurationLineIndex = (lines) =>
        lines.findIndex(
          (line) => DATE_PATTERN.test(line) || (/\d+\s*(yr|yrs|mo|mos)/i.test(line) && line.includes('·'))
        );

      const getTopLevelListItems = (section) => {
        if (!section) return [];
        const all = Array.from(section.querySelectorAll('li'));
        const top = all.filter((li) => !all.some((other) => other !== li && other.contains(li)));
        if (top.length) return top;

        // SDUI often uses nested divs instead of <li>. Take direct content blocks under the section.
        const blocks = Array.from(
          section.querySelectorAll(
            ':scope > ul > li, :scope > div > ul > li, :scope > div > div, [componentkey*="entity" i], [data-view-name*="profile-component-entity" i]'
          )
        ).filter((el) => {
          const text = (el.innerText || '').trim();
          if (!text || text.length < 3) return false;
          // Skip the heading-only node.
          if (/^(Experience|Education|Skills|About)\s*\d*$/i.test(text)) return false;
          return true;
        });

        // De-dupe nested matches: keep outermost only.
        const outer = blocks.filter((el) => !blocks.some((other) => other !== el && other.contains(el)));
        // Cap to avoid Activity dumps that slipped into the section.
        return outer.slice(0, 40);
      };

      const parseSectionEntries = (section, heading, parser, validator) => {
        const results = [];
        const pushParsed = (raw) => {
          const parsed = safe(() => parser(raw), null);
          if (parsed && (!validator || validator(parsed))) results.push(parsed);
        };

        if (section) {
          const items = getTopLevelListItems(section);
          for (const el of items) {
            pushParsed(el.innerText?.trim());
          }
          if (results.length) return results;

          const body = (section.innerText || '')
            .trim()
            .replace(new RegExp(`^${heading}\\s*\\d*\\s*`), '')
            .replace(/\s*Show all.*$/i, '')
            .trim();
          for (const block of body.split(/\n{2,}/)) {
            pushParsed(block.trim());
          }
          if (results.length) return results;
        }

        // Body-text fallback: heading on its own line (allows optional count: "Education 1").
        const bodyText = document.body?.innerText || '';
        const headingRe = new RegExp(`(?:^|\\n)${heading}\\s*\\d*\\s*(?=\\n|$)`);
        const match = bodyText.match(headingRe);
        if (!match) return [];

        const after = bodyText.slice(match.index + match[0].length).trim();
        const nextHeadings = [
          'About',
          'Experience',
          'Education',
          'Skills',
          'Licenses',
          'Languages',
          'Interests',
          'Recommendations',
          'Activity',
          'Featured',
          'Projects',
          'Volunteering',
        ];
        let end = after.length;
        for (const next of nextHeadings) {
          if (next === heading) continue;
          const idx = after.search(new RegExp(`\\n${next}\\s*\\d*\\s*(\\n|$)`));
          if (idx > 0 && idx < end) end = idx;
        }

        for (const block of after.slice(0, end).split(/\n{2,}/)) {
          const trimmed = block.trim();
          if (trimmed.length <= 2 || /^Show (all|more)/i.test(trimmed)) continue;
          pushParsed(trimmed);
        }
        return results;
      };

      // --- Top card first (name must come from profile card, not random page headings) ---
      const topCard =
        document.querySelector('[id*="topcard" i], [componentkey*="topcard" i]') ||
        main.querySelector('section');

      const nameEl =
        topCard?.querySelector('h1, h2') ||
        Array.from(main.querySelectorAll('h1, h2')).find((el) => el.innerText?.trim()) ||
        null;
      const name = nameEl?.innerText?.trim() || null;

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
      let about = aboutSection
        ? aboutSection.innerText.replace(/^About\s*/i, '').replace(/\s*Show (all|more).*$/i, '').trim() || null
        : null;
      if (!about) {
        const bodyText = document.body?.innerText || '';
        const match = bodyText.match(/(?:^|\n)About\s*(?=\n|$)/);
        if (match) {
          const after = bodyText.slice(match.index + match[0].length).trim();
          const end = after.search(
            /\n(Experience|Education|Skills|Activity|Featured|Licenses|Languages|Interests|Recommendations)\s*\d*\s*(\n|$)/
          );
          const block = (end > 0 ? after.slice(0, end) : after.slice(0, 2000)).trim();
          if (block && block.length > 10 && !/^Show (all|more)/i.test(block)) about = block;
        }
      }

      const experienceSection = findSection('Experience');
      const educationSection = findSection('Education');
      const skillsSection = findSection('Skills');

      const experience = parseSectionEntries(
        experienceSection,
        'Experience',
        parseExperienceItem,
        isValidExperienceEntry
      );
      const education = parseSectionEntries(
        educationSection,
        'Education',
        parseEducationItem,
        isValidEducationEntry
      );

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
        const start = bodyText.search(/(?:^|\n)Skills\s*\d*\s*(?=\n|$)/);
        if (start !== -1) {
          const after = bodyText.slice(start).replace(/^Skills\s*\d*\s*/, '');
          const end = after.search(/\n(Interests|Recommendations|Languages|Experience|Education|About|Activity|Featured)\s*\d*\s*(\n|$)/i);
          const block = end > 0 ? after.slice(0, end) : after.slice(0, 2000);
          block.split('\n').forEach((line) => {
            const text = line.trim();
            if (text && text.length >= 2 && text.length < 60 && !/^Show all|Endorse/i.test(text)) {
              skills.push(text);
            }
          });
        }
      }

      const bodyText = document.body?.innerText || '';
      const sectionPresence = {
        about: Boolean(aboutSection || /(?:^|\n)About\s*(?=\n|$)/.test(bodyText)),
        experience: Boolean(experienceSection || /(?:^|\n)Experience\s*\d*\s*(?=\n|$)/.test(bodyText)),
        education: Boolean(educationSection || /(?:^|\n)Education\s*\d*\s*(?=\n|$)/.test(bodyText)),
        skills: Boolean(skillsSection || /(?:^|\n)Skills\s*\d*\s*(?=\n|$)/.test(bodyText)),
      };

      const profileImg =
        topCard?.querySelector('img[src*="profile-displayphoto"]')?.src ||
        (name
          ? Array.from(document.querySelectorAll('img[src*="profile-displayphoto"]')).find((img) => {
              const alt = (img.alt || '').trim();
              return alt && name.includes(alt.split(',')[0].trim());
            })?.src
          : null) ||
        document.querySelector('meta[property="og:image"]')?.content ||
        null;

      const backgroundImg =
        topCard?.querySelector('img[src*="profile-displaybackgroundimage"]')?.src ||
        topCard?.parentElement?.querySelector('img[src*="profile-displaybackgroundimage"]')?.src ||
        null;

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
        _sectionPresence: sectionPresence,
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

  // If core sections are still empty, try LinkedIn's dedicated details pages.
  if (
    profile?.name &&
    (!profile.experience?.length || !profile.education?.length || !profile.skills?.length) &&
    status !== 'checkpoint_required'
  ) {
    try {
      profile = await fillFromDetailsPages(page, profileUrl, profile, warnings);
    } catch (e) {
      warnings.push(`Details fallback error: ${e.message}`);
    }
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

  const presence = profile._sectionPresence || {};
  delete profile._sectionPresence;

  if (profile.name && !profile.experience.length && !profile.education.length) {
    if (presence.experience || presence.education) {
      warnings.push(
        'Experience/Education headings were visible but entries could not be parsed — LinkedIn DOM layout may have changed.'
      );
    } else {
      warnings.push(
        'Experience and education sections were empty — they may still be lazy-loading or hidden on this profile view.'
      );
    }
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
