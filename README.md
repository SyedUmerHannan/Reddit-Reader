# Reddit Reader 3.2.0

**Now one search:** enter a username and press Search. It pages back through both Arctic Shift and PullPush and merges the results. Use Import / restore to load a backup. The Fast/Full descriptions below are out of date.

A minimalist Reddit archive reader with two retrieval modes: **Fast** (selected by default) and **Full**. The app keeps records locally, tracks source provenance, supports supplementary archive routes, and can create restorable profile backups.

## Practical local archive tools (3.2.0)

The collapsed **Local archive** section adds a small set of working tools without changing the two retrieval modes:

- **Load local archive:** list profiles already saved in this browser's IndexedDB and reopen one without contacting an online provider.
- **Save snapshot:** create a dated, lightweight snapshot containing record IDs, timestamps and field fingerprints. Snapshots do not duplicate the full record text.
- **Compare snapshots:** compare the two most recent snapshots for newly observed records, changed fields, unchanged records and records no longer observed. A record missing from a later snapshot is not automatically classified as deleted.
- **Summary:** show record totals, date range, subreddit counts, source counts, monthly activity and content-conflict totals.
- **Export receipt:** write a JSON collection receipt with source outcomes, errors, unresolved windows, totals and limitations.

Successful Fast and Full runs save a snapshot when records were obtained; imports also create a snapshot. Full runs are snapshotted even when they mostly re-confirm already stored records. Failed Fast runs do not create a misleading new snapshot.

### Backup ZIP contents

Backups now include `receipt.json`, `snapshots.json` and `offline.html` in addition to the record JSONL, diagnostics and checksums. To use the offline reader, extract the ZIP, open `offline.html`, then select `posts.jsonl` and `comments.jsonl`. The reader uses no network requests.

### External imports

The import action accepts Reddit Reader backup ZIPs, JSON, JSONL/NDJSON and CSV files. JSON imports recognize common `posts`, `submissions`, `submitted`, `comments`, `userComments`, `records` and nested `data.posts` / `data.comments` shapes. CSV imports expect a header row with a `type` or `kind` column to distinguish posts from comments; common fields such as `id`, `author`, `subreddit`, `title`, `body`, `created_utc`, `score`, `permalink` and `url` are retained. Importing data never proves its original source; imported records are labelled as user-provided exports unless they already carry provenance.

### Scope and platform policy

No automatic browser extension that scrapes Reddit pages is included. Reddit's current [Responsible Builder Policy](https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy) requires explicit approval before accessing Reddit data through its services and prohibits unauthorized scraping. Use authorized exports or approved research/API access; do not treat a browser session as permission to bypass platform controls. Reddit for Researchers access is the appropriate official route for academic research.

## What the two modes do

- **Fast** requests one newest page of up to 100 posts and one newest page of up to 100 comments from Arctic Shift. If a stream fails or returns no rows, it tries PullPush as a best-effort historical fallback. PullPush shares Pushshift-derived lineage with Arctic Shift, so this is service redundancy, not independent corroboration.
- **Full** discovers provider metadata and active subreddits, performs independent UTC time-window retrieval in ascending and descending order, subdivides dense windows, reconciles records by Reddit ID, checkpoints completed query shards, and attempts a supplementary PullPush historical scan where applicable. PullPush paging uses its documented inclusive-boundary `exclude_ids` method to continue across multiple records sharing a timestamp, with a per-shard safety cap and subdivision for unresolved dense ranges.

Both modes preserve existing local records if a provider fails. The app never interprets a network error as an empty archive.

## Source model and independence

The app intentionally distinguishes data sources from independent data lineages:

| Source | Use | Independent lineage? |
|---|---|---|
| Arctic Shift API | Main structured historical search | No; Pushshift-derived archive family |
| Arctic Shift monthly dumps | Bulk/offline recovery | No; same archive family |
| PullPush API | Supplementary historical fallback | No; overlapping Pushshift-derived archive lineage |
| Hugging Face `open-index/arctic` Parquet | Query selected months without the Arctic Shift API | No; repackaged Arctic Shift/Pushshift data; work-in-progress monthly coverage |
| Reddit Data API | Optional ID-status verification of currently accessible objects | Yes; Reddit primary source, requires explicit approval/OAuth |
| Internet Archive Wayback Machine | Optional check for archived permalink snapshots | Yes; web-capture source, but snapshot presence does not prove exact record text |

**Do not count Arctic Shift + PullPush + Hugging Face as three independent confirmations.** They are different access routes to overlapping Pushshift-derived material. The source catalog in diagnostics records this lineage explicitly.

## Local archive and backup

Retrieved and imported records are stored in IndexedDB under the current site origin, along with provenance, verification metadata, and retrieval checkpoints. The app requests persistent browser storage where supported; the browser may deny the request or later clear data under storage pressure. IndexedDB is not a cloud backup.

For durable backups:

1. Open Reddit Reader over HTTPS (for example, GitHub Pages) or `localhost` in Edge/Chrome.
2. Click **Set backup folder** and select a local folder. A Google Drive for desktop or OneDrive-synced folder can be selected if it appears as a normal local folder.
3. Grant write access. After successful retrievals and imports, the app writes `latest` and dated ZIP backups to that folder.
4. Use **Backup ZIP** for a manual download at any time.

