#!/usr/bin/env python3
"""Extract a de-identified real routing workload from a local Cindy database.

Reads only usage fields from ``messages.agent_meta`` (never message content) and writes
per-window JSON traces for the opt-routing-cost-sim question. Output must stay outside the
public eval-bank repository until the owner approves publishing it.

Usage:
  python3 -B scripts/extract-real-routing-trace.py <cindy.db> <out-dir> [--weeks 12]

Each turn record (arrays keep files small):
  [t, d, s, model, src, n, i, r, c, o, warmReal]
  t        arrival ms since the window's Monday 00:00 (local clock, so weekday/hour are real)
  d        service duration ms (turn wall time)
  s        session index within the window (first-appearance order; not reversible)
  model    canonical public model id
  src      real source label (generic ids such as codex-sub-2; account identifiers dropped)
  n        upstream requests in the turn
  i/r/c/o  uncached input, cache-read, cache-write and output tokens for the whole turn
  warmReal 1 when the real turn started on the same source within 5 minutes of the
           previous turn's end (used to split the turn-start prefix from in-turn volume)
"""

import argparse
import datetime as dt
import json
import os
import sqlite3
import sys
from collections import defaultdict

FIVE_MIN_MS = 5 * 60_000
# No model in the data accepts more than 1M context tokens; larger estimates come from
# turns whose request count is wrong, so the excess stays in-turn volume.
CONTEXT_CAP = 1_000_000
DAY_MS = 86_400_000

PREFIXES = ("byok-openai-codex/", "openai-codex/", "openai/", "anthropic/", "google/", "xai/")


def canonical_model(model, per_model):
    for cand in (model, per_model):
        if not cand or cand == "auto":
            continue
        m = cand
        for p in PREFIXES:
            if m.startswith(p):
                m = m[len(p):]
        if m.startswith("deepseek/"):
            m = m[len("deepseek/"):]
        return m
    return None


def family(model):
    if model.startswith("claude-"):
        return "anthropic"
    if model.startswith("gpt-"):
        return "openai"
    if model.startswith("gemini-"):
        return "google"
    if model.startswith("grok-"):
        return "xai"
    if model.startswith("deepseek"):
        return "deepseek"
    return None


class SourceNamer:
    """Maps real provider ids to generic labels in first-seen order."""

    def __init__(self):
        self.seen = {}
        self.counts = defaultdict(int)

    def label(self, provider_id, billing, fam):
        if provider_id in (None, ""):
            if fam == "google":
                provider_id, billing = "acp-google", "subscription"
            else:
                return None
        if provider_id == "xd":
            return "gateway"
        if provider_id.startswith("byok-"):
            return "byok-" + (fam or "unknown")
        if provider_id in self.seen:
            return self.seen[provider_id]
        if provider_id.startswith("anthropic"):
            base = "claude-sub"
        elif provider_id.startswith("openai"):
            base = "codex-sub"
        elif provider_id.startswith("xai"):
            base = "xai-sub"
        elif provider_id == "acp-google":
            base = "google-sub"
        elif billing == "subscription":
            base = (fam or "other") + "-sub"
        else:
            base = "payg-" + (fam or "other")
        self.counts[base] += 1
        name = f"{base}-{self.counts[base]}"
        self.seen[provider_id] = name
        return name


