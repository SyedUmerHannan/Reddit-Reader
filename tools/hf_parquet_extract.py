#!/usr/bin/env python3
"""Extract one Reddit author's records from selected months of the Hugging Face Arctic Parquet mirror.

This is a convenience mirror of Arctic Shift/Pushshift data, not an independent archive.
It is partial: always inspect the returned coverage report for months not yet processed.

Install: pip install duckdb huggingface_hub
Example:
  python tools/hf_parquet_extract.py --author ExampleUser --month 2016-06 --month 2016-07 --kind both --output example-hf-backup.zip
"""
from __future__ import annotations
import argparse
import csv
import json
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_DATASET = "open-index/arctic"


def month_range(after: str | None, before: str | None) -> list[str]:
    def parse(value: str) -> datetime:
        try:
            if re.fullmatch(r"\d{4}-\d{2}", value):
                return datetime.strptime(value, "%Y-%m").replace(tzinfo=timezone.utc)
            if re.fullmatch(r"\d{4}", value):
                return datetime.strptime(value, "%Y").replace(tzinfo=timezone.utc)
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed.replace(tzinfo=parsed.tzinfo or timezone.utc)
        except ValueError as exc:
            raise argparse.ArgumentTypeError(f"Invalid date: {value}") from exc
    if not after or not before:
        raise argparse.ArgumentTypeError("Provide --month or both --after and --before.")
    start, end = parse(after), parse(before)
    if start >= end:
        raise argparse.ArgumentTypeError("--after must be earlier than --before.")
    cursor = datetime(start.year, start.month, 1, tzinfo=timezone.utc)
    months = []
    while cursor < end:
        months.append(cursor.strftime("%Y-%m"))
        cursor = datetime(cursor.year + (cursor.month == 12), 1 if cursor.month == 12 else cursor.month + 1, 1, tzinfo=timezone.utc)
    return months


def norm_month(value: str) -> str:
    if not re.fullmatch(r"20\d{2}-(0[1-9]|1[0-2])|19\d{2}-(0[1-9]|1[0-2])", value):
        raise argparse.ArgumentTypeError(f"Invalid month {value}; expected YYYY-MM.")
    return value


