#!/usr/bin/env python3
"""Stream Arctic Shift monthly Reddit dumps and extract one author's activity.

Supported inputs: .zst, .zst_blocks, .jsonl, and .ndjson (newline-delimited JSON).
For Zstandard inputs install: python -m pip install zstandard

Example:
  python tools/bulk_extract.py --author CornBreadEarL84 --kind auto \
      --input /content/drive/MyDrive/RedditDumps \
      --output /content/drive/MyDrive/RedditReader/cornbread.json

`--kind auto` uses the conventional RS/RH/RC filename prefixes when available;
otherwise use --kind posts or --kind comments for an explicit file.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Iterator, Optional


def infer_kind(path: Path, forced: str) -> str:
    if forced in {"posts", "comments"}:
        return forced
    name = path.name.lower()
    if name.startswith(("rs_", "rs-", "submission", "submissions", "posts")) or "submission" in name:
        return "posts"
    if name.startswith(("rc_", "rc-", "comment", "comments")) or "comment" in name:
        return "comments"
    raise ValueError(
        f"Cannot infer whether {path.name} contains posts or comments. "
        "Use --kind posts or --kind comments."
    )


def iter_input_files(inputs: list[Path]) -> Iterator[Path]:
    for item in inputs:
        if item.is_dir():
            for path in sorted(item.rglob("*")):
                if path.is_file() and path.suffix.lower() in {".zst", ".zst_blocks", ".jsonl", ".ndjson"}:
                    yield path
        elif item.is_file():
            if item.suffix.lower() not in {".zst", ".zst_blocks", ".jsonl", ".ndjson"}:
                raise ValueError(f"Unsupported input format: {item.name}. Use .zst, .zst_blocks, .jsonl or .ndjson.")
            yield item
        else:
            raise FileNotFoundError(f"Input does not exist: {item}")


def open_text_stream(path: Path):
    if path.name.lower().endswith((".zst", ".zst_blocks")):
        try:
            import zstandard as zstd
        except ImportError as exc:
            raise RuntimeError("Install zstandard first: pip install zstandard") from exc
        raw = path.open("rb")
        reader = zstd.ZstdDecompressor(max_window_size=2**31).stream_reader(raw, read_size=1024 * 1024)
        import io
        return io.TextIOWrapper(reader, encoding="utf-8", errors="replace"), raw, reader
    return path.open("r", encoding="utf-8", errors="replace"), None, None


def iter_json_records(path: Path, stats: dict) -> Iterator[dict]:
    text_stream, raw, reader = open_text_stream(path)
    try:
        for line_number, line in enumerate(text_stream, 1):
            line = line.strip()
            if not line:
                continue
            try:
                value = json.loads(line)
            except json.JSONDecodeError:
                stats["malformed_lines"] += 1
                continue
            if isinstance(value, dict):
                yield value
            elif isinstance(value, list):
                for row in value:
                    if isinstance(row, dict):
                        yield row
    finally:
        try:
            text_stream.close()
        finally:
            if reader is not None:
                reader.close()
            if raw is not None:
                raw.close()


def epoch_bound(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    try:
        return int(value)
    except ValueError:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp())


def author_matches(record: dict, author: str) -> bool:
    value = record.get("author")
    return isinstance(value, str) and value.casefold() == author.casefold()


def record_timestamp(record: dict) -> int:
    value = record.get("created_utc", record.get("created"))
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract a Reddit user's records from Arctic Shift monthly dumps.")
    parser.add_argument("--author", required=True, help="Exact Reddit username (case-insensitive match).")
    parser.add_argument("--kind", choices=["auto", "posts", "comments"], default="auto")
    parser.add_argument("--input", dest="inputs", action="append", required=True, help="Input dump file or folder; repeatable.")
    parser.add_argument("--output", required=True, help="Output JSON path that Reddit Reader can import.")
    parser.add_argument("--after", help="Optional lower date bound (epoch seconds or ISO date).")
    parser.add_argument("--before", help="Optional upper date bound (epoch seconds or ISO date).")
    parser.add_argument("--zip", action="store_true", help="Also create a ZIP containing the JSON result and extraction manifest.")
    args = parser.parse_args()

    author = args.author.strip()
    after = epoch_bound(args.after)
    before = epoch_bound(args.before)
    if after is not None and before is not None and after >= before:
        parser.error("--after must be earlier than --before")

    posts: dict[str, dict] = {}
    comments: dict[str, dict] = {}
    stats = {
        "files": [], "files_processed": 0, "rows_read": 0,
        "matched_posts": 0, "matched_comments": 0,
        "malformed_lines": 0, "duplicates": 0, "skipped_other_authors": 0,
    }

    paths = list(iter_input_files([Path(p).expanduser() for p in args.inputs]))
    if not paths:
        parser.error("No supported input files were found.")

    for path in paths:
        kind = infer_kind(path, args.kind)
        file_stats = {"malformed_lines": 0}
        print(f"Scanning {path} ({kind})", flush=True)
        destination = posts if kind == "posts" else comments
        for record in iter_json_records(path, file_stats):
            stats["rows_read"] += 1
            if not author_matches(record, author):
                stats["skipped_other_authors"] += 1
                continue
            created = record.get("created_utc", record.get("created"))
            try:
                created = int(float(created))
            except (TypeError, ValueError):
                created = None
            if created is None:
                continue
            if after is not None and created < after:
                continue
            if before is not None and created >= before:
                continue
            raw_id = record.get("id") or record.get("name") or record.get("permalink")
            key = str(raw_id).removeprefix("t1_").removeprefix("t3_") if raw_id else json.dumps(
                [record.get("author"), created, record.get("subreddit"), record.get("title", record.get("body"))],
                ensure_ascii=False,
                sort_keys=True,
            )
            if key in destination:
                stats["duplicates"] += 1
                continue
            enriched = dict(record)
            enriched["__sources"] = ["arctic-shift-dump"]
            destination[key] = enriched
        stats["files_processed"] += 1
        stats["malformed_lines"] += file_stats["malformed_lines"]
        stats["files"].append({"path": str(path), "kind": kind, "malformed_lines": file_stats["malformed_lines"]})
        print(f"  matched so far: {len(posts):,} posts, {len(comments):,} comments", flush=True)

    stats["matched_posts"] = len(posts)
    stats["matched_comments"] = len(comments)
    payload = {
        "application": "Reddit Reader Bulk Extractor",
        "version": "1.0.0",
        "username": author,
        "source": "Arctic Shift monthly dumps",
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "posts": sorted(posts.values(), key=record_timestamp, reverse=True),
        "comments": sorted(comments.values(), key=record_timestamp, reverse=True),
        "extraction": stats,
    }

    output = Path(args.output).expanduser()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
    print(f"Wrote {output} ({len(posts):,} posts; {len(comments):,} comments)", flush=True)

    if args.zip:
        zip_path = output.with_suffix(".zip")
        manifest = {
            "application": "Reddit Reader Arctic Shift dump extractor",
            "format": "reddit-reader-profile-backup-v1",
            "username": author,
            "source": "Arctic Shift monthly dumps",
            "sourceFamily": "pushshift-derived",
            "lineageNote": "Arctic Shift/Pushshift archive data; not independent from Arctic Shift API or Hugging Face Arctic mirror.",
            "exportedAt": datetime.now(timezone.utc).isoformat(),
            "counts": {"posts": len(posts), "comments": len(comments), "uniqueRecords": len(posts) + len(comments)},
            "extraction": stats,
        }
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
            archive.writestr("posts.jsonl", "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in posts.values()))
            archive.writestr("comments.jsonl", "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in comments.values()))
            archive.writestr("extraction.json", json.dumps(stats, ensure_ascii=False, indent=2))
        print(f"Wrote importable Reddit Reader backup ZIP: {zip_path}", flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("Extraction interrupted; rerun with the same input files to start again.", file=sys.stderr)
        raise SystemExit(130)
