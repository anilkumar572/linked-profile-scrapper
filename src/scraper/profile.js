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
      if (page.isClosed()) throw lastError || new Error('page closed');
      await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
      return arg !== undefined ? await page.evaluate(fn, arg) : await page.evaluate(fn);
    } catch (e) {
      lastError = e;
      const msg = e.message || '';
      const recoverable =
        /Execution context was destroyed|navigation|Target crashed|Target closed|Session closed/i.test(msg);
      if (!recoverable || attempt === retries - 1) {
        throw e;
      }
      await page.waitForTimeout(800 * (attempt + 1));
    }
  }
  throw lastError;
}

/** Tiny top-card extract — used after a renderer crash when the full DOM walk is too heavy. */
async function extractTopCardLight(page) {
  return safeEvaluate(page, () => {
    const main = document.querySelector('main') || document.body;
    const h1 = main.querySelector('h1');
    const name = (h1?.innerText || '').trim().split('\n')[0] || null;

    let headline = null;
    if (h1) {
      let n = h1.parentElement;
      for (let i = 0; i < 6 && n; i++) {
        const texts = Array.from(n.querySelectorAll('div, span'))
          .map((el) => (el.innerText || '').trim())
          .filter((t) => t && t !== name && t.length > 3 && t.length < 180 && !/\n/.test(t));
        const hit = texts.find(
          (t) =>
            !/^(Connect|Message|Follow|Pending|More|·)/i.test(t) &&
            !/connections|followers|Contact info/i.test(t)
        );
        if (hit) {
          headline = hit;
          break;
        }
        n = n.parentElement;
      }
    }

    const bodyText = (main.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
    let location = null;
    for (const line of bodyText.slice(0, 40)) {
      if (
        /,\s*[A-Z][a-z]+/.test(line) &&
        line.length < 80 &&
        !/University|College|School|Engineer|Developer/i.test(line) &&
        !/connections|followers/i.test(line)
      ) {
        location = line;
        break;
      }
    }

    const imgs = Array.from(main.querySelectorAll('img'));
    let profileImg = null;
    let backgroundImg = null;
    for (const img of imgs) {
      const src = img.currentSrc || img.src || '';
      if (!src || src.startsWith('data:')) continue;
      if (/profile-displayphoto|shrink_\d+_/i.test(src) && !profileImg) profileImg = src;
      if (/profile-displaybackground|profile-background/i.test(src) && !backgroundImg) backgroundImg = src;
    }

    return {
      name: name && !/^Join LinkedIn$/i.test(name) ? name : null,
      headline,
      location,
      about: null,
      experience: [],
      education: [],
      skills: [],
      certifications: [],
      languages: [],
      images: { profile: profileImg, background: backgroundImg },
      profileUrl: location.href.split('?')[0],
      _sectionPresence: {},
    };
  }, undefined, 2);
}

/** Extract linkedin.com/in/<slug> for comparing requested vs loaded profile. */
function extractProfileSlug(url) {
  const match = (url || '').match(/linkedin\.com\/in\/([^/?#]+)/i);
  return match ? match[1].toLowerCase().replace(/\/$/, '') : null;
}

/** Build profile details URL: /in/slug/details/experience/ */
function detailsUrl(profileUrl, section) {
  const base = (profileUrl || '').split('?')[0].replace(/\/$/, '');
  // LinkedIn uses slightly different path names for some sections.
  const map = {
    certifications: 'certifications',
    languages: 'languages',
    experience: 'experience',
    education: 'education',
    skills: 'skills',
  };
  return `${base}/details/${map[section] || section}/`;
}

/**
 * Fetch structured experience/education from LinkedIn details pages.
 * Prefer these over flaky main-profile section scraping for complete data.
 */
async function fillMissingFromDetails(page, profileUrl, profile, warnings, { deadline = 0, maxJobs = 5 } = {}) {
  // Prefer details for experience/education; skip other sections when main page already filled them
  // (each LinkedIn navigation spikes RAM on Heroku Basic).
  const jobs = ['experience', 'education', 'skills', 'certifications', 'languages'].filter((kind) => {
    if (kind === 'experience' || kind === 'education') return true;
    if (kind === 'skills') return !(profile.skills || []).length;
    if (kind === 'certifications') return !(profile.certifications || []).length;
    if (kind === 'languages') return !(profile.languages || []).length;
    return true;
  });
  if (!jobs.length) return profile;

  // Details pages: drop images/CSS to keep Chromium under the 512MB dyno quota.
  await page.unroute('**/*').catch(() => {});
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (type === 'image' || type === 'media' || type === 'font' || type === 'stylesheet') {
      return route.abort();
    }
    return route.continue();
  });

  for (const kind of jobs.slice(0, maxJobs)) {
    if (deadline && Date.now() > deadline - 5000) {
      warnings.push(`Skipped /details/${kind}/ to stay under time limit.`);
      break;
    }

    try {
      await page.goto(detailsUrl(profileUrl, kind), {
        waitUntil: 'domcontentloaded',
        timeout: 10000,
      });
      await page.waitForTimeout(400);
      if (/\/checkpoint\/|\/authwall|\/login/.test(page.url())) {
        warnings.push(`Stopped details fallback at auth wall while loading ${kind}.`);
        break;
      }

      // Details pages also show the member name in h1 — recover if main extract crashed.
      if (!profile.name) {
        try {
          const n = await safeEvaluate(page, () => {
            const h1 = (document.querySelector('main h1, h1')?.innerText || '').trim().split('\n')[0];
            return h1 && !/^Join LinkedIn$/i.test(h1) ? h1 : null;
          });
          if (n) profile.name = n;
        } catch (_) {}
      }

      const items = await safeEvaluate(page, (sectionKind) => {
        const DATE_PATTERN =
          /(\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.*\d{4}|\d{4}\s*[-–—]\s*(\d{4}|Present))/i;

        const isUiChrome = (t) =>
          /^(Message|Connect|Follow|More|Pending|Show all|Education|Experience|Skills|About)$/i.test(t) ||
          /^More profiles for you$/i.test(t) ||
          /^·\s*\d+(st|nd|rd|th)$/i.test(t) ||
          /^Grade:\s*/i.test(t);

        // LinkedIn empty-section placeholders (not real jobs/schools).
        const isEmptyState = (t) =>
          /nothing to see for now|adds will appear here|hasn'?t added (any )?(experience|education|skills)|no (experience|education|skills) (to show|yet)|get started by adding|when they add|will show up here/i.test(
            t || ''
          );

        const isDateOnly = (t) => DATE_PATTERN.test(t) && t.length < 40;
        const isDegreeLine = (t) => {
          if (/high school|secondary school/i.test(t) && !/\b(Bachelor|Master|B\.?Tech|M\.?Tech|Diploma|Grade)\b/i.test(t)) {
            return false;
          }
          return /\b(Bachelor|Master|B\.?Tech|M\.?Tech|B\.?Sc|M\.?Sc|MBA|BBA|Ph\.?D|Diploma|Secondary Education)\b/i.test(
            t
          );
        };
        const looksLikePersonCard = (t) =>
          /\|/.test(t) &&
          /\b(Engineer|Developer|Intern|Student|Manager|Analyst|Designer)\b/i.test(t) &&
          !/\b(University|College|School|Institute)\b/i.test(t);

        const isJunkLine = (t) =>
          !t ||
          t.length < 2 ||
          isUiChrome(t) ||
          isEmptyState(t) ||
          looksLikePersonCard(t) ||
          /Talent Solutions|Community Guidelines|Select language|reposted this/i.test(t);

        const looksLikeSchoolName = (t) => {
          if (isJunkLine(t) || isDateOnly(t) || isDegreeLine(t)) return false;
          if (/^(Present|Full-time|Part-time|Remote|On-site|Hybrid)$/i.test(t)) return false;
          if (/^[·•]/.test(t)) return false;
          if (
            /university|college|school|institute|academy|vidyalaya|polytechnic|rgukt|iit|nit/i.test(t)
          ) {
            return true;
          }
          return t.length >= 4 && t.length <= 120 && !/\|/.test(t) && !/^Software /i.test(t);
        };

        const allLis = Array.from(document.querySelectorAll('main li'));
        const topLis = allLis.filter((li) => !allLis.some((o) => o !== li && o.contains(li)));

        const blocks = [];
        for (const li of topLis) {
          const text = (li.innerText || '').trim();
          if (!text || text.length < 4) continue;
          if (/^More profiles for you/i.test(text)) break;
          if (isJunkLine(text.split('\n')[0]) && text.split('\n').length <= 2) continue;
          blocks.push(text);
        }

        if (!blocks.length) {
          const main = document.querySelector('main') || document.body;
          let body = (main.innerText || '').trim();
          const cut = body.search(/\nMore profiles for you\n/i);
          if (cut > 0) body = body.slice(0, cut);
          body = body.replace(
            /^(Experience|Education|Skills|Licenses & certifications|Certifications|Languages)\s*\d*\s*/i,
            ''
          );
          body.split(/\n{2,}/).forEach((b) => {
            const t = b.trim();
            if (t.length > 4 && !isJunkLine(t.split('\n')[0])) blocks.push(t);
          });
        }

        if (sectionKind === 'skills') {
          const skills = [];
          const noise = /^(Skills|Show all|Endorse|endorse|\d+)$/i;
          document
            .querySelectorAll('main a[href*="skill"], main span[aria-hidden="true"], main li')
            .forEach((el) => {
              const text = (el.innerText || '').trim().split('\n')[0];
              if (
                text &&
                text.length >= 2 &&
                text.length < 60 &&
                !noise.test(text) &&
                !isEmptyState(text) &&
                !isUiChrome(text) &&
                !looksLikePersonCard(text)
              ) {
                skills.push(text);
              }
            });
          return [...new Set(skills)].slice(0, 50);
        }

        if (sectionKind === 'certifications') {
          const certs = [];
          for (const raw of blocks.slice(0, 20)) {
            if (isEmptyState(raw) || looksLikePersonCard(raw.split('\n')[0])) continue;
            const lines = raw
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !isUiChrome(l) && !isEmptyState(l));
            if (!lines.length) continue;
            const name = lines[0];
            if (!name || looksLikePersonCard(name)) continue;
            let issuer = null;
            let issued = null;
            for (const line of lines.slice(1)) {
              if (DATE_PATTERN.test(line) || /Issued|Expires/i.test(line)) {
                if (!issued) issued = line;
              } else if (!issuer) {
                issuer = line;
              }
            }
            certs.push({ name, issuer, issued });
          }
          return certs;
        }

        if (sectionKind === 'languages') {
          const langs = [];
          for (const raw of blocks.slice(0, 20)) {
            if (isEmptyState(raw) || looksLikePersonCard(raw.split('\n')[0])) continue;
            const lines = raw
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !isUiChrome(l) && !isEmptyState(l));
            if (!lines.length) continue;
            const name = lines[0];
            if (!name || looksLikePersonCard(name) || name.length > 40) continue;
            const proficiency = lines[1] && !DATE_PATTERN.test(lines[1]) ? lines[1] : null;
            langs.push({ name, proficiency });
          }
          // Also pull short labels from list items
          document.querySelectorAll('main li').forEach((el) => {
            const lines = (el.innerText || '')
              .trim()
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean);
            if (!lines.length || isEmptyState(lines[0]) || isUiChrome(lines[0])) return;
            if (lines[0].length > 40 || looksLikePersonCard(lines[0])) return;
            if (!langs.some((l) => l.name === lines[0])) {
              langs.push({
                name: lines[0],
                proficiency: lines[1] && lines[1].length < 60 ? lines[1] : null,
              });
            }
          });
          return langs.slice(0, 20);
        }

        const results = [];

        if (sectionKind === 'education') {
          // Prefer multi-line list items (school+degree+dates bundled).
          for (const raw of blocks.slice(0, 15)) {
            const lines = raw
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !/^Show (all|more)/i.test(l) && !isUiChrome(l));
            if (!lines.length) continue;
            if (lines.some(looksLikePersonCard) || /^More profiles/i.test(lines[0])) continue;

            let school = null;
            let degree = null;
            let duration = null;

            for (const line of lines) {
              if (isDateOnly(line) || DATE_PATTERN.test(line)) {
                if (!duration) duration = line.split('·')[0].trim();
                continue;
              }
              if (/^Grade:/i.test(line)) continue;
              if (!school && looksLikeSchoolName(line)) {
                school = line;
                continue;
              }
              if (school && !degree && (isDegreeLine(line) || (line.length < 100 && !isDateOnly(line)))) {
                degree = line;
                continue;
              }
            }

            if (!school || isDateOnly(school) || isUiChrome(school) || looksLikePersonCard(school)) {
              continue;
            }

            results.push({ school, degree, duration, description: null });
          }

          if (!results.length) {
            const lines = blocks
              .flatMap((b) => b.split('\n'))
              .map((l) => l.trim())
              .filter(Boolean);
            let current = null;
            for (const line of lines) {
              if (/^More profiles for you$/i.test(line)) break;
              if (isUiChrome(line) || looksLikePersonCard(line) || /^Grade:/i.test(line)) continue;

              if (looksLikeSchoolName(line) && !isDegreeLine(line) && !isDateOnly(line)) {
                if (current) results.push(current);
                current = { school: line, degree: null, duration: null, description: null };
                continue;
              }
              if (!current) continue;
              if (isDegreeLine(line) && !current.degree) {
                current.degree = line;
                continue;
              }
              if ((isDateOnly(line) || DATE_PATTERN.test(line)) && !current.duration) {
                current.duration = line.split('·')[0].trim();
                continue;
              }
            }
            if (current) results.push(current);
          }

          return results.filter(
            (e) =>
              e.school &&
              !isDateOnly(e.school) &&
              !isDegreeLine(e.school) &&
              !isUiChrome(e.school) &&
              !looksLikePersonCard(e.school)
          );
        }

        for (const raw of blocks.slice(0, 15)) {
          const lines = raw
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !/^Show (all|more)/i.test(l) && !isUiChrome(l));
          if (!lines.length || looksLikePersonCard(lines[0])) continue;
          if (/^More profiles/i.test(lines[0])) break;

          const durationIdx = lines.findIndex(
            (line) => DATE_PATTERN.test(line) || (/\d+\s*(yr|yrs|mo|mos)/i.test(line) && line.includes('·'))
          );
          const entry = {
            title: lines[0],
            company: null,
            duration: null,
            description: null,
          };
          if (lines.length > 1 && durationIdx !== 1) {
            const line = lines[1];
            entry.company = line.includes('·') ? line.split('·')[0].trim() : line;
          }
          if (durationIdx >= 0) entry.duration = lines[durationIdx].split('·')[0].trim();
          if (
            entry.title &&
            !isDateOnly(entry.title) &&
            !isUiChrome(entry.title) &&
            !isEmptyState(entry.title)
          ) {
            results.push(entry);
          }
        }
        return results.filter((e) => e.title && !isEmptyState(e.title) && !isEmptyState(e.company || ''));
      }, kind);

      if (kind === 'skills') {
        if (items?.length) {
          profile.skills = [...new Set([...(profile.skills || []), ...items])];
          warnings.push(`Filled skills from /details/skills/ (${items.length}).`);
        }
      } else if (kind === 'certifications') {
        if (items?.length) {
          profile.certifications = items;
          warnings.push(`Filled certifications (${items.length}).`);
        }
      } else if (kind === 'languages') {
        if (items?.length) {
          profile.languages = items;
          warnings.push(`Filled languages (${items.length}).`);
        }
      } else if (items?.length) {
        if (kind === 'experience') profile.experience = items;
        else profile.education = items;
        warnings.push(`Filled ${kind} from /details/${kind}/ (${items.length}).`);
      } else if (kind === 'experience') {
        profile.experience = [];
      } else if (kind === 'education' && !(profile.education || []).length) {
        profile.education = [];
      }
    } catch (e) {
      warnings.push(`Details ${kind} fallback failed: ${e.message}`);
    }

    // Drop the heavy document between navigations so RSS doesn't stack.
    try {
      await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 3000 });
    } catch (_) {}
  }

  return profile;
}

