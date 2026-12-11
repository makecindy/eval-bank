#!/usr/bin/env python3
"""Regression & determinism tests for scripts/build-online-release.py."""
from __future__ import annotations

import hashlib
import json
import pathlib
import subprocess
import sys
import tempfile
import zipfile

REPO = pathlib.Path(__file__).resolve().parent.parent
BUILDER = REPO / "scripts" / "build-online-release.py"


def main() -> None:
    suites = sorted((REPO / "suites").glob("cindy-eval-v*.json"))
    assert suites, "Expected at least one suites/cindy-eval-v*.json file"
    latest_suite = suites[-1]

    with tempfile.TemporaryDirectory(prefix="test-online-release-") as td:
        td_p = pathlib.Path(td)
        out_a = td_p / "a"
        out_b = td_p / "b"
        notes = td_p / "notes.md"

        res_a = json.loads(
            subprocess.check_output(
                [sys.executable, str(BUILDER), str(latest_suite), str(out_a), "--notes-out", str(notes)],
                text=True,
            )
        )
        res_b = json.loads(
            subprocess.check_output(
                [sys.executable, str(BUILDER), str(latest_suite), str(out_b)],
                text=True,
            )
        )

        # 1. Reproducible builds produce identical summary & byte-identical files
        assert res_a == res_b, f"Non-deterministic summary: {res_a} != {res_b}"
        files_a = sorted(p.name for p in out_a.iterdir())
        files_b = sorted(p.name for p in out_b.iterdir())
        assert files_a == files_b, f"File lists differ: {files_a} vs {files_b}"
        for name in files_a:
            assert (out_a / name).read_bytes() == (out_b / name).read_bytes(), f"Bytes differ for {name}"

        # 2. Index schema & artifact hashes match exact eval-lab-online-v1 contract
        raw_index = (out_a / "index.json").read_bytes()
        assert hashlib.sha256(raw_index).hexdigest() == res_a["indexSha256"]
        idx = json.loads(raw_index.decode("utf-8"))
        assert idx["format"] == "eval-lab-online-v1"
        assert idx["platform"] in ("any", "darwin-arm64")
        assert idx["suite"] == res_a["suite"]
        assert len(idx["questions"]) == res_a["questionCount"] >= 1

        prefix = f"https://github.com/makecindy/eval-bank/releases/download/{res_a['tag']}/"
        for art_name, meta in idx["artifacts"].items():
            assert art_name.endswith(".zip") and len(art_name) == 68
            assert meta["url"] == prefix + art_name
            zip_bytes = (out_a / art_name).read_bytes()
            assert hashlib.sha256(zip_bytes).hexdigest() == meta["sha256"]
            assert len(zip_bytes) == meta["bytes"]
            with zipfile.ZipFile(out_a / art_name, "r") as zf:
                assert sum(i.file_size for i in zf.infolist()) == meta["expandedBytes"]

        for q in idx["questions"]:
            assert q["layers"] and q["layers"][0]["mount"] == ""
            art = q["layers"][0]["artifact"]
            assert art in idx["artifacts"]
            with zipfile.ZipFile(out_a / art, "r") as zf:
                names = {i.filename for i in zf.infolist()}
                assert names == set(q["files"].keys()), f"Zip files mismatch for {q['key']}"

        # 3. Release notes contain suite ID and index SHA-256
        notes_text = notes.read_text(encoding="utf-8")
        assert res_a["suite"] in notes_text
        assert res_a["indexSha256"] in notes_text

    print(f"OK: {latest_suite.name} ({res_a['questionCount']} questions, indexSha256={res_a['indexSha256']})")


if __name__ == "__main__":
    main()