The folder backup uses the browser File System Access API. It does not authenticate to Google Drive or upload through a Google API; synchronization is performed by the desktop sync client. For browsers without directory access, download Backup ZIP manually.

Backup ZIPs contain `manifest.json`, `profile.json`, `posts.jsonl`, `comments.jsonl`, `diagnostics.json`, `receipt.json`, `snapshots.json`, `offline.html`, and checksums. The app verifies ZIP entry CRCs and SHA-256 checksums when supported. It can restore its own STORE-method backups and standard DEFLATE ZIPs from the Python extractors. Keep an additional copy outside the browser profile.

## Automatic fallback behaviour

### Fast

1. Request posts and comments from Arctic Shift.
2. If a stream fails or returns an empty response, query the corresponding PullPush endpoint.
3. Preserve older local records even if both online sources fail.
4. Save newly acquired records and source provenance locally.

### Full

1. Check Arctic Shift user index and post/comment endpoints.
2. If Arctic Shift is unreachable, skip its expensive scans rather than repeatedly issuing doomed requests.
3. Attempt PullPush historical queries where the configured historical range applies.
4. Preserve any records retrieved from either source and report failed routes in diagnostics.
5. For broader recovery, import a bulk extraction created from Arctic Shift dumps or the Hugging Face Parquet mirror.

The browser does not automatically download Reddit-wide multi-terabyte dumps. Bulk fallback is an explicit offline/Colab workflow because those files are too large and source-month coverage needs inspection.

## Run locally

Requirements: Node.js 20 or newer.

```bash
npm install
npm run serve
```

Open the local URL printed by the server (normally `http://127.0.0.1:4173`). ES modules require HTTP; do not open `index.html` directly from the filesystem.

## Arctic Shift monthly dump extraction

Arctic Shift publishes monthly `.zst` / `.zst_blocks` Reddit-wide files and a user/subreddit download tool. Download only the months/files you need; individual global monthly files can be very large.