/** Ensure every required profile field is always present and typed consistently. */
function normalizeProfile(raw = {}, profileUrl = null) {
  const experience = Array.isArray(raw.experience) ? raw.experience : [];
  const education = Array.isArray(raw.education) ? raw.education : [];
  const skills = Array.isArray(raw.skills) ? [...new Set(raw.skills.filter(Boolean))] : [];
  const certifications = Array.isArray(raw.certifications) ? raw.certifications : [];
  const languages = Array.isArray(raw.languages) ? raw.languages : [];

  return {
    name: raw.name || null,
    headline: raw.headline || null,
    location: raw.location || null,
    about: raw.about || null,
    experience: experience.map((e) => ({
      title: e?.title || null,
      company: e?.company || null,
      duration: e?.duration || null,
      description: e?.description || null,
    })),
    education: education.map((e) => ({
      school: e?.school || null,
      degree: e?.degree || null,
      duration: e?.duration || null,
      description: e?.description || null,
    })),
    skills,
    certifications: certifications.map((c) =>
      typeof c === 'string'
        ? { name: c, issuer: null, issued: null }
        : {
            name: c?.name || null,
            issuer: c?.issuer || null,
            issued: c?.issued || null,
          }
    ),
    languages: languages.map((l) =>
      typeof l === 'string'
        ? { name: l, proficiency: null }
        : {
            name: l?.name || null,
            proficiency: l?.proficiency || null,
          }
    ),
    images: {
      profile: raw.images?.profile || null,
      background: raw.images?.background || null,
    },
    profileUrl: raw.profileUrl || profileUrl || null,
  };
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
      { timeout: 10000 }
    )
    .catch(() => {});
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(800);
}