def json_safe(value: Any) -> Any:
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    try:
        return value.item()
    except Exception:
        return str(value)


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract an author's data from selected Hugging Face Arctic Parquet months.")
    parser.add_argument("--author", required=True)
    parser.add_argument("--dataset", default=DEFAULT_DATASET, help="Hugging Face dataset repo (default: open-index/arctic).")
    parser.add_argument("--month", action="append", type=norm_month, help="Month to scan; repeatable. Prefer narrow months.")
    parser.add_argument("--after", help="Lower date bound (ISO date or YYYY-MM).")
    parser.add_argument("--before", help="Exclusive upper date bound (ISO date or YYYY-MM).")
    parser.add_argument("--kind", choices=["both", "posts", "comments"], default="both")
    parser.add_argument("--output", required=True, help="Output ZIP containing Reddit Reader-compatible JSONL and manifest.")
    parser.add_argument("--cache-dir", default="./hf-arctic-cache")
    parser.add_argument("--max-records", type=int, default=0, help="Optional per-kind safety cap (0 = no cap).")
    parser.add_argument("--token-env", default="HF_TOKEN", help="Environment variable containing an optional Hugging Face token.")
    args = parser.parse_args()

    months = list(dict.fromkeys(args.month or []))
    if args.after or args.before:
        try:
            months.extend(month_range(args.after, args.before))
        except argparse.ArgumentTypeError as exc:
            parser.error(str(exc))
    months = sorted(set(months))
    if not months:
        parser.error("Specify at least one --month or a complete --after and --before range. Do not accidentally scan the entire dataset.")
    if args.max_records < 0:
        parser.error("--max-records cannot be negative.")

    try:
        import duckdb
        from huggingface_hub import HfApi, hf_hub_download
    except ImportError as exc:
        print("Install dependencies: pip install duckdb huggingface_hub", file=sys.stderr)
        raise SystemExit(2) from exc

    import os
    token = os.environ.get(args.token_env) or None
    api = HfApi(token=token)
    cache_dir = Path(args.cache_dir).expanduser().resolve()
    cache_dir.mkdir(parents=True, exist_ok=True)
    print(f"Listing files in {args.dataset}…", flush=True)
    repo_files = api.list_repo_files(repo_id=args.dataset, repo_type="dataset", token=token)
    available = set(repo_files)

    stats_by_pair: dict[tuple[str, str], dict] = {}
    try:
        stats_path = hf_hub_download(repo_id=args.dataset, repo_type="dataset", filename="stats.csv", local_dir=str(cache_dir), token=token)
        with open(stats_path, newline="", encoding="utf-8") as handle:
            for row in csv.DictReader(handle):
                try:
                    pair = (f"{int(row['year']):04d}-{int(row['month']):02d}", str(row['type']).lower())
                    stats_by_pair[pair] = row
                except (KeyError, TypeError, ValueError):
                    continue
    except Exception as exc:
        print(f"Coverage stats unavailable; file listing will be used instead: {exc}", file=sys.stderr)

    kinds = ["submissions", "comments"] if args.kind == "both" else ["submissions" if args.kind == "posts" else "comments"]
    posts: dict[str, dict] = {}
    comments: dict[str, dict] = {}
    report = {
        "dataset": args.dataset,
        "lineage": "Arctic Shift / Pushshift-derived; mirror of the same archive family, not independent corroboration",
        "months_requested": months,
        "pairs": [],
        "rows_scanned_for_author": 0,
        "matched_posts": 0,
        "matched_comments": 0,
        "missing_pairs": [],
        "partial_coverage_warning": "This Parquet repository is a work-in-progress conversion. Missing month/type pairs mean unprocessed mirror coverage, not zero Reddit activity.",
    }
    connection = duckdb.connect()
    connection.execute("SET preserve_insertion_order = false")
    try:
        for month in months:
            year, month_number = month.split("-")
            for dataset_kind in kinds:
                destination = posts if dataset_kind == "submissions" else comments
                if args.max_records and len(destination) >= args.max_records:
                    report["pairs"].append({"month": month, "kind": dataset_kind, "status": "record-cap-reached", "files": 0, "matchedAuthorRows": 0})
                    continue
                prefix = f"data/{dataset_kind}/{year}/{month_number}/"
                files = sorted(path for path in available if path.startswith(prefix) and path.endswith(".parquet"))
                stats_type = dataset_kind
                stat = stats_by_pair.get((month, stats_type))
                if not files:
                    report["missing_pairs"].append({"month": month, "kind": dataset_kind, "reason": "No Parquet files in the current mirror."})
                    report["pairs"].append({"month": month, "kind": dataset_kind, "status": "not-available", "rows": 0})
                    continue
                downloaded = []
                for filename in files:
                    local_path = hf_hub_download(repo_id=args.dataset, repo_type="dataset", filename=filename, local_dir=str(cache_dir), token=token)
                    downloaded.append(local_path)
                paths_sql = "[" + ",".join("'" + path.replace("'", "''") + "'" for path in downloaded) + "]"
                query = f"SELECT * FROM read_parquet({paths_sql}, union_by_name=true) WHERE lower(author) = lower(?)"
                result = connection.execute(query, [args.author.strip()])
                columns = [item[0] for item in result.description]
                matched = 0
                scanned = 0
                # Fetch in bounded chunks; do not materialize a whole month of one
                # prolific author in RAM before writing the profile result.
                while True:
                    batch = result.fetchmany(5000)
                    if not batch:
                        break
                    scanned += len(batch)
                    for tuple_row in batch:
                        record = {column: json_safe(value) for column, value in zip(columns, tuple_row)}
                        raw_id = record.get("id") or record.get("name") or record.get("permalink")
                        if not raw_id:
                            continue
                        rid = str(raw_id).removeprefix("t3_").removeprefix("t1_")
                        record["id"] = rid
                        record["__sources"] = ["hf-open-index-arctic"]
                        record["__routes"] = [f"hf-parquet:{month}"]
                        record["__sourceFamilies"] = ["pushshift-derived"]
                        record["__sourceEvidence"] = {"hf-open-index-arctic": {
                            "firstSeenAt": datetime.now(timezone.utc).isoformat(),
                            "lastSeenAt": datetime.now(timezone.utc).isoformat(),
                            "routes": [f"hf-parquet:{month}"],
                            "lineage": "pushshift-derived",
                        }}
                        if rid in destination:
                            previous = destination[rid]
                            previous_sources = set(previous.get("__sources", []))
                            previous_sources.add("hf-open-index-arctic")
                            previous["__sources"] = sorted(previous_sources)
                            matched += 1
                        else:
                            destination[rid] = record
                            matched += 1
                        if args.max_records and len(destination) >= args.max_records:
                            break
                    if args.max_records and len(destination) >= args.max_records:
                        break
                report["rows_scanned_for_author"] += scanned
                pair_status = "available"
                if stat is None:
                    pair_status = "files-found-stats-missing"
                report["pairs"].append({
                    "month": month,
                    "kind": dataset_kind,
                    "status": pair_status,
                    "files": len(files),
                    "expectedRowsInArchiveMonth": int(stat.get("count") or stat.get("rows") or stat.get("records")) if stat and str(stat.get("count") or stat.get("rows") or stat.get("records") or "").isdigit() else None,
                    "matchedAuthorRows": matched,
                })
                print(f"{month} {dataset_kind}: {matched:,} matches ({len(files)} Parquet shards)", flush=True)
    finally:
        connection.close()

    report["matched_posts"] = len(posts)
    report["matched_comments"] = len(comments)
    payload_manifest = {
        "application": "Reddit Reader Hugging Face Parquet Extractor",
        "format": "reddit-reader-profile-backup-v1",
        "username": args.author.strip(),
        "source": "Hugging Face open-index/arctic Parquet mirror",
        "sourceFamily": "pushshift-derived",
        "lineageNote": report["lineage"],
        "exportedAt": datetime.now(timezone.utc).isoformat(),
        "counts": {"posts": len(posts), "comments": len(comments)},
        "coverage": report,
    }
    output = Path(args.output).expanduser().resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
        archive.writestr("manifest.json", json.dumps(payload_manifest, ensure_ascii=False, indent=2))
        archive.writestr("posts.jsonl", "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in posts.values()))
        archive.writestr("comments.jsonl", "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in comments.values()))
        archive.writestr("coverage-report.json", json.dumps(report, ensure_ascii=False, indent=2))
    print(f"Wrote {output}: {len(posts):,} posts, {len(comments):,} comments", flush=True)
    if report["missing_pairs"]:
        print(f"Warning: {len(report['missing_pairs'])} requested month/type pairs are not present in the mirror.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
