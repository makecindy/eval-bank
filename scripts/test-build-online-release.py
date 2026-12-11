#!/usr/bin/env python3
"""Regression & determinism tests for scripts/build-online-release.py."""
from __future__ import annotations

import hashlib
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import zipfile

REPO = pathlib.Path(__file__).resolve().parent.parent
BUILDER = REPO / "scripts" / "build-online-release.py"
SUITE_NAME_RE = re.compile(r"^cindy-eval-v(\d+)-(\d{8})\.json$")


def suite_sort_key(p: pathlib.Path) -> tuple[int, int, str]:
    m = SUITE_NAME_RE.match(p.name)
    if m:
        return (int(m.group(1)), int(m.group(2)), p.name)
    return (-1, -1, p.name)


def verify_built_release(out_dir: pathlib.Path, summary: dict) -> None:
    raw_index = (out_dir / "index.json").read_bytes()
    assert hashlib.sha256(raw_index).hexdigest() == summary["indexSha256"]
    idx = json.loads(raw_index.decode("utf-8"))
    assert idx["format"] == "eval-lab-online-v1"
    assert idx["platform"] in ("any", "darwin-arm64")
    assert idx["suite"] == summary["suite"]
    assert len(idx["questions"]) == summary["questionCount"] >= 1

    prefix = f"https://github.com/makecindy/eval-bank/releases/download/{summary['tag']}/"
    for art_name, meta in idx["artifacts"].items():
        assert art_name.endswith(".zip") and len(art_name) == 68
        assert meta["url"] == prefix + art_name
        zip_bytes = (out_dir / art_name).read_bytes()
        assert hashlib.sha256(zip_bytes).hexdigest() == meta["sha256"]
        assert len(zip_bytes) == meta["bytes"]
        with zipfile.ZipFile(out_dir / art_name, "r") as zf:
            assert sum(i.file_size for i in zf.infolist()) == meta["expandedBytes"]

    for q in idx["questions"]:
        assert q["layers"] and q["layers"][0]["mount"] == ""
        art = q["layers"][0]["artifact"]
        assert art in idx["artifacts"]
        extracted_hashes: dict[str, str] = {}
        with zipfile.ZipFile(out_dir / art, "r") as zf:
            infos = zf.infolist()
            names = {i.filename for i in infos}
            assert names == set(q["files"].keys()), f"Zip files mismatch for {q['key']}"
            for info in infos:
                got_sha = hashlib.sha256(zf.read(info.filename)).hexdigest()
                want_sha = q["files"][info.filename]
                assert got_sha == want_sha, (
                    f"Extracted file hash mismatch for {q['key']}/{info.filename}: "
                    f"{got_sha} != {want_sha}"
                )
                extracted_hashes[info.filename] = got_sha

        recomputed_manifest = hashlib.sha256(
            json.dumps(extracted_hashes, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        assert recomputed_manifest == q["sourceManifestSha256"], (
            f"Recomputed manifest mismatch for {q['key']}: "
            f"{recomputed_manifest} != {q['sourceManifestSha256']}"
        )


def test_rejects_missing_or_empty_manifest_sha256(sample_suite: pathlib.Path) -> None:
    base_suite = json.loads(sample_suite.read_text(encoding="utf-8"))
    cases = [
        ("missing", lambda q: q.pop("manifestSha256", None)),
        ("empty", lambda q: q.__setitem__("manifestSha256", "")),
        ("null", lambda q: q.__setitem__("manifestSha256", None)),
        ("malformed", lambda q: q.__setitem__("manifestSha256", "not-a-sha256")),
    ]
    for label, mutate in cases:
        with tempfile.TemporaryDirectory(prefix=f"test-bad-manifest-{label}-") as td:
            td_p = pathlib.Path(td)
            broken = json.loads(json.dumps(base_suite))
            mutate(broken["questions"][0])
            bad_suite_path = td_p / f"bad-{label}.json"
            bad_suite_path.write_text(json.dumps(broken), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(BUILDER), str(bad_suite_path), str(td_p / "out")],
                capture_output=True,
                text=True,
            )
            assert proc.returncode != 0, f"Expected failure for {label} manifestSha256"
            assert "manifestSha256" in proc.stderr, (
                f"Expected manifestSha256 error for {label}, got: {proc.stderr}"
            )


def main() -> None:
    suites = sorted((REPO / "suites").glob("cindy-eval-v*.json"), key=suite_sort_key)
    assert suites, "Expected at least one suites/cindy-eval-v*.json file"
    latest_suite = suites[-1]

    # 1. Verify every supported cindy-eval-v*.json suite builds cleanly with exact per-file ZIP content hashes
    for suite_path in suites:
        with tempfile.TemporaryDirectory(prefix=f"test-online-release-{suite_path.stem}-") as td:
            td_p = pathlib.Path(td)
            out_a = td_p / "a"
            notes = td_p / "notes.md"
            res_a = json.loads(
                subprocess.check_output(
                    [sys.executable, str(BUILDER), str(suite_path), str(out_a), "--notes-out", str(notes)],
                    text=True,
                )
            )
            verify_built_release(out_a, res_a)

            notes_text = notes.read_text(encoding="utf-8")
            assert res_a["suite"] in notes_text
            assert res_a["indexSha256"] in notes_text

            # 2. Byte-for-byte determinism check on the numerically newest suite
            if suite_path == latest_suite:
                out_b = td_p / "b"
                res_b = json.loads(
                    subprocess.check_output(
                        [sys.executable, str(BUILDER), str(suite_path), str(out_b)],
                        text=True,
                    )
                )
                assert res_a == res_b, f"Non-deterministic summary: {res_a} != {res_b}"
                files_a = sorted(p.name for p in out_a.iterdir())
                files_b = sorted(p.name for p in out_b.iterdir())
                assert files_a == files_b, f"File lists differ: {files_a} vs {files_b}"
                for name in files_a:
                    assert (out_a / name).read_bytes() == (out_b / name).read_bytes(), (
                        f"Bytes differ for {name}"
                    )

            print(
                f"OK: {suite_path.name} ({res_a['questionCount']} questions, "
                f"indexSha256={res_a['indexSha256']})"
            )

    # 3. Negative checks: missing / empty / null / malformed manifestSha256 must fail closed
    test_rejects_missing_or_empty_manifest_sha256(latest_suite)
    print("OK: negative manifestSha256 validation checks passed")


if __name__ == "__main__":
    main()