def local_monday(ms):
    d = dt.datetime.fromtimestamp(ms / 1000).astimezone()
    monday = (d - dt.timedelta(days=d.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    return int(monday.timestamp() * 1000)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("db")
    ap.add_argument("out")
    ap.add_argument("--weeks", type=int, default=12)
    args = ap.parse_args()

    now_ms = int(dt.datetime.now().timestamp() * 1000)
    since = now_ms - args.weeks * 7 * DAY_MS
    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    rows = con.execute(
        """
        select session_id, created_at,
          json_extract(agent_meta,'$.turnUsageDetails.model'),
          json_extract(agent_meta,'$.turnUsageDetails.perModelTokens[0].model'),
          json_extract(agent_meta,'$.turnUsageDetails.providerId'),
          json_extract(agent_meta,'$.turnUsageDetails.billingSource'),
          json_extract(agent_meta,'$.turnUsageDetails.inputTokens'),
          json_extract(agent_meta,'$.turnUsageDetails.cacheReadTokens'),
          json_extract(agent_meta,'$.turnUsageDetails.cacheCreateTokens'),
          json_extract(agent_meta,'$.turnUsageDetails.outputTokens'),
          json_extract(agent_meta,'$.turnUsageDetails.turnDurationMs'),
          json_extract(agent_meta,'$.turnUsageDetails.durationMs'),
          json_extract(agent_meta,'$.turnUsageDetails.trace.requests')
        from messages indexed by idx_messages_created_at
        where created_at >= ? and role = 'assistant'
          and json_extract(agent_meta,'$.turnUsageDetails.totalTokens') is not null
        order by created_at
        """,
        (since,),
    ).fetchall()

    namer = SourceNamer()
    skipped = defaultdict(int)
    turns = []
    last_model = {}
    for (sid, created, model, pm, prov, billing, i, r, c, o, tdur, dur, reqs) in rows:
        m = canonical_model(model, pm)
        if not m:
            # Older rows sometimes omit the model; the session kept using its previous one.
            m = last_model.get(sid)
        fam = family(m) if m else None
        if fam:
            last_model[sid] = m
        if not fam:
            skipped["unknown_model"] += 1
            continue
        i, r, c, o = (int(x or 0) for x in (i, r, c, o))
        if i + r + c + o <= 0:
            skipped["zero_tokens"] += 1
            continue
        d = int(tdur or dur or 0)
        d = max(1000, min(d, 4 * 3_600_000))
        turns.append({
            "sid": sid, "end": int(created), "start": int(created) - d, "d": d,
            "model": m, "fam": fam, "src": namer.label(prov, billing, fam),
            "n": int(reqs) if reqs else None, "i": i, "r": r, "c": c, "o": o,
        })

    # Order by arrival; fill unknown sources from the session's previous turn and
    # decide whether the real turn started warm (same source within 5 minutes).
    turns.sort(key=lambda t: (t["start"], t["end"]))
    last = {}
    for t in turns:
        prev = last.get(t["sid"])
        if t["src"] is None:
            t["src"] = prev["src"] if prev and prev["fam"] == t["fam"] else f"{t['fam']}-unknown"
        t["warm"] = int(bool(prev) and prev["src"] == t["src"] and 0 <= t["start"] - prev["end"] <= FIVE_MIN_MS)
        last[t["sid"]] = t

    if not turns:
        print("no turns", file=sys.stderr)
        return 1

    # Older rows lack the upstream request count. Impute it from the same model's
    # median output-per-request and context-per-request (geometric mean of both
    # estimates; on instrumented turns this lands within 2x of the truth ~90% of the time).
    def median(xs):
        xs = sorted(xs)
        return xs[len(xs) // 2] if xs else None

    known = [t for t in turns if t["n"]]
    per_model = defaultdict(lambda: ([], []))
    for t in known:
        outs, ctxs = per_model[t["model"]]
        outs.append(t["o"] / t["n"])
        ctxs.append((t["i"] + t["r"] + t["c"]) / t["n"])
    g_out = median([t["o"] / t["n"] for t in known]) or 300
    g_ctx = median([(t["i"] + t["r"] + t["c"]) / t["n"] for t in known]) or 50_000
    for t in turns:
        t["imputed"] = 0
        if t["n"]:
            continue
        outs, ctxs = per_model.get(t["model"], ([], []))
        k_out = median(outs) or g_out
        k_ctx = median(ctxs) or g_ctx
        est = ((max(1.0, t["o"] / max(k_out, 1)) * max(1.0, (t["i"] + t["r"] + t["c"]) / max(k_ctx, 1))) ** 0.5)
        t["n"] = int(min(500, max(1, round(est))))
        t["imputed"] = 1

    # Split each turn into the turn-start context P (what a warm cache from the previous
    # turn can cover) and the in-turn volume that is billed the same wherever the turn runs.
    # Context is assumed to grow linearly over the turn's n requests by the new content
    # (cache writes + uncached input + output). P comes out of the bucket it was billed in
    # for real: cache reads when the real turn started warm, cache writes / input when cold.
    for t in turns:
        n, i, r, c, o = t["n"], t["i"], t["r"], t["c"], t["o"]
        avg = (i + r + c) / n
        growth = (c + i + o) * (n - 1) / (2 * n)
        if t["warm"]:
            p = min(max(0.0, avg - growth), r, CONTEXT_CAP)
            t["P"], t["ri"], t["ci"], t["ii"] = int(p), r - int(p), c, i
        else:
            p = min(max(0.0, (avg - growth) / ((n + 1) / (2 * n))), c + i, CONTEXT_CAP)
            p = int(p)
            from_c = min(c, p)
            t["P"], t["ri"], t["ci"], t["ii"] = p, r, c - from_c, i - (p - from_c)

    # Split into consecutive 14-day windows aligned to local Monday 00:00.
    first_monday = local_monday(turns[0]["start"])
    windows = defaultdict(list)
    for t in turns:
        k = (t["start"] - first_monday) // (14 * DAY_MS)
        windows[k].append(t)

    os.makedirs(args.out, exist_ok=True)
    summary = {"generatedFrom": "local Cindy database (usage fields only)", "skipped": dict(skipped), "windows": []}
    for k in sorted(windows):
        ws = windows[k]
        w_start = first_monday + k * 14 * DAY_MS
        complete = w_start + 14 * DAY_MS <= now_ms
        sidx = {}
        recs = []
        for t in ws:
            s = sidx.setdefault(t["sid"], len(sidx))
            recs.append([t["start"] - w_start, t["d"], s, t["model"], t["P"], t["ri"], t["ci"], t["ii"], t["o"],
                         t["src"], t["warm"], t["n"], t["imputed"]])
        label = dt.datetime.fromtimestamp(w_start / 1000).astimezone().strftime("%Y-%m-%d")
        name = f"real-14d-{label}"
        with open(os.path.join(args.out, name + ".json"), "w") as f:
            json.dump({"name": name, "startWeekday": "Monday", "complete": complete, "turns": recs}, f, separators=(",", ":"))
        by_src = defaultdict(int)
        by_model = defaultdict(int)
        for t in ws:
            by_src[t["src"]] += 1
            by_model[t["model"]] += 1
        summary["windows"].append({
            "name": name, "complete": complete, "turns": len(recs), "sessions": len(sidx),
            "bySource": dict(sorted(by_src.items(), key=lambda kv: -kv[1])),
            "byModel": dict(sorted(by_model.items(), key=lambda kv: -kv[1])),
        })
    with open(os.path.join(args.out, "summary.json"), "w") as f:
        json.dump(summary, f, indent=1, ensure_ascii=False)
    print(json.dumps({"windows": [(w["name"], w["turns"], w["sessions"], w["complete"]) for w in summary["windows"]], "skipped": dict(skipped)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
