# Reddit Reader 2.0

A static, browser-based reader for publicly archived Reddit posts and comments. The 2.0 retrieval engine adds automatic pagination, dense-date-window recovery, retry/backoff, resumable local checkpoints, and archive-coverage diagnostics while retaining the minimalist interface.

## Run locally

Requires Node.js 20 or later for the included test/development commands. The application itself is static HTML/CSS/JavaScript and needs no build step or API key.

```bash
npm install
npm run serve
```

Open `http://127.0.0.1:4173` (or the address printed by the server).

## Retrieval workflow

1. Enter a Reddit username or profile URL and select **Search**. The app loads the first available page of posts and comments independently.
2. Select **Load full available history** to automatically page backwards through both streams. The button can pause/resume the scan; **Cancel scan** stops the current scan. Progress and page counts remain visible.
3. The app saves records and pagination checkpoints in browser IndexedDB. Searching for the same account in the same browser restores the saved records and cursors so the scan can resume.
4. Use **Check archive coverage** to compare retrieved records by month with Arctic Shift's monthly aggregation endpoint where its response format can be parsed.
5. Use **Export diagnostics** to export page counts, duplicate counts, cursor state, recovery attempts, provider-index counts, and any detected coverage differences. JSON/CSV exports still export the current filtered/sorted view, not only the currently rendered screen.

The result list renders in batches of 200 to keep the interface responsive for large profiles. Select **Show next…** to render more records already retrieved. Counts and exports use all records in memory, not just the visible batch.

## Retrieval implementation

### API requests

The client uses the Arctic Shift public endpoints:

- `/api/posts/search?author=<username>&limit=auto&sort=desc`
- `/api/comments/search?author=<username>&limit=auto&sort=desc`
- `/api/users/search?author=<username>&limit=1` for best-effort indexed profile totals
- `/api/posts/search/aggregate?aggregate=created_utc&frequency=month&author=<username>`
- `/api/comments/search/aggregate?aggregate=created_utc&frequency=month&author=<username>`

Only fields needed by the reader are requested. `limit=auto` lets Arctic Shift choose a response size based on server capacity (documented as 100–1,000 records). The code does not assume every response contains 1,000 rows.

### Pagination and date-window recovery

- Posts and comments maintain separate `before` timestamp cursors and independent stream state.
- Records are deduplicated using Reddit item IDs.
- An empty page marks a stream exhausted. A duplicate-only page is **not** treated as exhaustion if its timestamp advances.
- A non-advancing timestamp marks the stream as **stalled**, not complete.
- A response containing 100 or more rows is treated as potentially capacity-limited. The observed timestamp span is queried again using overlapping `after`/`before` windows; dense windows are recursively split and merged by ID.
- A narrow date-window recovery is also attempted at a stalled boundary. If a one-to-three-second leaf remains saturated, or the recursive request budget is reached, that limitation is recorded in diagnostics.
- When the provider repeatedly returns a non-advancing cursor, the app can skip one timestamp second to continue to older material. This improves forward progress but can miss other items sharing that exact second; the app records each such skip and does not call it a complete retrieval.

### Retries and request pacing

- HTTP 429 responses use `X-RateLimit-Reset`, `X-RateLimit-Reset-At`, or `Retry-After` when supplied.
- Transient network and HTTP 5xx errors use bounded exponential backoff with jitter.
- Requests have a 45-second timeout (60 seconds for monthly aggregation).
- Full-history retrieval waits between requests and uses a bounded page count as a safety stop.
- The app does not send a custom User-Agent from the browser.

### Checkpoints

IndexedDB stores records and stream metadata locally in the current browser profile. Data is not uploaded to a separate Reddit Reader server. Clearing browser site data can remove checkpoints. If IndexedDB is unavailable or quota is exhausted, the app continues in memory and warns that the session will not resume after the tab closes.

## Important limitations

- Reddit Reader reads Arctic Shift's archive, not Reddit's complete account database. Deleted, private, removed, or never-archived activity may be absent.
- Arctic Shift makes no uptime or performance guarantees. Query timeouts and rate limiting are provider-side possibilities.
- The search API documents timestamp filters but no unique continuation token or secondary sort key. Multiple records can share a timestamp. Recursive windows reduce dense-window truncation, but they cannot guarantee recovery when a single timestamp bucket exceeds the provider's maximum response size.
- The `/users/search` profile index is updated infrequently. Its post/comment totals and date metadata are useful comparison signals, not a definitive ground truth.
- Monthly aggregation is also provider-side and can time out for very active users. A successful comparison estimates archive-side gaps; it does not measure Reddit-wide completeness.
- A scan that reaches empty pages means the queried Arctic Shift result streams were exhausted at that point. It does **not** prove that every historical Reddit post or comment was archived.

For genuinely large-scale historical processing, Arctic Shift recommends using its monthly data dumps rather than making excessive API requests.

## Tests

```bash
npm test
npm run test:e2e
npm run test:all
```

Playwright setup (once):

```bash
npm install
npx playwright install chromium
```

Unit tests cover username validation, API response normalization, request construction, retry/backoff, recursive date-window partitioning, stream pagination, cursor stalls, deduplication, export safety, and aggregate parsing. Browser tests mock the Arctic Shift endpoints; they verify UI behaviour but do not certify live provider completeness.

## Project layout

```text
Reddit-Reader/
├── index.html
├── styles.css
├── app.js                 # UI, automatic scan, persistence, diagnostics
├── core.js                # pure validation, stream and export helpers
├── archive-client.js      # API requests, retries, window recovery, aggregates
├── storage.js             # IndexedDB checkpoints and records
├── package.json
├── package-lock.json
├── playwright.config.js
├── README.md
├── scripts/
│   └── static-server.mjs
├── e2e/
│   ├── app.spec.js
│   ├── theme.spec.js
│   └── helpers/apiMock.js
└── tests/
    ├── archive-client.test.js
    ├── core.test.js
    └── pagination.test.js
```

## Security

- API content is rendered with DOM text nodes (`textContent`), not injected HTML.
- Outbound URLs are validated against an HTTPS Reddit host allowlist.
- CSV exports guard formula-like cells.
- Browser storage contains only the data retrieved for the searched account and remains local to that browser profile.

Not affiliated with Reddit or Arctic Shift.

## Validation status for this package

- **Unit tests:** 80 passed, 0 failed (`npm test`).
- **Static checks:** JavaScript syntax checks passed; all 26 static DOM ID references in `app.js` resolve in `index.html`; the local server returned HTTP 200 for the HTML, CSS, and application modules.
- **Browser end-to-end tests:** included but not executed in the build environment because Playwright dependencies could not be installed there.
- **Live Arctic Shift benchmark:** not executed in the build environment because external DNS/network access to the provider was unavailable. Test against real profiles before treating retrieval completeness or performance as established.
