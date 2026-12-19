#!/usr/bin/env python3
"""Sync AIOC (GitHub) and OpenTNC (GitLab) firmware binaries and update manifest.json.

Retention policy per project:
  - Current (latest) version
  - 1 previous patch version (same major.minor)
  - 3 previous minor versions (same major, latest patch of each)
  - 3 previous major versions (latest minor.patch of each)

Usage:
    python scripts/sync_firmware.py [--dry-run]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
FIRMWARE_DIR = ROOT_DIR / "src" / "firmware"
OPENTNC_DIR = FIRMWARE_DIR / "opentnc"
MANIFEST_PATH = FIRMWARE_DIR / "manifest.json"

AIOC_REPO = "skuep/AIOC"
OPENTNC_PROJECT = "davidplatt/opentnc"
OPENTNC_PROJECT_ENCODED = urllib.parse.quote(OPENTNC_PROJECT, safe="")

# Order matters: longer prefixes (Pico-w, Pico2-w) must precede shorter prefixes (Pico, Pico2).
OPENTNC_BOARD_PATTERNS = [
    ("pico-w", "OpenTNC-Pico-w-", ".uf2"),
    ("pico", "OpenTNC-Pico-", ".uf2"),
    ("pico2-w", "OpenTNC-Pico2-w-", ".uf2"),
    ("pico2", "OpenTNC-Pico2-", ".uf2"),
    ("kf7psm", "OpenTNC-KF7PSM-", ".uf2"),
    ("blackpill", "OpenTNC-BlackPill-", ".dfu"),
]

SEMVER_RE = re.compile(r"^[vV]?(\d+)\.(\d+)(?:\.(\d+))?$")
OPENTNC_TAG_DATE_RE = re.compile(r"^(V\d+\.\d+(?:\.\d+)?)-(\d{8})$", re.IGNORECASE)
USER_AGENT = "na6d-flash-firmware-sync"

# Per-source retention policy.
# - patches/minors/majors: how many previous versions to keep in addition to the latest.
# - max_age_days: optional age cutoff in days (None = no limit; latest is always kept).
RETENTION_POLICY: dict[str, dict[str, int | None]] = {
    "aioc": {"patches": 1, "minors": 3, "majors": 3, "max_age_days": None},
    "opentnc": {"patches": 1, "minors": 3, "majors": 2, "max_age_days": None},
}


def parse_semver(version_str: str) -> tuple[int, int, int] | None:
    """Parse a version tag like 'v1.4.1' or 'V8.2' into a (major, minor, patch) tuple."""
    match = SEMVER_RE.match(version_str.strip())
    if not match:
        return None
    major = int(match.group(1))
    minor = int(match.group(2))
    patch = int(match.group(3)) if match.group(3) is not None else 0
    return (major, minor, patch)


def select_retained_versions(
    items: list[dict[str, Any]],
    policy: dict[str, int | None],
) -> list[dict[str, Any]]:
    """Keep current + configured previous patches, minors, majors (and optional max_age_days)."""
    if not items:
        return []

    sorted_items = sorted(items, key=lambda x: x["semver"], reverse=True)
    latest = sorted_items[0]
    l_major, l_minor, l_patch = latest["semver"]

    max_patches = policy.get("patches") or 0
    max_minors = policy.get("minors") or 0
    max_majors = policy.get("majors") or 0
    max_age_days = policy.get("max_age_days")

    now = datetime.now(timezone.utc)
    if max_age_days is not None:
        filtered = [latest]
        for item in sorted_items[1:]:
            release_dt = item.get("release_dt")
            if release_dt is None or (now - release_dt).days <= max_age_days:
                filtered.append(item)
        sorted_items = filtered

    kept: dict[str, dict[str, Any]] = {latest["key"]: latest}

    # Previous patches (same major.minor, lower patch)
    if max_patches > 0:
        patch_count = 0
        for item in sorted_items:
            maj, min_, pat = item["semver"]
            if maj == l_major and min_ == l_minor and pat < l_patch:
                kept[item["key"]] = item
                patch_count += 1
                if patch_count >= max_patches:
                    break

    # Previous minor versions (same major, lower minor, latest patch of each)
    if max_minors > 0:
        seen_minors: set[int] = set()
        for item in sorted_items:
            maj, min_, _ = item["semver"]
            if maj == l_major and min_ < l_minor and min_ not in seen_minors:
                seen_minors.add(min_)
                kept[item["key"]] = item
                if len(seen_minors) >= max_minors:
                    break

    # Previous major versions (lower major, latest minor.patch of each)
    if max_majors > 0:
        seen_majors: set[int] = set()
        for item in sorted_items:
            maj, _, _ = item["semver"]
            if maj < l_major and maj not in seen_majors:
                seen_majors.add(maj)
                kept[item["key"]] = item
                if len(seen_majors) >= max_majors:
                    break

    return sorted(kept.values(), key=lambda x: x["semver"], reverse=True)


def parse_release_datetime(raw_date: str | None) -> datetime | None:
    """Parse an ISO timestamp or YYYYMMDD string into a UTC datetime."""
    if not raw_date:
        return None
    try:
        if re.fullmatch(r"\d{8}", raw_date):
            return datetime.strptime(raw_date, "%Y%m%d").replace(tzinfo=timezone.utc)
        return datetime.fromisoformat(raw_date.replace("Z", "+00:00"))
    except ValueError:
        return None


def format_human_date(raw_date: str | None) -> str:
    """Format an ISO timestamp or YYYYMMDD string as 'Month DD, YYYY'."""
    dt = parse_release_datetime(raw_date)
    if dt is None:
        return ""
    return f"{dt.strftime('%B')} {dt.day}, {dt.year}"


def format_iso_date(yyyymmdd: str) -> str:
    """Convert YYYYMMDD to YYYY-MM-DD."""
    if not re.fullmatch(r"\d{8}", yyyymmdd):
        return ""
    return f"{yyyymmdd[:4]}-{yyyymmdd[4:6]}-{yyyymmdd[6:8]}"


def fetch_json(url: str, headers: dict[str, str] | None = None) -> tuple[Any, Any]:
    """Fetch JSON from URL and return (parsed_json, response_headers)."""
    req_headers = {"User-Agent": USER_AGENT, **(headers or {})}
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data, resp.headers


def validate_firmware_bytes(data: bytes, ext: str) -> None:
    """Verify basic binary headers for .uf2, .dfu, and .bin firmware files."""
    if len(data) < 1024:
        raise ValueError(f"Downloaded file too small ({len(data)} bytes)")
    if ext == ".uf2":
        magic0, magic1 = struct.unpack_from("<II", data, 0)
        if magic0 != 0x0A324655 or magic1 != 0x9E5D5157:
            raise ValueError("Invalid UF2 magic header")
    elif ext == ".dfu":
        sig = data[:5].decode("ascii", errors="replace")
        if sig != "DfuSe":
            raise ValueError(f"Invalid DfuSe header ({sig!r})")


def download_if_missing(
    url: str,
    dest_path: Path,
    ext: str,
    dry_run: bool,
    headers: dict[str, str] | None = None,
) -> bool:
    """Download a firmware file if it does not already exist on disk."""
    if dest_path.exists():
        return False

    print(f"  [download] {dest_path.relative_to(ROOT_DIR)}")
    if dry_run:
        return True

    req_headers = {"User-Agent": USER_AGENT, **(headers or {})}
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read()

    validate_firmware_bytes(data, ext)
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dest_path.write_bytes(data)
    return True


def sync_aioc(existing_entries: list[dict[str, Any]], dry_run: bool) -> list[dict[str, Any]]:
    """Sync AIOC releases from GitHub."""
    print("Checking AIOC releases on GitHub...")
    gh_headers: dict[str, str] = {}
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        gh_headers["Authorization"] = f"Bearer {token}"

    releases, _ = fetch_json(
        f"https://api.github.com/repos/{AIOC_REPO}/releases?per_page=50",
        gh_headers,
    )

    existing_by_tag = {e.get("tag"): e for e in existing_entries}
    candidates: list[dict[str, Any]] = []

    for rel in releases:
        if rel.get("draft") or rel.get("prerelease"):
            continue
        semver = parse_semver(rel.get("tag_name", ""))
        if not semver:
            continue

        bin_asset = next(
            (a for a in rel.get("assets", []) if str(a.get("name", "")).endswith(".bin")),
            None,
        )
        if not bin_asset:
            continue

        version = f"{semver[0]}.{semver[1]}.{semver[2]}"
        tag = f"v{version}"
        file_name = f"aioc-v{version}.bin"

        candidates.append(
            {
                "key": tag,
                "semver": semver,
                "version": version,
                "tag": tag,
                "file_name": file_name,
                "rel_path": f"firmware/{file_name}",
                "download_url": bin_asset["browser_download_url"],
                "published_at": rel.get("published_at"),
                "release_dt": parse_release_datetime(rel.get("published_at")),
                "release_url": rel.get("html_url"),
            }
        )

    retained = select_retained_versions(candidates, RETENTION_POLICY["aioc"])
    next_entries: list[dict[str, Any]] = []

    for idx, item in enumerate(retained):
        dest_path = FIRMWARE_DIR / item["file_name"]
        download_if_missing(item["download_url"], dest_path, ".bin", dry_run, gh_headers)

        prev = existing_by_tag.get(item["tag"], {})
        meta = compute_file_metadata(dest_path)
        next_entries.append(
            {
                "version": item["version"],
                "tag": item["tag"],
                "file": item["rel_path"],
                "date": prev.get("date") or format_human_date(item["published_at"]),
                "recommended": idx == 0,
                "releaseUrl": item["release_url"],
                **meta,
                "highlights": prev.get("highlights", []),
            }
        )

    kept_files = {item["file_name"] for item in retained}
    if FIRMWARE_DIR.exists():
        for file_path in sorted(FIRMWARE_DIR.iterdir()):
            if (
                file_path.is_file()
                and re.fullmatch(r"aioc-v.+\.bin", file_path.name, re.IGNORECASE)
                and file_path.name not in kept_files
            ):
                print(f"  [prune] {file_path.relative_to(ROOT_DIR)}")
                if not dry_run:
                    file_path.unlink()

    return next_entries


def compute_file_metadata(file_path: Path) -> dict[str, Any]:
    if not file_path.is_file():
        return {}
    digest = hashlib.sha256()
    with file_path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return {
        "sha256": digest.hexdigest(),
        "size": file_path.stat().st_size,
    }


def fetch_all_gitlab_tree(tree_path: str) -> list[dict[str, Any]]:
    """Fetch all entries in a GitLab repository directory with pagination."""
    items: list[dict[str, Any]] = []
    page = 1
    encoded_path = urllib.parse.quote(tree_path, safe="")
    while True:
        url = (
            f"https://gitlab.com/api/v4/projects/{OPENTNC_PROJECT_ENCODED}/repository/tree"
            f"?path={encoded_path}&per_page=100&page={page}"
        )
        data, headers = fetch_json(url)
        if not isinstance(data, list) or not data:
            break
        items.extend(data)
        next_page = headers.get("x-next-page")
        if not next_page:
            break
        page = int(next_page)
    return items


def sync_opentnc(dry_run: bool) -> list[dict[str, Any]]:
    """Sync OpenTNC firmware images from GitLab."""
    print("Checking OpenTNC images on GitLab...")
    all_blobs = [
        item
        for item in (*fetch_all_gitlab_tree("images"), *fetch_all_gitlab_tree("images/older"))
        if item.get("type") == "blob"
    ]

    releases_by_key: dict[str, dict[str, Any]] = {}

    for blob in all_blobs:
        name = blob.get("name", "")
        board_match = next(
            (
                (board, prefix, ext)
                for board, prefix, ext in OPENTNC_BOARD_PATTERNS
                if name.startswith(prefix) and name.endswith(ext)
            ),
            None,
        )
        if not board_match:
            continue

        board_id, prefix, ext = board_match
        rest = name[len(prefix) : -len(ext)]
        tag_match = OPENTNC_TAG_DATE_RE.match(rest)
        if not tag_match:
            continue

        raw_tag, date_digits = tag_match.group(1), tag_match.group(2)
        semver = parse_semver(raw_tag)
        if not semver:
            continue

        tag = f"V{raw_tag.lstrip('vV')}"
        key = tag.lower()

        if key not in releases_by_key:
            releases_by_key[key] = {
                "key": key,
                "version": key,
                "tag": tag,
                "semver": semver,
                "date_digits": date_digits,
                "files": {},
            }

        entry = releases_by_key[key]
        if date_digits > entry["date_digits"]:
            entry["date_digits"] = date_digits
        entry["release_dt"] = parse_release_datetime(entry["date_digits"])

        if board_id not in entry["files"] or date_digits >= entry["date_digits"]:
            entry["files"][board_id] = {
                "file_name": name,
                "repo_path": blob["path"],
                "ext": ext,
            }

    retained = select_retained_versions(list(releases_by_key.values()), RETENTION_POLICY["opentnc"])
    next_entries: list[dict[str, Any]] = []
    kept_files: set[str] = set()

    for idx, item in enumerate(retained):
        boards_map: dict[str, str] = {}
        board_meta_map: dict[str, dict[str, Any]] = {}

        for board_id, _, _ in OPENTNC_BOARD_PATTERNS:
            file_info = item["files"].get(board_id)
            if not file_info:
                continue

            dest_path = OPENTNC_DIR / file_info["file_name"]
            encoded_repo_path = urllib.parse.quote(file_info["repo_path"], safe="")
            raw_url = (
                f"https://gitlab.com/api/v4/projects/{OPENTNC_PROJECT_ENCODED}"
                f"/repository/files/{encoded_repo_path}/raw?ref=HEAD"
            )
            download_if_missing(raw_url, dest_path, file_info["ext"], dry_run)

            rel_path = f"firmware/opentnc/{file_info['file_name']}"
            meta = compute_file_metadata(dest_path)
            kept_files.add(file_info["file_name"])
            if board_id == "pico":
                boards_map["na6d"] = rel_path
                if meta:
                    board_meta_map["na6d"] = meta
            boards_map[board_id] = rel_path
            if meta:
                board_meta_map[board_id] = meta

        next_entries.append(
            {
                "version": item["version"],
                "tag": item["tag"],
                "date": format_human_date(item["date_digits"]),
                "isoDate": format_iso_date(item["date_digits"]),
                "recommended": idx == 0,
                "releaseUrl": f"https://gitlab.com/{OPENTNC_PROJECT}",
                "boards": boards_map,
                "boardMeta": board_meta_map,
            }
        )

    if OPENTNC_DIR.exists():
        for file_path in sorted(OPENTNC_DIR.iterdir()):
            if (
                file_path.is_file()
                and file_path.name.lower().startswith("opentnc-")
                and file_path.name not in kept_files
            ):
                print(f"  [prune] {file_path.relative_to(ROOT_DIR)}")
                if not dry_run:
                    file_path.unlink()

    return next_entries


def enrich_manifest_local(existing_manifest: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    aioc_entries = []
    for entry in existing_manifest.get("aioc", []):
        updated = dict(entry)
        rel_file = updated.get("file")
        if rel_file:
            updated.update(compute_file_metadata(ROOT_DIR / "src" / rel_file))
        aioc_entries.append(updated)

    opentnc_entries = []
    for entry in existing_manifest.get("opentnc", []):
        updated = dict(entry)
        board_meta: dict[str, dict[str, Any]] = {}
        for board_id, rel_file in (updated.get("boards") or {}).items():
            meta = compute_file_metadata(ROOT_DIR / "src" / rel_file)
            if meta:
                board_meta[board_id] = meta
        if board_meta:
            updated["boardMeta"] = board_meta
        opentnc_entries.append(updated)

    return aioc_entries, opentnc_entries


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync AIOC and OpenTNC firmware files.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview downloads, prunes, and manifest updates without modifying files.",
    )
    parser.add_argument(
        "--local-only",
        action="store_true",
        help="Recompute SHA-256 and file sizes in manifest.json from local files without network requests.",
    )
    args = parser.parse_args()

    if args.dry_run:
        print("Running in --dry-run mode (no files will be modified).")

    existing_manifest: dict[str, Any] = (
        json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        if MANIFEST_PATH.exists()
        else {"aioc": [], "opentnc": []}
    )

    if args.local_only:
        aioc, opentnc = enrich_manifest_local(existing_manifest)
    else:
        aioc = sync_aioc(existing_manifest.get("aioc", []), args.dry_run)
        opentnc = sync_opentnc(args.dry_run)

    next_json = json.dumps({"aioc": aioc, "opentnc": opentnc}, indent=2) + "\n"
    prev_json = MANIFEST_PATH.read_text(encoding="utf-8") if MANIFEST_PATH.exists() else ""

    if next_json != prev_json:
        print(f"Updating {MANIFEST_PATH.relative_to(ROOT_DIR)}")
        if not args.dry_run:
            MANIFEST_PATH.write_text(next_json, encoding="utf-8")
    else:
        print("Manifest is already up to date.")

    print(f"Summary: {len(aioc)} AIOC version(s), {len(opentnc)} OpenTNC version(s) retained.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"Firmware sync failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
