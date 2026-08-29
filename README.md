# LinkedIn Profile API

<<<<<<< HEAD
A Node.js REST API that scrapes public LinkedIn profile pages using an authenticated browser session and returns structured JSON — **name, headline, location, about, experience, education, skills, certifications, languages, and profile images** when available.
=======
A Node.js REST API that scrapes public LinkedIn profile pages using an authenticated browser session and returns structured JSON — name, headline, location, about, experience, education, skills, and profile images.
>>>>>>> 56aa842bc3ee4a54eb72ea0daf227d0ff546a219

**Live demo:** [https://linkedinscrapper.anilkumardoppalapudi.tech](https://linkedinscrapper.anilkumardoppalapudi.tech)

---

## Stack

| Layer | Technology | Role |
|-------|------------|------|
| Runtime | Node.js 20+ | Server and scripts |
| HTTP API | Express 5 | REST endpoints, static demo UI |
| Browser automation | Playwright (Chromium) | Loads LinkedIn as a logged-in user |
| Session storage | PostgreSQL + `pg` | Persists Playwright cookies between runs |
| Deployment | Heroku + Docker | Playwright base image, Postgres add-on |
| Config | dotenv | Local environment variables |

---

## How it works

```mermaid
sequenceDiagram
    participant Client
    participant API as Express API
    participant Queue as Request Queue
    participant PW as Playwright
    participant DB as PostgreSQL
    participant LI as LinkedIn

    Client->>API: POST /profile { url }
    API->>DB: Load session cookies
    API->>Queue: Enqueue scrape job
    Queue->>PW: Launch Chromium (one at a time)
    PW->>LI: Open profile with saved session
    LI-->>PW: Profile HTML
    PW-->>API: Parsed JSON
    API->>DB: Refresh cookies
    API-->>Client: { status, profile }
```

1. You log in once via `login-once.js` (or `login-heroku.js`). Playwright cookies are saved to Postgres.
2. Each `/profile` request loads those cookies, opens the profile URL in headless Chromium, and extracts data from the DOM using section-heading heuristics (not fragile CSS class names).
3. A request queue ensures only one browser runs at a time — important on memory-limited Heroku dynos.
4. A background keep-alive pings LinkedIn `/feed/` every few hours to refresh cookies.

---

## API

### `POST /profile`

Scrape a LinkedIn profile.

**Request**

```json
{ "url": "https://www.linkedin.com/in/username/" }
```

**Success (`200`)**

```json
{
  "status": "ok",
  "warnings": [],
<<<<<<< HEAD
  "filled": [
    "name",
    "headline",
    "location",
    "about",
    "experience(2)",
    "education(1)",
    "skills(5)",
    "certifications(1)",
    "languages(2)",
    "images.profile"
  ],
  "requestedUrl": "https://www.linkedin.com/in/username/",
  "resolvedUrl": "https://www.linkedin.com/in/username/",
=======
>>>>>>> 56aa842bc3ee4a54eb72ea0daf227d0ff546a219
  "profile": {
    "name": "Jane Doe",
    "headline": "Software Engineer at Acme",
    "location": "San Francisco, California, United States",
    "about": "…",
    "experience": [
      { "title": "…", "company": "…", "duration": "Jan 2022 - Present", "description": "…" }
    ],
    "education": [
      { "school": "…", "degree": "…", "duration": "2014 - 2018", "description": null }
    ],
    "skills": ["JavaScript", "Node.js"],
<<<<<<< HEAD
    "certifications": [
      { "name": "AWS Cloud Practitioner", "issuer": "Amazon", "issued": "Issued Jan 2024" }
    ],
    "languages": [
      { "name": "English", "proficiency": "Full professional proficiency" }
    ],
    "images": { "profile": "https://…", "background": "https://…" },
    "profileUrl": "https://www.linkedin.com/in/username/"
=======
    "certifications": [],
    "languages": [],
    "images": { "profile": "https://…", "background": "https://…" }
>>>>>>> 56aa842bc3ee4a54eb72ea0daf227d0ff546a219
  }
}
```

**Other statuses**

| HTTP | `status` | Meaning |
|------|----------|---------|
| 503 | `checkpoint_required` | Session expired or LinkedIn auth wall — re-run login |
| 404 | `profile_not_found` | Profile URL returned 404 |
| 502 | `error` | Scrape failed |
| 400 | `invalid_request` | Missing or invalid URL |

Responses may include `"cached": true` if served from the in-memory cache (default TTL: 1 hour).

### `GET /health`

Lightweight health check (no browser launch).

```json
{
  "status": "ok",
  "sessionInDb": true,
  "sessionUpdatedAt": "2026-08-28T07:19:03.609Z",
  "cookieCount": 43
}
```

Add `?ping=1` to verify the session live against LinkedIn (launches browser — use sparingly).

---

## Project structure

```
linkedin-profile-api/
├── src/
│   ├── api/
│   │   └── server.js          # Express app, routes, keep-alive scheduler
│   ├── auth/
│   │   ├── browser.js         # Shared Playwright launch + context options
│   │   ├── session.js         # Load session, ping feed, persist cookies
│   │   └── session-store.js   # Postgres read/write for cookie JSON
│   ├── scraper/
│   │   ├── profile.js         # DOM extraction heuristics
│   │   └── mapper.js          # Voyager JSON mapper (legacy/fallback)
│   ├── queue/
│   │   └── queue.js           # Serializes Playwright jobs
│   ├── login-once.js          # Interactive login → save session locally
│   ├── login-heroku.js        # Login → save session to Heroku Postgres
│   ├── check-session.js       # Verify session in DB + optional profile test
│   ├── keepalive.js           # Manual session refresh script
│   └── test-local.js          # Local scrape test
├── public/
│   └── index.html             # Browser demo UI
├── Dockerfile                 # Playwright base image for Heroku
├── heroku.yml                 # Heroku Docker deploy config
└── .env.example               # Environment variable template
```

---

## Local setup

### Prerequisites

- Node.js 18+
- PostgreSQL (local or remote)
- Playwright browsers: `npx playwright install chromium`

### 1. Install dependencies

```bash
npm install
npx playwright install chromium
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
LINKEDIN_EMAIL=your@email.com
LINKEDIN_PASSWORD=yourpassword
DATABASE_URL=postgres://user:pass@localhost:5432/linkedin_api
PORT=3000
```

### 3. Save a LinkedIn session

```bash
node src/login-once.js
```

A browser window opens. Log in, solve any checkpoint, then press **ENTER** when you see your feed.

### 4. Run the API

```bash
node src/api/server.js
```

Open [http://localhost:3000](http://localhost:3000) for the demo UI.

### 5. Test a scrape

```bash
node src/test-local.js "https://www.linkedin.com/in/someone/"
node src/check-session.js
node src/keepalive.js
```

---

## Deploy to Heroku

### Prerequisites

- [Heroku CLI](https://devcenter.heroku.com/articles/heroku-cli)
- Heroku app with **Docker** deploy (`heroku.yml`) and **Heroku Postgres** add-on

### Deploy

```bash
heroku login
git push heroku main
```

Set config vars:

```bash
heroku config:set LINKEDIN_EMAIL=your@email.com
heroku config:set LINKEDIN_PASSWORD=yourpassword
heroku config:set SESSION_KEEPALIVE_MS=14400000
heroku config:set PUBLIC_URL=https://your-domain.com
```

`DATABASE_URL` is set automatically by the Postgres add-on.

### Save session to Heroku Postgres

From your Mac (headed browser):

```bash
HEROKU_APP=your-app-name node src/login-heroku.js
```

Verify:

```bash
curl https://your-domain.com/health
curl "https://your-domain.com/health?ping=1"
```

### Custom domain + HTTPS

```bash
heroku domains:add your-domain.com -a your-app-name
heroku certs:auto:enable -a your-app-name
```

Point a **CNAME** at the DNS target Heroku provides.

---

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DATABASE_URL` | Yes | — | Postgres connection string |
| `LINKEDIN_EMAIL` | For login | — | LinkedIn account email |
| `LINKEDIN_PASSWORD` | For login | — | LinkedIn account password |
| `PORT` | No | `3000` | HTTP port |
| `SESSION_KEEPALIVE_MS` | No | `21600000` (6h) | Feed ping interval |
| `CACHE_TTL_MS` | No | `3600000` (1h) | In-memory profile cache TTL |
| `PUBLIC_URL` | No | — | Public API base URL |
| `HEROKU_APP` | No | — | Heroku app name for `login-heroku.js` |
| `BROWSER_UA` | No | Linux Chrome 122 | User-agent for Playwright |
| `HEADED` | No | — | Set `1` for visible browser in local tests |

---

## Session management

LinkedIn sessions expire. This project extends their lifetime but cannot make them permanent.

| Action | Command |
|--------|---------|
| Login (local DB) | `node src/login-once.js` |
| Login (Heroku DB) | `HEROKU_APP=my-app node src/login-heroku.js` |
| Check session | `node src/check-session.js` |
| Manual keep-alive | `node src/keepalive.js` |
| Auto keep-alive | Built into server (every `SESSION_KEEPALIVE_MS`) |

**Important:** Local `.env` `DATABASE_URL` and Heroku Postgres are separate databases. After logging in locally, run `login-heroku.js` to seed the production session.

---

## Extraction approach

LinkedIn uses obfuscated, frequently changing CSS class names. The scraper avoids hard-coded selectors and instead:

- Finds **name** from the first `<h1>` / `<h2>` in `<main>`
- Finds **headline** and **location** by parsing top-card text lines (skips pronouns, follower counts)
- Finds **About / Experience / Education / Skills** by section headings
- Parses list items into structured objects (title, company, duration, description)
- Falls back to full-page text parsing when SDUI markup lacks `<section>` tags

---

## Memory on Heroku

Playwright + Chromium needs substantial RAM. The server:

- Runs one browser job at a time (queued)
- Closes Chromium after each job
- Uses Docker flags (`--disable-dev-shm-usage`, etc.)

If you see **R15 Memory quota exceeded**, upgrade to **Standard-1X** (512MB) or **Standard-2X** (1GB).

---

## Scripts reference

```bash
node src/api/server.js                              # Start API
node src/login-once.js                              # Login → local DB
HEROKU_APP=my-app node src/login-heroku.js          # Login → Heroku DB
node src/check-session.js                           # Session health check
node src/check-session.js "https://linkedin.com/in/x/"  # + test profile load
node src/test-local.js "https://linkedin.com/in/x/"     # Full scrape test
node src/keepalive.js                               # Refresh cookies manually
```

---

## License

ISC
