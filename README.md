# Reddit Reader 3.0.2

A minimalist Reddit archive reader with two retrieval modes: **Fast** for a quick recent sample and **Full** for the broader multi-route historical scan. Fast is selected by default. Both modes merge records by Reddit ID and save retrieved records locally.

A minimalist Reddit archive reader with two retrieval modes: **Fast** for a quick recent sample and **Full** for the broader multi-route historical scan. Fast is selected by default. Both modes merge records by Reddit ID and save retrieved records locally.

## What the full run does

1. **Profile discovery** — requests Arctic Shift's best-effort user index and discovers communities associated with the author.
2. **Temporal sharding** — divides the available history into independent UTC-year windows instead of relying on one moving `before` cursor.
3. **Bidirectional retrieval** — queries each window in ascending and descending order and reconciles the returned records by Reddit ID.
4. **Adaptive subdivision** — splits dense date windows into smaller overlapping windows. At the minimum time resolution, it attempts subreddit-scoped queries where communities are known and records unresolved dense windows in diagnostics.
5. **Subreddit fan-out** — uses the provider's interaction endpoint, including date-scoped discovery where a yearly count discrepancy or an unresolved query suggests a gap. Community fan-out is a supplement, not a proof of exhaustive community discovery.
6. **Supplementary historical source** — attempts PullPush's `/topic` and `/comment` routes for dates through 2025-05-20. This is best-effort and may fail because of provider availability, CORS, rate limits, or source coverage.
7. **Reconciliation and checkpoints** — merges duplicate IDs, keeps source/route provenance, and writes newly found or enriched records to IndexedDB.
8. **Coverage diagnostics** — requests yearly activity aggregates. If a whole-range aggregate fails or times out, it retries with year-bounded aggregate queries; the live API returns year-boundary timestamps in UTC that the parser normalizes to the corresponding calendar year.
9. **Diagnostics** — records yearly aggregate comparisons, request counts, source errors/warnings, discovered subreddits, and unresolved windows.

## Important limitations

- No archive provider is a complete record of all Reddit activity. Content that was not collected, was deleted before collection, or is no longer available cannot be recovered by this app.
- Provider indexes and aggregate counts may be stale, and the app treats them as diagnostics rather than ground truth.
- The API uses timestamp filters rather than a documented unique continuation token. Bidirectional queries and date sharding reduce dependence on one cursor but cannot guarantee recovery of a timestamp bucket that exceeds a provider's result cap.
- A scan that finishes without unresolved windows means the configured retrieval routes completed. It does **not** prove the account's complete Reddit history was recovered.
- PullPush is an optional historical source. If it cannot be reached from the browser, the Arctic Shift results are retained and the failure is shown in diagnostics.
- The browser does not automatically download Reddit-wide monthly dumps. Bulk dump extraction is a separate offline workflow described below.

## Run locally

Requirements: Node.js 20 or newer.

```bash
npm install
npm run serve
```

Open the local URL printed by the server (normally `http://127.0.0.1:4173`). ES modules require HTTP rather than opening `index.html` directly.

## Use

Enter a Reddit username or profile URL. Choose **Fast** or **Full** directly below the username field, then submit. **Fast** is selected by default and retrieves one newest page of up to 100 posts and one newest page of up to 100 comments from Arctic Shift. It deliberately skips profile discovery, subreddit fan-out, temporal sharding, yearly aggregate checks, and PullPush. **Full** runs the complete multi-route historical workflow described above. The submit button label updates to match the selected mode.

Filtering, sorting, record tabs, JSON/CSV export, and diagnostics export are available after retrieval. The optional **Import bulk results** control imports output from the offline dump extractor. Full-mode query windows and records are checkpointed in the same browser.

The app uses conservative request pacing. Do not repeatedly restart the same retrieval or open many copies of the app against the same provider.

## Bulk archive extraction (Google Colab or local Python)

Arctic Shift publishes monthly compressed Reddit dumps for large-scale processing. These files contain activity across Reddit and may be very large. Download only the months that you intend to process.

### Obtain source files

- User/subreddit download tool: https://arctic-shift.photon-reddit.com/download-tool
- Official monthly dump links: https://github.com/ArthurHeitmann/arctic_shift/blob/master/download_links.md
- Arctic Shift repository: https://github.com/ArthurHeitmann/arctic_shift

### Local command

Install the decoder:

```bash
python -m pip install zstandard
```

Run the extractor against a folder containing downloaded `.zst`, `.zst_blocks`, `.jsonl` or `.ndjson` files:

```bash
python tools/bulk_extract.py \
  --author CornBreadEarL84 \
  --kind auto \
  --input ./reddit-dumps \
  --output ./reddit-reader-CornBreadEarL84-bulk.json \
  --zip
```

`--kind auto` uses common `RS_`/`RS-` names for posts and `RC_`/`RC-` names for comments. If names do not identify the data type, use `--kind posts` or `--kind comments` for an individual file. Repeat `--input` to select multiple files. Optional `--after` and `--before` parameters accept epoch seconds or ISO dates.

The extractor streams Zstandard decompression and newline-delimited JSON parsing. It does not unpack full compressed dumps first. It retains matched records in memory and creates an importable JSON output. Very large profiles can still require substantial Colab RAM because the final output is held as one JSON document.

### Colab notebook

Open `bulk_extract_colab.ipynb` in Google Colab. It mounts Drive, installs `zstandard`, writes the exact bundled extractor, and runs it against `MyDrive/RedditReader/dumps`. Download the relevant dump files first and put them in that folder. The notebook is a convenience wrapper; it does not fetch monthly dumps automatically.

## Exports

- **JSON** includes source and route provenance.
- **CSV** includes a `sources` column.
- **Diagnostics** includes provider metadata, yearly aggregate comparisons, source errors, request counts, checkpoints, and unresolved windows.
- **Import bulk results** merges offline-extracted records using Reddit IDs.

## Tests

```bash
npm test
npm run test:e2e
npm run test:all
```

Unit tests use mocked API responses and validate request construction, source parsing, adaptive subdivision, bidirectional collection, source failure isolation, deduplication, checkpoint resume, rendering helpers, and exports. Browser tests also use mocked APIs; they do not establish live-provider completeness.

## Project structure

```text
Reddit-Reader/
├── index.html
├── styles.css
├── app.js
├── archive-client.js
├── retrieval-engine.js
├── core.js
├── storage.js
├── tools/bulk_extract.py
├── bulk_extract_colab.ipynb
├── tests/
└── e2e/
```

## 3.0.2 Fast-mode network compatibility fix

Fast mode now uses a dedicated transport matching the original working reader: a plain GET to the existing Arctic Shift posts/comments search endpoints, `author`, `limit=100`, and `sort=desc`, with only the `Accept: application/json` header. It does not add a `fields` projection, retry wrapper, nested timeout `AbortController`, or Full-mode network middleware. Network failures include the request endpoint to help distinguish provider/network/CORS failures from HTTP errors.