- [Arctic Shift user download tool](https://arctic-shift.photon-reddit.com/download-tool)
- [Arctic Shift download links](https://github.com/ArthurHeitmann/arctic_shift/blob/master/download_links.md)
- [Arctic Shift repository](https://github.com/ArthurHeitmann/arctic_shift)

Install the decoder:

```bash
python -m pip install zstandard
```

Extract selected dump files:

```bash
python tools/bulk_extract.py \
  --author CornBreadEarL84 \
  --kind auto \
  --input ./reddit-dumps \
  --output ./reddit-reader-CornBreadEarL84-bulk.json \
  --zip
```

The JSON and ZIP outputs are both importable. The ZIP contains a Reddit Reader backup manifest and `posts.jsonl` / `comments.jsonl`, not just the extraction script's raw log. It is DEFLATE-compressed and the app's restore reader supports it.

`--kind auto` uses common `RS_`/`RS-` names for submissions and `RC_`/`RC-` names for comments. If a filename is ambiguous, use `--kind posts` or `--kind comments`. Repeat `--input` for multiple files. `--after` and `--before` accept epoch seconds or ISO dates. The extractor streams Zstandard decompression and newline-delimited JSON parsing, although matched records are retained in memory to construct the final profile archive.

### Google Colab notebook

Open `bulk_extract_colab.ipynb` in Google Colab. It mounts Drive, installs `zstandard`, writes the exact bundled extractor, and creates a JSON export plus a restorable ZIP. Download the monthly files first and place them in `MyDrive/RedditReader/dumps`; the notebook does not download Reddit-wide archives automatically.

## Hugging Face Parquet mirror extraction

The public [Arctic Shift Parquet mirror](https://huggingface.co/datasets/Dk587/arctic) provides selected monthly comment/submission Parquet shards. Its dataset card identifies the material as converted Arctic Shift/Pushshift dumps and reports incomplete month/type processing. It is therefore a useful alternative hosting route, **not an independent archive and not a complete mirror**. The extractor explicitly reports missing month/type pairs rather than interpreting them as zero activity.

Install dependencies:

```bash
python -m pip install duckdb huggingface_hub
```

Extract only selected months (repeat `--month`):

```bash
python tools/hf_parquet_extract.py \
  --author CornBreadEarL84 \
  --month 2016-06 --month 2016-07 --month 2020-03 \
  --kind both \
  --output ./reddit-reader-CornBreadEarL84-hf.zip
```

Or select a date interval:

```bash
python tools/hf_parquet_extract.py \
  --author CornBreadEarL84 --after 2016-01 --before 2018-01 \
  --kind both --output ./reddit-reader-CornBreadEarL84-hf.zip
```

The default dataset ID is `open-index/arctic`, as used by the dataset documentation. A Hugging Face token can be supplied in `HF_TOKEN` when needed. The tool downloads only requested month/type shards, filters by exact username in DuckDB, fetches result rows in bounded batches, and writes an importable ZIP with per-month coverage status. Review `coverage` in its manifest before assuming a time range is complete. The bundled `hf_parquet_extract_colab.ipynb` provides the same workflow from Google Colab and writes directly to Drive.

## Independent verification tools

These tools are optional command-line workflows. They create verification JSON files that can be imported through **Import bulk results** after the profile is loaded. They store ID/status or URL snapshot metadata, not a second copy of Reddit content.

### Internet Archive / Wayback URL snapshot check

```bash
python -m pip install requests
python tools/verify_wayback.py \
  --input reddit-reader-CornBreadEarL84-latest.zip \
  --output wayback-verification.json \
  --limit 100
```

Use `--limit 0` to check all records. A result of `archived` means the permalink has at least one indexed CDX snapshot. It does **not** prove that the snapshot text exactly matches the archived record or that the record remains available on Reddit. A lack of a CDX capture is not proof that the Reddit item never existed.

### Reddit official Data API ID-status check

This is deliberately opt-in. Current Reddit policy requires explicit approval before accessing Reddit data through its services; an OAuth token alone is not a substitute for approval. Use only an approved application, truthful User-Agent, the access details Reddit issued, and the applicable retention/removal rules. Do not use this script without that approval.

If approved, install `requests`, set your token and User-Agent in the local environment, and run:

```bash
python -m pip install requests
export REDDIT_ACCESS_TOKEN='YOUR_APPROVED_OAUTH_TOKEN'
export REDDIT_USER_AGENT='script:reddit-reader-verifier:v1.0 (by /u/YOUR_ACCOUNT)'
python tools/verify_reddit_api.py \
  --input reddit-reader-CornBreadEarL84-latest.zip \
  --output reddit-api-verification.json
```

The script queries `/api/info` for known IDs and records only `present-now`, `present-but-removed-or-deleted`, `not-returned`, or `verification-error` status metadata. `not-returned` is not proof of deletion. It intentionally does not retain text returned by Reddit. Follow Reddit's current [Responsible Builder Policy](https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy), [Data API Terms](https://redditinc.com/policies/data-api-terms), and [Data API removal guidance](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki).

## Exports and imports

- **JSON / CSV** export the current filtered/sorted view.
- **Diagnostics JSON** includes source health, source lineage, provider index estimates, year aggregates, checkpoints, storage estimate and unresolved windows.
- **Backup ZIP** exports all currently loaded records for the profile, with provenance and checksums.
- **Import bulk results** accepts JSON, JSONL/NDJSON, CSV, or Reddit Reader backup ZIPs, including compatible exports from other Reddit collectors, Arctic Shift dump output and Hugging Face Parquet output. JSONL files are classified by filename (`comments` versus posts); CSV uses `type`/`kind` and common Reddit ID fields where available.
- **Verification JSON** from the Wayback or approved Reddit API script adds verification metadata to matching locally stored IDs.

## Important limitations

- No archive provider is a complete record of all Reddit activity. Content never captured by an archive cannot be recovered from that archive.
- Arctic Shift provider indexes and aggregate counts may be stale and are not ground truth.
- Arctic Shift uses timestamp filters rather than a documented unique continuation token. Bidirectional queries and date sharding reduce dependence on one cursor but cannot guarantee recovery of a timestamp bucket larger than the provider result cap.
- PullPush is a best-effort historical fallback with overlapping Pushshift-derived lineage. It is not independent confirmation and may be unavailable or incomplete. Its inclusive timestamp pagination uses `exclude_ids` for IDs already returned at the boundary; the implementation caps pages per shard and marks unresolved windows rather than claiming completeness. See the [PullPush API documentation](https://www.pullpush.io/) and [pagination guidance](https://forum.pullpush.io/?page=3).
- Hugging Face `open-index/arctic` is a partial repackaging of Arctic Shift/Pushshift dumps. Missing month/type pairs are unknown coverage, not zero user activity.
- Wayback verifies URL snapshot presence only. It does not establish exact record content.
- Reddit Data API access requires explicit Reddit approval and compliance with current policies. Do not put OAuth secrets in this static browser app.
- IndexedDB is local to this browser origin. Use Backup ZIP or configure a local synced backup folder; browser storage can be cleared or quota-limited.
- A successful configured scan means the selected routes completed, not that the user's complete Reddit history was recovered.

## Tests

```bash
npm test
npm run test:e2e
npm run test:all
python -m py_compile tools/*.py
```

Unit tests cover API URL construction, source health/error handling, chronological retrieval, adaptive subdivision, checkpoint resume, ID reconciliation, source lineage, ZIP creation/restore (including DEFLATE), and exports. E2E tests use mocked APIs and do not establish live-provider completeness.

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
├── backup.js
├── zip.js
├── source-catalog.js
├── archive-history.js
├── importers.js
├── offline-viewer.js
├── bulk_extract_colab.ipynb
├── hf_parquet_extract_colab.ipynb
├── tools/
│   ├── bulk_extract.py
│   ├── hf_parquet_extract.py
│   ├── verify_wayback.py
│   └── verify_reddit_api.py
├── tests/
└── e2e/
```
