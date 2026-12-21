# Reddit Reader

A static, browser-based explorer for publicly archived Reddit posts and comments.

## Run locally

ES modules require HTTP in most browsers:

```bash
npm run serve
# or: python3 -m http.server 8080
```

Open `http://127.0.0.1:4173` (or the port your static server prints). No build step or API key is required.

## Deploy with GitHub Pages

1. Ensure project files are at the **repository root** on the branch you deploy.
2. GitHub → **Settings → Pages**.
3. Source: **Deploy from a branch**.
4. Branch: **`main`**, folder: **`/ (root)`** → Save.
5. After a few minutes, open the URL GitHub shows under Pages (typically `https://<user>.github.io/Reddit-Reader/`).

The app is pure static HTML/CSS/JS (ES modules) and does not require a backend.

## Data source

Client queries Arctic Shift public archive endpoints:

- `https://arctic-shift.photon-reddit.com/api/posts/search?author=<username>&limit=100&sort=desc`
- `https://arctic-shift.photon-reddit.com/api/comments/search?author=<username>&limit=100&sort=desc`

### Pagination semantics

| Layer | What we know |
|-------|----------------|
| **Docs** | `before` / `after` filter by post time; results sorted by `created_utc`; limit 1–100 (or `auto`). No unique secondary cursor is documented. |
| **Live probes** | Controlled single-author requests with `before=<oldest created_utc>` returned the next page with **no ID overlap** and timestamps **strictly older** (exclusive-like behavior in those runs). |
| **App** | Uses oldest `created_utc` on the current page as the next `before` cursor. Stops on empty page, duplicate-only page, or non-advancing cursor. |
| **Mocks (e2e)** | `filterBefore()` applies exclusive `< before` for deterministic tests only. |

Timestamp-based pagination can skip items that share the same second at a page boundary. Deduplication prevents double display; it cannot recover records the API never returns. This app does **not** claim exhaustive archive retrieval.

The service may be unavailable, rate-limited, or incomplete. Private or never-archived content cannot appear. Not affiliated with Reddit.

## Features

- Username, `u/username`, `@username`, and Reddit profile URL input with strict validation
- Independent post and comment streams (separate cursors, exhaustion, errors, and retry)
- Deduplication, type tabs, text filter, sort, and load-older / retry control
- Safe rendering: archive fields are `textContent` only (no `innerHTML` of API data)
- Outbound “Open on Reddit” links only when a direct item/permalink can be built and passes an HTTPS Reddit host allowlist
- JSON and CSV export of the current filtered/sorted view (formula-injection guarded CSV)
- Explicit empty vs failure messaging
- Persistent dark/light mode (dark default; preference stored in localStorage)

## Development

### Requirements

- Node.js **≥ 20** (unit runner works on ≥18; Playwright requires ≥20)
- For browser tests: Chromium via Playwright

### Test commands

```bash
npm install
npx playwright install chromium   # once, for e2e

npm test              # unit tests (node:test)
npm run test:e2e      # Playwright Chromium e2e (mocked Arctic Shift)
npm run test:all      # unit then e2e
```

**CI** (`.github/workflows/tests.yml`): on push/PR to `main` and `workflow_dispatch`, runs **Unit tests** and **Browser e2e (Playwright)** on Node 24. E2e installs Playwright Chromium with system deps. API calls in e2e are **route-mocked**; live API is not hit in CI.

Unit coverage: username validation, link allowlisting, API response shapes, stream pagination (including overlapping timestamps), export/CSV safety, DOM-mock XSS path.

Browser coverage: search form, independent stream failures/retries, multi-page pagination with boundary timestamps, JSON/CSV downloads, malicious content in the real DOM, 429/invalid JSON/network errors.

### Project layout

```
Reddit-Reader/
├── index.html
├── styles.css
├── app.js                 # UI, fetch, streams, export
├── core.js                # Pure validation, streams, export builders
├── package.json
├── package-lock.json
├── playwright.config.js
├── README.md
├── LICENSE-NOTICE.txt
├── scripts/
│   └── static-server.mjs  # local static server for e2e / npm run serve
├── e2e/
│   ├── app.spec.js        # Playwright browser tests
│   └── helpers/
│       └── apiMock.js     # Arctic Shift route mocks
├── tests/
│   ├── core.test.js
│   └── pagination.test.js
└── .github/
    └── workflows/
        └── tests.yml
```

## Security notes

- Archive content is never inserted via `innerHTML` / `outerHTML` / `insertAdjacentHTML`.
- Usernames are validated before API use.
- Only HTTPS links to an explicit Reddit host allowlist become clickable.
- CSV cells that start with `=`, `+`, `-`, or `@` (including after leading whitespace/tabs) are prefixed so spreadsheets do not treat them as formulas.
- Errors are shown without stack traces; diagnostics go to the console.

## Limitations

- Profile URL input only accepts `/user/NAME` or `/u/NAME` (optional known profile tabs). Extra path segments are rejected rather than silently truncated.
- Arctic Shift has no guaranteed uptime; CORS and rate limits are provider-side.
- Browser `fetch` does not set a custom User-Agent.
- Timestamp cursors only; same-second collisions may drop edge records at page boundaries.
- GitHub Pages must be enabled in Settings for a public site URL to work.

## Deployment status note

As of the last check, **GitHub Pages was not enabled** for this repository (`https://syedumerhannan.github.io/Reddit-Reader/` returned 404). Enable it under **Settings → Pages** as described above.