async function scrollToLoadSections(page) {
  // Light scroll — Experience/Education come from /details/* pages for completeness.
  // Main page is mainly for top card (name, headline, location, about, photo).
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  // On Heroku Basic, skip extra scrolling — it inflates DOM and triggers renderer OOM.
  if (process.env.DYNO) {
    await page.waitForTimeout(500);
    return;
  }
  const viewport = page.viewportSize()?.height || 720;
  await safeEvaluate(page, (dy) => window.scrollBy(0, dy), viewport);
  await page.waitForTimeout(400);
  await safeEvaluate(page, (dy) => window.scrollBy(0, dy), viewport);
  await page.waitForTimeout(600);

  await safeEvaluate(page, () => {
    const h = Array.from(document.querySelectorAll('h2, h3')).find((el) =>
      /^About\b/i.test((el.innerText || '').trim())
    );
    if (h) {
      try {
        h.scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch (_) {}
    }
  });
  await page.waitForTimeout(400);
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
  const startedAt = Date.now();
  // Aim to finish under Heroku's ~30s router limit; leave headroom for queue + JSON response.
  const defaultBudget = process.env.DYNO ? '22000' : '27000';
  const deadline = startedAt + parseInt(process.env.SCRAPE_BUDGET_MS || defaultBudget, 10);
  // Basic dyno: fewer details navigations = stay under R14/R15 memory kill.
  const defaultMaxJobs = process.env.DYNO ? 3 : 5;
  const maxJobs = parseInt(process.env.DETAILS_MAX_JOBS || String(defaultMaxJobs), 10);

  const context = await getContext(browser);
  const page = await context.newPage();

  // Block heavy assets — cuts Chromium RSS on the 512MB Heroku dyno.
  // Keep CSS (LinkedIn SPA needs it) and profile photos; drop media/fonts/other images.
  await page.route('**/*', (route) => {
    const req = route.request();
    const type = req.resourceType();
    const url = req.url();
    if (type === 'media' || type === 'font') return route.abort();
    if (type === 'image') {
      if (/profile-displayphoto|profile-displaybackground|og:image/i.test(url)) return route.continue();
      return route.abort();
    }
    return route.continue();
  });

  let status = 'ok';
  const warnings = [];
  let finalUrl = profileUrl;

  try {
    const resp = await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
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
          // Penalize giant blobs (whole page / footer / Activity) and tiny heading-only nodes.
          const tooBig = text.length > 8000 ? -5000 : 0;
          const tooSmall = contentBeyondHeading < 20 ? -1000 : 0;
          const looksLikeFooter = /Talent Solutions|Community Guidelines|Select language|LinkedIn Corporation/i.test(
            text
          )
            ? -8000
            : 0;
          const score =
            liCount * 200 +
            Math.min(contentBeyondHeading, 4000) +
            lines.length * 10 +
            tooBig +
            tooSmall +
            looksLikeFooter;
          return { el, score, textLen: text.length };
        });

        scored.sort((a, b) => b.score - a.score);
        return scored[0].score < -4000 ? null : scored[0].el;
      };

      const isFooterJunk = (text) =>
        !text ||
        /Accessibility|Talent Solutions|Community Guidelines|LinkedIn Corporation|Select language|Help Center|Privacy & Terms|Ad Choices/i.test(
          text
        );

      const cleanAboutText = (raw) => {
        if (!raw) return null;
        let text = raw
          .replace(/^About\s*/i, '')
          .replace(/\s*Show (all|more).*$/i, '')
          .trim();
        const cut = text.search(
          /\n(Accessibility|Talent Solutions|Privacy & Terms|LinkedIn Corporation|Select language|Experience|Education|Skills|Activity|Featured)\b/i
        );
        if (cut > 0) text = text.slice(0, cut).trim();
        if (!text || text.length < 12 || isFooterJunk(text)) return null;
        if (text.length > 2500) text = text.slice(0, 2500).trim();
        return text;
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
        if (
          /nothing to see for now|adds will appear here|hasn'?t added|will show up here|get started by adding/i.test(
            entry.title
          )
        ) {
          return false;
        }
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
        if (isFooterJunk(entry.school)) return false;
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

      const looksLikeSchool = (line) =>
        /university|college|institute|school|\brgukt\b|\biit\b|\bnit\b|polytechnic|academy|vidyalaya|knowledge technologies/i.test(
          line || ''
        );

      const looksLikeLocation = (line) => {
        if (!line || line.length >= 100) return false;
        if (/@|https?:\/\//i.test(line)) return false;
        if (isNoiseLine(line)) return false;
        if (looksLikeSchool(line)) return false;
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
      let about = cleanAboutText(aboutSection?.innerText || '');
      if (!about) {
        const bodyText = document.body?.innerText || '';
        const match = bodyText.match(/(?:^|\n)About\s*(?=\n|$)/);
        if (match) {
          const after = bodyText.slice(match.index + match[0].length).trim();
          const end = after.search(
            /\n(Experience|Education|Skills|Activity|Featured|Licenses|Languages|Interests|Recommendations|Accessibility|Talent Solutions)\s*\d*\s*(\n|$)/
          );
          about = cleanAboutText(end > 0 ? after.slice(0, end) : after.slice(0, 1500));
        }
      }

      const experienceSection = findSection('Experience');
      const educationSection = findSection('Education');
      const skillsSection = findSection('Skills');

      let experience = parseSectionEntries(
        experienceSection,
        'Experience',
        parseExperienceItem,
        isValidExperienceEntry
      );
      let education = parseSectionEntries(
        educationSection,
        'Education',
        parseEducationItem,
        isValidEducationEntry
      );

      // Student profiles often put school only in the headline when Education is collapsed.
      if (!education.length && headline) {
        const studentAt = headline.match(/Student at\s+([^,·|]+)/i);
        if (studentAt) {
          education = [
            {
              school: studentAt[1].trim(),
              degree: /BBA|MBA|B\.?Tech|B\.?Sc|M\.?Sc|Bachelor|Master/i.test(headline)
                ? (headline.match(/\b(BBA|MBA|B\.?Tech|B\.?Sc|M\.?Sc|Bachelor[^,]*)/i) || [null, null])[1]
                : null,
              duration: null,
              description: null,
            },
          ];
        }
      }

      // University string wrongly captured as location → education.
      if (geoLocation && looksLikeSchool(geoLocation)) {
        if (!education.length) {
          education = [{ school: geoLocation, degree: null, duration: null, description: null }];
        }
        geoLocation = null;
      }

      const skills = [];
      if (skillsSection) {
        const noise = /^(Skills|Show all \d+|Show all|Endorse|endorse)$/i;
        skillsSection.querySelectorAll('span[aria-hidden="true"], li, a[href*="skill"]').forEach((el) => {
          const text = el.innerText?.trim().split('\n')[0];
          if (
            text &&
            text.length >= 2 &&
            text.length < 60 &&
            !noise.test(text) &&
            !isFooterJunk(text)
          ) {
            skills.push(text);
          }
        });
      }
      if (skills.length === 0) {
        const bodyTextForSkills = document.body?.innerText || '';
        const start = bodyTextForSkills.search(/(?:^|\n)Skills\s*\d*\s*(?=\n|$)/);
        if (start !== -1) {
          const after = bodyTextForSkills.slice(start).replace(/^[\s\S]*?Skills\s*\d*\s*/, '');
          const end = after.search(
            /\n(Interests|Recommendations|Languages|Experience|Education|About|Activity|Featured|Accessibility)\s*\d*\s*(\n|$)/i
          );
          const block = end > 0 ? after.slice(0, end) : after.slice(0, 1500);
          block.split('\n').forEach((line) => {
            const text = line.trim();
            if (
              text &&
              text.length >= 2 &&
              text.length < 60 &&
              !/^Show all|Endorse/i.test(text) &&
              !isFooterJunk(text)
            ) {
              skills.push(text);
            }
          });
        }
      }

      // Headline role fallback: "Software Engineer at EZFINANZ …"
      if (!experience.length && headline) {
        const roleAt = headline.match(/^(.+?)\s+at\s+(.+)$/i);
        if (roleAt && !/^student$/i.test(roleAt[1].trim())) {
          const title = roleAt[1].trim();
          const companyRest = roleAt[2].trim();
          const techRe =
            /\b(Frappe|ERP\s*Next|Python|JavaScript|TypeScript|Java|React|Node\.?js|Django|Flask|SQL|Golang|Kotlin|Swift|AWS|Azure|Docker)\b/gi;
          const techHits = companyRest.match(techRe) || [];
          const company = companyRest
            .replace(techRe, ' ')
            .replace(/[\/|,]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          experience = [
            {
              title,
              company: company || companyRest.split(/\s+/)[0],
              duration: null,
              description: null,
            },
          ];
          techHits.forEach((t) => {
            const cleaned = t.replace(/\s+/g, ' ').trim();
            if (cleaned && !skills.includes(cleaned)) skills.push(cleaned);
          });
        }
      }

      // Soft fallback from headline certifications / stack for sparse profiles.
      if (headline) {
        const fromHeadline = headline.match(
          /\b(MS[- ]?Office|Power BI|Excel|Python|Java|JavaScript|TypeScript|SQL|C[- ]?language|C\+\+|React|Node\.?js|Frappe|ERP\s*Next|Django|Flask|AWS|Docker)\b/gi
        );
        if (fromHeadline) {
          fromHeadline.forEach((s) => {
            const cleaned = s.replace(/\s+/g, ' ').trim();
            if (cleaned && !skills.includes(cleaned)) skills.push(cleaned);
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

    // Renderer OOM ("Target crashed"): reload once and take a light top-card + details pages.
    if (/Target crashed|Target closed|Session closed/i.test(e.message || '')) {
      try {
        warnings.push('Retrying with light extract after renderer crash…');
        await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await waitForProfileReady(page, profileUrl);
        finalUrl = page.url();
        profile = await extractTopCardLight(page);
      } catch (retryErr) {
        warnings.push(`Light extract retry failed: ${retryErr.message}`);
      }
    }
  }

  // Crawl details pages for full experience / education / skills / certifications / languages.
  // Also run when name is missing after a crash — details pages can still fill sections.
  if (status !== 'checkpoint_required' && (profile?.name || /\/in\//.test(profileUrl))) {
    try {
      profile = await fillMissingFromDetails(page, profileUrl, profile, warnings, {
        deadline,
        maxJobs,
      });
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
      requestedUrl: profileUrl,
      resolvedUrl: finalUrl,
      profile: normalizeProfile({}, profileUrl),
    };
  }

  const presence = profile._sectionPresence || {};
  delete profile._sectionPresence;

  profile = normalizeProfile(profile, profileUrl);

  const hasData = profile.name || profile.headline || profile.about;
  if (!hasData) warnings.push('Extraction returned mostly empty fields — selectors may need adjustment.');

  if (profile.name && !profile.experience.length && !profile.education.length) {
    if (presence.experience || presence.education) {
      warnings.push(
        'Experience/Education headings were visible but entries could not be parsed — LinkedIn DOM layout may have changed.'
      );
    } else {
      warnings.push(
        'No experience or education found on this profile (empty on LinkedIn or still loading).'
      );
    }
  }

  // Clear summary of what came back (helps clients see completeness).
  const filled = [];
  if (profile.name) filled.push('name');
  if (profile.headline) filled.push('headline');
  if (profile.location) filled.push('location');
  if (profile.about) filled.push('about');
  if (profile.experience.length) filled.push(`experience(${profile.experience.length})`);
  if (profile.education.length) filled.push(`education(${profile.education.length})`);
  if (profile.skills.length) filled.push(`skills(${profile.skills.length})`);
  if (profile.certifications.length) filled.push(`certifications(${profile.certifications.length})`);
  if (profile.languages.length) filled.push(`languages(${profile.languages.length})`);
  if (profile.images.profile) filled.push('images.profile');
  if (profile.images.background) filled.push('images.background');

  return {
    status: status === 'profile_redirected' ? 'partial_success' : hasData ? 'ok' : 'partial_success',
    warnings,
    filled,
    requestedUrl: profileUrl,
    resolvedUrl: profile.profileUrl || finalUrl,
    profile,
  };
}

module.exports = { scrapeProfile };
