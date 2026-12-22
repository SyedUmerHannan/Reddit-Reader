#!/usr/bin/env python3
"""Check whether Reddit permalinks have Internet Archive CDX captures.

This verifies URL snapshot existence only. It does not prove that the snapshot
contains the exact record text or that the Reddit record is currently available.

Example:
  python tools/verify_wayback.py --input reddit-reader-user-backup.zip --output wayback-verification.json --limit 100
"""
from __future__ import annotations
import argparse
import json
import sys
import time
import zipfile
from pathlib import Path
from urllib.parse import urljoin

CDX_URL = "https://web.archive.org/cdx/search/cdx"


def load_records(path: Path):
    if path.suffix.lower() == ".zip":
        with zipfile.ZipFile(path) as archive:
            names = set(archive.namelist())
            if "manifest.json" not in names:
                raise ValueError("ZIP has no manifest.json; expected a Reddit Reader backup.")
            manifest = json.loads(archive.read("manifest.json"))
            posts = [json.loads(line) for line in archive.read("posts.jsonl").decode().splitlines() if line.strip()] if "posts.jsonl" in names else []
            comments = [json.loads(line) for line in archive.read("comments.jsonl").decode().splitlines() if line.strip()] if "comments.jsonl" in names else []
            return manifest.get("username"), [("post", row) for row in posts] + [("comment", row) for row in comments]
    payload = json.loads(path.read_text(encoding="utf-8"))
    posts = payload.get("posts", [])
    comments = payload.get("comments", [])
    if not posts and not comments:
        posts = [row for row in payload.get("records", []) if row.get("type", row.get("kind")) != "comment"]
        comments = [row for row in payload.get("records", []) if row.get("type", row.get("kind")) == "comment"]
    return payload.get("username"), [("post", row) for row in posts] + [("comment", row) for row in comments]


def permalink(kind: str, row: dict) -> str | None:
    value = row.get("permalink")
    if value:
        if str(value).startswith("http://") or str(value).startswith("https://"):
            return str(value)
        return urljoin("https://www.reddit.com", str(value))
    raw_id = str(row.get("id") or "").removeprefix("t1_").removeprefix("t3_")
    if kind == "post" and raw_id:
        return f"https://www.reddit.com/comments/{raw_id}/"
    if kind == "comment" and raw_id and row.get("link_id"):
        link_id = str(row["link_id"]).removeprefix("t3_")
        return f"https://www.reddit.com/comments/{link_id}/_/{raw_id}/"
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify URL capture metadata via Internet Archive CDX.")
    parser.add_argument("--input", required=True, help="Reddit Reader JSON export or Reddit Reader backup ZIP.")
    parser.add_argument("--output", required=True, help="Verification JSON output path.")
    parser.add_argument("--limit", type=int, default=100, help="Maximum records to check (default 100; use 0 for all).")
    parser.add_argument("--delay", type=float, default=1.5, help="Seconds between CDX requests (default 1.5).")
    parser.add_argument("--timeout", type=float, default=30)
    parser.add_argument("--user-agent", default="RedditReader-WaybackVerifier/1.0 (research utility)")
    args = parser.parse_args()
    if args.limit < 0 or args.delay < 0:
        parser.error("--limit and --delay cannot be negative.")
    try:
        import requests
    except ImportError as exc:
        print("Install requests: python -m pip install requests", file=sys.stderr)
        raise SystemExit(2) from exc

    username, raw = load_records(Path(args.input).expanduser())
    selected = raw if args.limit == 0 else raw[:args.limit]
    session = requests.Session()
    session.headers.update({"User-Agent": args.user_agent})
    results = []
    for index, (kind, row) in enumerate(selected, 1):
        rid = str(row.get("id") or row.get("name") or "")
        url = permalink(kind, row)
        item = {"kind": kind, "id": rid, "url": url, "status": "uncheckable", "snapshots": [], "details": None}
        if url:
            try:
                response = session.get(CDX_URL, params={
                    "url": url,
                    "output": "json",
                    "filter": "statuscode:200",
                    "fl": "timestamp,original,statuscode,digest",
                    "collapse": "digest",
                    "matchType": "exact",
                }, timeout=args.timeout)
                if response.status_code == 429:
                    time.sleep(max(args.delay, float(response.headers.get("Retry-After", "5"))))
                    response = session.get(CDX_URL, params={
                        "url": url, "output": "json", "filter": "statuscode:200",
                        "fl": "timestamp,original,statuscode,digest", "collapse": "digest", "matchType": "exact",
                    }, timeout=args.timeout)
                response.raise_for_status()
                body = response.json()
                rows = body[1:] if isinstance(body, list) and body and isinstance(body[0], list) else []
                item["snapshots"] = [
                    {"timestamp": r[0] if len(r) > 0 else None, "original": r[1] if len(r) > 1 else None,
                     "statusCode": r[2] if len(r) > 2 else None, "digest": r[3] if len(r) > 3 else None}
                    for r in rows
                ]
                item["status"] = "archived" if item["snapshots"] else "no-capture-found"
            except Exception as exc:
                item["status"] = "source-error"
                item["details"] = str(exc)[:500]
        results.append(item)
        if index % 25 == 0 or index == len(selected):
            print(f"Checked {index}/{len(selected)} URLs", flush=True)
        if index < len(selected):
            time.sleep(args.delay)

    payload = {
        "application": "Reddit Reader Wayback verifier",
        "source": "wayback-machine",
        "verificationType": "url-snapshot-presence-only",
        "username": username,
        "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "records": results,
        "summary": {
            "checked": len(results),
            "archived": sum(r["status"] == "archived" for r in results),
            "noCaptureFound": sum(r["status"] == "no-capture-found" for r in results),
            "errors": sum(r["status"] == "source-error" for r in results),
            "uncheckable": sum(r["status"] == "uncheckable" for r in results),
        },
        "limitation": "A CDX capture confirms only that a URL snapshot is indexed. It does not verify exact text or current Reddit availability.",
    }
    output = Path(args.output).expanduser()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {output}: {payload['summary']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
