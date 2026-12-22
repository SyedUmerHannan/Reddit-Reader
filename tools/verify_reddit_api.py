#!/usr/bin/env python3
"""Optional, read-only Reddit Data API existence verifier.

Requires a Reddit-approved OAuth access token and a truthful User-Agent supplied
through environment variables. It stores only ID/status metadata, never API text.
Absence from /api/info is reported as 'not-returned', not as proof of deletion.

Environment:
  REDDIT_ACCESS_TOKEN   OAuth bearer token issued for an approved application
  REDDIT_USER_AGENT     truthful UA, e.g. 'script:reddit-reader-verifier:v1.0 (by /u/YourAccount)'

Example:
  REDDIT_ACCESS_TOKEN=... REDDIT_USER_AGENT='script:reddit-reader-verifier:v1.0 (by /u/name)' \
    python tools/verify_reddit_api.py --input backup.zip --output reddit-verification.json
"""
from __future__ import annotations
import argparse
import json
import os
import sys
import time
import zipfile
from pathlib import Path

API = "https://oauth.reddit.com/api/info"


def load_records(path: Path):
    if path.suffix.lower() == ".zip":
        with zipfile.ZipFile(path) as archive:
            names = set(archive.namelist())
            manifest = json.loads(archive.read("manifest.json"))
            posts = [json.loads(line) for line in archive.read("posts.jsonl").decode().splitlines() if line.strip()] if "posts.jsonl" in names else []
            comments = [json.loads(line) for line in archive.read("comments.jsonl").decode().splitlines() if line.strip()] if "comments.jsonl" in names else []
            return manifest.get("username"), [("post", row) for row in posts] + [("comment", row) for row in comments]
    payload = json.loads(path.read_text(encoding="utf-8"))
    return payload.get("username"), [("post", row) for row in payload.get("posts", [])] + [("comment", row) for row in payload.get("comments", [])]


def norm_id(row: dict) -> str:
    return str(row.get("id") or row.get("name") or "").removeprefix("t1_").removeprefix("t3_")


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify archived Reddit IDs using an approved Reddit OAuth token.")
    parser.add_argument("--input", required=True, help="Reddit Reader JSON or backup ZIP.")
    parser.add_argument("--output", required=True)
    parser.add_argument("--batch-size", type=int, default=100)
    parser.add_argument("--delay", type=float, default=0.7, help="Minimum delay between batches.")
    parser.add_argument("--max-records", type=int, default=0, help="Safety cap; 0 means all records.")
    parser.add_argument("--user-agent", default=os.environ.get("REDDIT_USER_AGENT", ""))
    parser.add_argument("--token-env", default="REDDIT_ACCESS_TOKEN")
    args = parser.parse_args()
    token = os.environ.get(args.token_env)
    if not token:
        parser.error(f"Set {args.token_env} with an OAuth token from a Reddit-approved application.")
    if not args.user_agent.strip() or "YourAccount" in args.user_agent:
        parser.error("Provide a truthful, unique --user-agent (or REDDIT_USER_AGENT) containing your actual Reddit account.")
    if not 1 <= args.batch_size <= 100:
        parser.error("--batch-size must be between 1 and 100.")
    if args.delay < 0 or args.max_records < 0:
        parser.error("--delay and --max-records cannot be negative.")
    try:
        import requests
    except ImportError as exc:
        print("Install requests: python -m pip install requests", file=sys.stderr)
        raise SystemExit(2) from exc

    username, items = load_records(Path(args.input).expanduser())
    if args.max_records:
        items = items[:args.max_records]
    entries = []
    for kind, row in items:
        rid = norm_id(row)
        if rid:
            entries.append({"kind": kind, "id": rid, "fullname": f"{'t1' if kind == 'comment' else 't3'}_{rid}"})
    session = requests.Session()
    session.headers.update({"Authorization": f"Bearer {token}", "User-Agent": args.user_agent, "Accept": "application/json"})
    results = []
    for start in range(0, len(entries), args.batch_size):
        batch = entries[start:start + args.batch_size]
        remaining = None
        try:
            response = session.get(API, params={"id": ",".join(x["fullname"] for x in batch)}, timeout=30)
            if response.status_code == 429:
                reset = float(response.headers.get("X-Ratelimit-Reset", "60"))
                time.sleep(max(reset, float(response.headers.get("Retry-After", "0"))))
                response = session.get(API, params={"id": ",".join(x["fullname"] for x in batch)}, timeout=30)
            remaining = response.headers.get("X-Ratelimit-Remaining")
            response.raise_for_status()
            body = response.json()
            children = body.get("data", {}).get("children", [])
            found = {str(child.get("data", {}).get("id", "")).removeprefix("t1_").removeprefix("t3_"): child.get("data", {}) for child in children}
            for item in batch:
                data = found.get(item["id"])
                if data is None:
                    status = "not-returned"
                    details = "No matching object returned by /api/info; this does not prove deletion."
                elif data.get("removed_by_category") or data.get("author") == "[deleted]" or data.get("selftext") == "[removed]" or data.get("body") in {"[deleted]", "[removed]"}:
                    status = "present-but-removed-or-deleted"
                    details = "Reddit API metadata indicates removed/deleted state; review the source policy and purge cached content where required."
                else:
                    status = "present-now"
                    details = "ID was returned by the official API. Content was not copied or retained by this verifier."
                results.append({"kind": item["kind"], "id": item["id"], "status": status, "details": details})
            print(f"Verified {min(start + len(batch), len(entries))}/{len(entries)} IDs", flush=True)
        except Exception as exc:
            for item in batch:
                results.append({"kind": item["kind"], "id": item["id"], "status": "verification-error", "details": str(exc)[:500]})
        if start + len(batch) < len(entries):
            try:
                low_quota = remaining is not None and float(remaining) < 5
            except (TypeError, ValueError):
                low_quota = False
            time.sleep(max(args.delay, 1.0 if low_quota else 0))

    payload = {
        "application": "Reddit Reader official API verifier",
        "source": "reddit-official-api",
        "verificationType": "official-api-id-status-only",
        "username": username,
        "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "records": results,
        "summary": {
            "checked": len(results),
            "presentNow": sum(x["status"] == "present-now" for x in results),
            "removedOrDeleted": sum(x["status"] == "present-but-removed-or-deleted" for x in results),
            "notReturned": sum(x["status"] == "not-returned" for x in results),
            "errors": sum(x["status"] == "verification-error" for x in results),
        },
        "contentRetained": False,
        "policyNote": "Use only with explicit Reddit approval and applicable Data API Terms. This verifier stores ID/status metadata only, not Reddit API text. Follow removal and retention requirements.",
    }
    output = Path(args.output).expanduser()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {output}: {payload['summary']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
