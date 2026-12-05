#!/usr/bin/env python3
"""Rebuild real .cshare entry sets for selected Cindy sessions, without the desktop app.

Reproduces the file layout that the desktop exporter (``sessionShareExport.ts``) puts inside
a single-session ``.cshare`` zip: ``session.json`` (whitelisted snapshot), ``messages.jsonl``,
native transcripts (``transcripts/claude/<sid>.jsonl`` or ``transcripts/codex/<rollout>``),
``codex-state/thread.json``, ``media-map.json`` and ``manifest.json``, in the exporter's order.
Plugin-engine (acp) sessions are db-only, exactly as the exporter does.

The output is RAW and PRIVATE: it still contains local paths, injected system context and
whatever else the sessions saw. Write it outside the public eval-bank repository and run
``scrub-real-cshare-corpus.py`` before anything is published.

Usage:
  python3 -B scripts/build-real-cshare-corpus.py <cindy.db> <out-dir> \
      --where "working_dir like '/private/var/folders/%/T/eval-%'"
"""

import argparse
import datetime as dt
import glob
import hashlib
import json
import os
import sqlite3
import sys

HOME = os.path.expanduser("~")
CINDY_DATA = os.path.join(HOME, "Library", "Application Support", "CindyGlobal")

FORMAT_VERSION = 3
MIN_READER = {"plain": 1, "orca": 2, "acp": 3}

MESSAGE_COLUMNS = (
    "id, client_id AS clientId, role, content, tool_use_id AS toolUseId, agent_meta AS agentMeta, "
    "agent_kind AS agentKind, created_at AS createdAt, rewind_at AS rewindAt"
)


def js_compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def js_pretty(obj):
    return json.dumps(obj, ensure_ascii=False, indent=2)


def claude_transcript_index():
    """sid -> transcript path across the default and per-account Claude config dirs."""
    index = {}
    for root in sorted(glob.glob(os.path.join(HOME, ".claude*"))):
        projects = os.path.join(root, "projects")
        if not os.path.isdir(projects):
            continue
        for proj in os.scandir(projects):
            if not proj.is_dir():
                continue
            for f in os.scandir(proj.path):
                if f.name.endswith(".jsonl") and f.is_file():
                    index.setdefault(f.name[:-6], f.path)
    claude_home = os.path.join(CINDY_DATA, "claude-home", "projects")
    if os.path.isdir(claude_home):
        for proj in os.scandir(claude_home):
            if proj.is_dir():
                for f in os.scandir(proj.path):
                    if f.name.endswith(".jsonl"):
                        index.setdefault(f.name[:-6], f.path)
    return index


def codex_location(thread_id):
    for loc in glob.glob(os.path.join(CINDY_DATA, "codex-accounts", "*", "thread-index", "locations", f"{thread_id}.json")):
        with open(loc) as f:
            return json.load(f)
    return None


def latest_state_db(home):
    best = None
    for name in os.listdir(home) if os.path.isdir(home) else []:
        if name.startswith("state_") and name.endswith(".sqlite"):
            try:
                n = int(name[len("state_"):-len(".sqlite")])
            except ValueError:
                continue
            if best is None or n > best[0]:
                best = (n, os.path.join(home, name))
    return best[1] if best else None


def codex_state_rows(sqlite_home, thread_id):
    db = latest_state_db(sqlite_home)
    if not db:
        return {"threads": [], "threadDynamicTools": [], "threadSpawnEdges": []}
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    tables = {r[0] for r in con.execute("select name from sqlite_master where type='table'")}

    def read(table, col):
        if table not in tables:
            return []
        out = []
        for row in con.execute(f'select * from "{table}" where "{col}" = ?', (thread_id,)):
            rec = {}
            for k in row.keys():
                v = row[k]
                rec[k] = v.hex() if isinstance(v, bytes) else v
            out.append(rec)
        return out

    res = {
        "threads": read("threads", "id"),
        "threadDynamicTools": read("thread_dynamic_tools", "thread_id"),
        "threadSpawnEdges": read("thread_spawn_edges", "parent_thread_id"),
    }
    con.close()
    return res


def session_snapshot(s, active_sid):
    kind = s["agent_kind"]
    snap = {
        "title": s["title"],
        "workspaceKind": s["workspace_kind"],
        "model": s["model"],
        "effort": s["effort"],
        "permissionMode": s["permission_mode"],
        "sdkSessionId": active_sid if kind in ("pi", "acp") or s["agent_device_id"] else (active_sid or s["sdk_session_id"]),
        "totalTokenUsage": s["total_token_usage"],
        "totalCostUsd": s["total_cost_usd"],
        "contextTokens": s["context_tokens"],
        "contextWindow": s["context_window"],
        "fastMode": bool(s["fast_mode"] or False),
        "planModeEnabled": bool(s["plan_mode_enabled"]),
        "agentKind": kind,
    }
    if kind == "acp":
        snap["providerId"] = s["provider_id"]
    chp = s["codex_history_has_product_prompt"]
    snap["codexHistoryHasProductPrompt"] = None if chp is None else bool(chp)
    snap["clearedAt"] = s["cleared_at"]
    snap["userSendAt"] = s["user_send_at"]
    snap["createdAt"] = s["created_at"]
    snap["updatedAt"] = s["updated_at"]
    return snap


def strip_meta_sid(agent_meta):
    if not agent_meta:
        return agent_meta
    try:
        meta = json.loads(agent_meta)
    except ValueError:
        return None
    if not isinstance(meta, dict):
        return None
    if not isinstance(meta.get("sdkSessionId"), str):
        return agent_meta
    del meta["sdkSessionId"]
    return js_compact(meta)


