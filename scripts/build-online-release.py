#!/usr/bin/env python3
"""Build deterministic `eval-lab-online-v1` GitHub Release assets for a Cindy Eval Bank suite.

Usage:
  python3 scripts/build-online-release.py <suite.json> <output-dir> \
      [--repo makecindy/eval-bank] [--tag <tag>] [--notes-out <path>]

Outputs into <output-dir>:
  - index.json          (compact canonical `eval-lab-online-v1` manifest)
  - <sha256>.zip        (one deterministic regular-file zip archive per question)

Prints a JSON summary to stdout:
  { suite, tag, platform, indexUrl, indexSha256, questionCount, artifactCount,
    totalBytes, totalExpandedBytes }
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import pathlib
import re
import stat
import sys
import zipfile

FIXED_ZIP_DT = (2026, 1, 1, 0, 0, 0)
HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
SAFE_TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MAX_INDEX_BYTES = 14 * 1024 * 1024  # well below eval-lab's 16 MiB wrapper ceiling


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_safe_relpath(rel: str) -> bool:
    if not rel or "\\" in rel or "\x00" in rel or rel.startswith("/"):
        return False
    parts = rel.split("/")
    return not any(p in ("", ".", "..") for p in parts)


def collect_question_files(q_dir: pathlib.Path) -> tuple[dict[str, str], list[tuple[str, bytes, int]]]:
    """Collect regular files from question.json, candidate/, and author/ in sorted order."""
    entries: list[tuple[str, bytes, int]] = []
    files_map: dict[str, str] = {}

    q_json = q_dir / "question.json"
    if q_json.is_symlink() or not q_json.is_file():
        raise ValueError(f"Missing or non-regular question.json in {q_dir}")

    candidate_dir = q_dir / "candidate"
    author_dir = q_dir / "author"
    for req_dir in (candidate_dir, author_dir):
        if req_dir.is_symlink() or not req_dir.is_dir():
            raise ValueError(f"Missing or non-directory {req_dir}")

    sources: list[pathlib.Path] = [q_json]
    for sub in (author_dir, candidate_dir):
        for p in sorted(sub.rglob("*")):
            if p.is_symlink():
                raise ValueError(f"Symlink forbidden in release package: {p}")
            if "__pycache__" in p.parts or p.suffix == ".pyc" or p.name == ".DS_Store":
                continue
            if p.is_dir():
                continue
            if not p.is_file():
                raise ValueError(f"Non-regular file forbidden in release package: {p}")
            sources.append(p)

    # Sort deterministically by POSIX relative path
    rel_pairs = sorted((p.relative_to(q_dir).as_posix(), p) for p in sources)
    for rel, p in rel_pairs:
        if not is_safe_relpath(rel):
            raise ValueError(f"Unsafe relative path: {rel}")
        if rel in files_map:
            raise ValueError(f"Duplicate relative path: {rel}")
        raw = p.read_bytes()
        st = p.lstat()
        mode = 0o100755 if (st.st_mode & 0o111) else 0o100644
        files_map[rel] = sha256_bytes(raw)
        entries.append((rel, raw, mode))

    return files_map, entries


def build_deterministic_zip(entries: list[tuple[str, bytes, int]]) -> tuple[bytes, int]:
    """Pack regular files into a reproducible ZIP archive with fixed timestamps."""
    buf = io.BytesIO()
    expanded_bytes = 0
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel, raw, mode in entries:
            zi = zipfile.ZipInfo(filename=rel, date_time=FIXED_ZIP_DT)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.create_system = 3  # Unix
            zi.external_attr = (mode & 0xFFFF) << 16
            zf.writestr(zi, raw)
            expanded_bytes += len(raw)
    data = buf.getvalue()
    # Sanity-check the archive against eval-lab unpack-step.py invariants
    with zipfile.ZipFile(io.BytesIO(data), mode="r") as check:
        seen: set[str] = set()
        for info in check.infolist():
            mode = info.external_attr >> 16
            if info.is_dir() or stat.S_IFMT(mode) not in (0, stat.S_IFREG):
                raise ValueError(f"Archive member not a regular file: {info.filename}")
            if not is_safe_relpath(info.filename) or info.filename in seen:
                raise ValueError(f"Invalid archive member: {info.filename}")
            seen.add(info.filename)
    return data, expanded_bytes


def format_release_notes(
    suite: dict,
    tag: str,
    index_url: str,
    index_sha256: str,
    questions: list[dict],
    total_bytes: int,
    total_expanded: int,
) -> str:
    lines = [
        f"## {suite['id']} (`platform: {suite.get('platform', 'any')}`)",
        "",
        suite.get("description", ""),
        "",
        f"- **Index URL**: `{index_url}`",
        f"- **Index SHA-256**: `{index_sha256}`",
        f"- **Questions**: {len(questions)} ({total_bytes / 1024:.1f} KiB compressed / {total_expanded / 1024:.1f} KiB expanded)",
        "",
        "| Question | Title | `sourceManifestSha256` |",
        "| --- | --- | --- |",
    ]
    for q in questions:
        lines.append(f"| `{q['key']}` | {q['title']} | `{q['sourceManifestSha256']}` |")
    lines.append("")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build eval-lab-online-v1 release assets.")
    parser.add_argument("suite_json", help="Path to suites/<suite>.json")
    parser.add_argument("output_dir", help="Empty or non-existent output directory for release assets")
    parser.add_argument("--repo", default="makecindy/eval-bank", help="GitHub owner/repo (default: makecindy/eval-bank)")
    parser.add_argument("--tag", default=None, help="Override GitHub Release tag (default: suite.id)")
    parser.add_argument("--notes-out", default=None, help="Optional path to write Markdown release notes")
    args = parser.parse_args()

    repo_root = pathlib.Path(__file__).resolve().parent.parent
    suite_path = pathlib.Path(args.suite_json).resolve()
    out_dir = pathlib.Path(args.output_dir).resolve()

    if out_dir.exists() and any(out_dir.iterdir()):
        raise SystemExit(f"Output directory must be empty or non-existent: {out_dir}")
    out_dir.mkdir(parents=True, exist_ok=True)

    suite = json.loads(suite_path.read_text(encoding="utf-8"))
    suite_id = suite["id"]
    tag = args.tag or suite_id
    if not SAFE_TAG_RE.match(tag):
        raise ValueError(f"Invalid release tag: {tag!r}")

    platform = suite.get("platform", "any")
    if platform not in ("any", "darwin-arm64"):
        raise ValueError(f"Unsupported suite platform: {platform!r}")

    versions_path = repo_root / "versions.json"
    versions_list = json.loads(versions_path.read_text(encoding="utf-8"))
    versions_by_key = {f"{r['id']}@{r['revision']}": r for r in versions_list}

    release_prefix = f"https://github.com/{args.repo}/releases/download/{tag}/"
    index_url = f"{release_prefix}index.json"

    questions_out: list[dict] = []
    artifacts_out: dict[str, dict] = {}
    seen_keys: set[str] = set()
    total_bytes = 0
    total_expanded = 0

    for entry in suite["questions"]:
        qid = entry["id"]
        rev = entry["revision"]
        key = f"{qid}@{rev}"
        if key in seen_keys:
            raise ValueError(f"Duplicate question key in suite: {key}")
        seen_keys.add(key)

        rel_path = f"questions/{qid}/{rev}"
        q_dir = repo_root / rel_path
        if not q_dir.is_dir():
            raise ValueError(f"Question directory not found: {q_dir}")

        spec = json.loads((q_dir / "question.json").read_text(encoding="utf-8"))
        if spec.get("id") != qid or spec.get("revision") != rev:
            raise ValueError(f"question.json identity mismatch for {key}")

        files_map, file_entries = collect_question_files(q_dir)
        manifest_sha = sha256_bytes(
            json.dumps(files_map, sort_keys=True, separators=(",", ":")).encode("utf-8")
        )

        suite_sha = entry.get("manifestSha256")
        if not isinstance(suite_sha, str) or not HEX64_RE.match(suite_sha):
            raise ValueError(f"{key}: suite entry must declare a valid 64-hex manifestSha256 (got {suite_sha!r})")
        if suite_sha != manifest_sha:
            raise ValueError(f"{key}: suite manifestSha256 mismatch ({suite_sha} != {manifest_sha})")

        ver_rec = versions_by_key.get(key)
        if not ver_rec:
            raise ValueError(f"{key}: missing entry in versions.json")
        ver_sha = ver_rec.get("sourceManifestSha256")
        if not isinstance(ver_sha, str) or not HEX64_RE.match(ver_sha) or ver_sha != manifest_sha:
            raise ValueError(
                f"{key}: versions.json sourceManifestSha256 mismatch ({ver_sha!r} != {manifest_sha})"
            )

        zip_bytes, expanded_bytes = build_deterministic_zip(file_entries)
        zip_sha = sha256_bytes(zip_bytes)
        artifact_name = f"{zip_sha}.zip"
        if not HEX64_RE.match(zip_sha):
            raise ValueError(f"Unexpected sha256: {zip_sha}")

        if artifact_name not in artifacts_out:
            (out_dir / artifact_name).write_bytes(zip_bytes)
            artifacts_out[artifact_name] = {
                "url": f"{release_prefix}{artifact_name}",
                "sha256": zip_sha,
                "bytes": len(zip_bytes),
                "expandedBytes": expanded_bytes,
            }
            total_bytes += len(zip_bytes)
            total_expanded += expanded_bytes

        questions_out.append(
            {
                "key": key,
                "title": spec["title"],
                "revision": rev,
                "environment": spec.get("environment", "any"),
                "path": rel_path,
                "sourceManifestSha256": manifest_sha,
                "files": files_map,
                "layers": [{"artifact": artifact_name, "mount": ""}],
            }
        )

    index_obj = {
        "format": "eval-lab-online-v1",
        "platform": platform,
        "suite": suite_id,
        "questions": questions_out,
        "artifacts": dict(sorted(artifacts_out.items())),
    }
    index_bytes = json.dumps(index_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(index_bytes) > MAX_INDEX_BYTES:
        raise ValueError(f"index.json exceeds safe size limit: {len(index_bytes)} bytes")

    index_sha256 = sha256_bytes(index_bytes)
    (out_dir / "index.json").write_bytes(index_bytes)

    if args.notes_out:
        notes = format_release_notes(
            suite, tag, index_url, index_sha256, questions_out, total_bytes, total_expanded
        )
        notes_path = pathlib.Path(args.notes_out).resolve()
        notes_path.parent.mkdir(parents=True, exist_ok=True)
        notes_path.write_text(notes, encoding="utf-8")

    summary = {
        "suite": suite_id,
        "tag": tag,
        "platform": platform,
        "indexUrl": index_url,
        "indexSha256": index_sha256,
        "questionCount": len(questions_out),
        "artifactCount": len(artifacts_out),
        "totalBytes": total_bytes,
        "totalExpandedBytes": total_expanded,
    }
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