def build_bundle(con, s, claude_index):
    kind = s["agent_kind"]
    cond, params = ("and created_at > ?", [s["id"], s["cleared_at"]]) if s["cleared_at"] is not None else ("", [s["id"]])
    rows = [dict(r) for r in con.execute(
        f"select {MESSAGE_COLUMNS} from messages where session_id = ? {cond} order by created_at asc, id asc", params)]

    entries = []  # (path, bytes)
    refs = []
    sdk_ids = []
    active = None
    codex_state = None
    transcripts = []

    if kind == "acp":
        for r in rows:
            r["agentMeta"] = strip_meta_sid(r["agentMeta"])
            if r["role"] == "agent_switch":
                try:
                    c = json.loads(r["content"])
                    if isinstance(c, dict):
                        c["fromSdkSessionId"] = None
                        r["content"] = js_compact(c)
                except ValueError:
                    pass
    elif kind == "cc":
        ids = []
        if s["sdk_session_id"]:
            ids.append(s["sdk_session_id"])
        for r in rows:
            try:
                sid = json.loads(r["agentMeta"] or "null")
                sid = sid.get("sdkSessionId") if isinstance(sid, dict) else None
            except ValueError:
                sid = None
            if isinstance(sid, str) and sid.strip() and sid.strip() not in ids:
                ids.append(sid.strip())
        sdk_ids = ids
        active = s["sdk_session_id"]
        for sid in ids:
            p = claude_index.get(sid)
            if p and os.path.getsize(p) > 0:
                zp = f"transcripts/claude/{sid}.jsonl"
                with open(p, "rb") as f:
                    transcripts.append((zp, f.read()))
                refs.append({"sdkSessionId": sid, "path": zp})
            else:
                refs.append({"sdkSessionId": sid, "path": None})
    elif kind == "codex":
        active = s["sdk_session_id"]
        sdk_ids = [active] if active else []
        if active:
            loc = codex_location(active)
            if loc:
                codex_state = codex_state_rows(loc["sqliteHome"], active)
                rp = loc.get("path")
                if rp and os.path.isfile(rp) and os.path.getsize(rp) > 0:
                    zp = f"transcripts/codex/{os.path.basename(rp)}"
                    with open(rp, "rb") as f:
                        transcripts.append((zp, f.read()))
                    refs.append({"sdkSessionId": active, "path": zp})
                else:
                    refs.append({"sdkSessionId": active, "path": None})
            else:
                refs.append({"sdkSessionId": active, "path": None})
    else:
        raise SystemExit(f"unsupported agent kind {kind}")

    entries.append(("session.json", js_pretty(session_snapshot(s, active)).encode()))
    entries.append(("messages.jsonl", "\n".join(js_compact(r) for r in rows).encode()))
    entries.extend(transcripts)
    if codex_state is not None:
        entries.append(("codex-state/thread.json", js_pretty(codex_state).encode()))
    entries.append(("media-map.json", js_pretty({"entries": []}).encode()))

    found = sum(1 for r in refs if r["path"])
    fidelity = "db-only" if not refs or found == 0 else ("full" if found == len(refs) else "partial")
    bundle_version = MIN_READER["acp"] if kind == "acp" else MIN_READER["plain"]
    manifest = {
        "formatVersion": FORMAT_VERSION if kind == "acp" else bundle_version,
        "minReaderVersion": bundle_version,
        "appVersion": "0.0.0",
        "platform": "darwin",
        "exportedAt": dt.datetime.fromtimestamp(s["updated_at"] / 1000, dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "agentKind": kind,
        **({"providerId": s["provider_id"]} if kind == "acp" else {}),
        "title": s["title"],
        "workspaceKind": "dialogue" if s["workspace_kind"] == "dialogue" else "project",
        "originalWorkingDir": s["working_dir"],
        "sdkSessionIds": sdk_ids,
        "activeSdkSessionId": None if kind == "acp" else active,
        "exportFidelity": fidelity,
        "counts": {"messages": len(rows), "media": 0},
        "entries": [{"path": p, "bytes": len(b), "sha256": hashlib.sha256(b).hexdigest()} for p, b in entries],
        "transcripts": refs,
    }
    entries.append(("manifest.json", js_pretty(manifest).encode()))
    return entries, fidelity


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("db")
    ap.add_argument("out")
    ap.add_argument("--where", required=True, help="SQL condition on the sessions table")
    args = ap.parse_args()

    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    sessions = [dict(r) for r in con.execute(f"select * from sessions where {args.where} order by created_at, id")]
    claude_index = claude_transcript_index()
    os.makedirs(args.out, exist_ok=True)
    index = []
    for n, s in enumerate(sessions):
        entries, fidelity = build_bundle(con, s, claude_index)
        label = f"b{n:03d}"
        bdir = os.path.join(args.out, label)
        os.makedirs(bdir, exist_ok=True)
        for p, b in entries:
            fp = os.path.join(bdir, "files", p)
            os.makedirs(os.path.dirname(fp), exist_ok=True)
            with open(fp, "wb") as f:
                f.write(b)
        with open(os.path.join(bdir, "order.json"), "w") as f:
            json.dump([p for p, _ in entries], f, indent=1)
        index.append({
            "label": label, "sessionId": s["id"], "title": s["title"], "agentKind": s["agent_kind"],
            "model": s["model"], "fidelity": fidelity, "entries": len(entries),
            "bytes": sum(len(b) for _, b in entries),
        })
    with open(os.path.join(args.out, "index.json"), "w") as f:
        json.dump(index, f, indent=1, ensure_ascii=False)
    tot = sum(x["bytes"] for x in index)
    print(json.dumps({"bundles": len(index), "bytes": tot,
                      "fidelity": {k: sum(1 for x in index if x["fidelity"] == k) for k in ("full", "partial", "db-only")}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
