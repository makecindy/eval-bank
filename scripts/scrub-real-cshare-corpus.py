#!/usr/bin/env python3
"""De-identify bundles produced by build-real-cshare-corpus.py before they can be published.

Policy (see docs of the opt-cshare-compression question):

1. Harness-injected instruction text is replaced line by line with surrogate text of the same
   shape (every line of a confirmed prompt field, short ones included; elsewhere only lines of at
   least 16 characters that also occur in a prompt field). This covers system / developer prompts, tool and skill listings, injected session
   context and environment reminders, for every engine. These blocks carry the owner's private
   context (memory index, installed plugins, e-mail) and third-party prompt text that is not ours
   to publish. A surrogate line keeps the original's length, whitespace, punctuation and script
   (ASCII words stay ASCII words of the same length, CJK stays CJK, digits stay digits) and is
   seeded by a keyed hash of the whole line, so identical lines stay identical everywhere (the
   redundancy a compressor can exploit is preserved) while nothing of the content is recoverable.
2. Model output, tool calls and results, and the task prompts are kept verbatim, except that
   local paths, the OS user name, e-mail addresses and account identifiers are rewritten to
   neutral values of the same shape.
3. A deny-list scan runs at the end; any remaining hit fails the run.

The key file must stay private (outside the repository). The surrogate vocabulary comes from
public Cindy documentation so surrogate text has realistic word and character statistics.

Usage:
  python3 -B scripts/scrub-real-cshare-corpus.py <raw-dir> <out-dir> --key-file <private-key> \
      --vocab-repo <cindy checkout> [--vocab-ref origin/main] --deny-file <private-deny-list>
"""

import argparse
import collections
import hashlib
import hmac
import io
import json
import os
import random
import re
import subprocess
import sys
import tarfile

MIN_LINE = 16

CLAUDE_HARNESS_ATTACHMENTS = {
    "prompt_snapshot", "skill_listing", "deferred_tools_delta", "agent_listing_delta",
    "session_context", "environment", "model", "auto_mode", "silent_turn_reminder",
    "total_tokens_reminder", "task_reminder", "credential_org", "date", "thinking_drop",
}

ASCII_WORD = re.compile(r"[A-Za-z]+")
TOKEN = re.compile(r"[A-Za-z]+|[0-9]+|[㐀-鿿豈-﫿]|.", re.S)


# --------------------------------------------------------------------------- vocabulary

def load_vocab(repo, ref, deny=()):
    """Word-length buckets and CJK characters with frequencies from public Cindy docs.

    Words matching the deny list are dropped so the final deny scan only reports real leaks."""
    data = subprocess.run(["git", "-C", repo, "archive", ref, "docs"], check=True, capture_output=True).stdout
    words = collections.Counter()
    cjk = collections.Counter()
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        for m in tar.getmembers():
            if not m.isfile() or not m.name.endswith(".md"):
                continue
            text = tar.extractfile(m).read().decode("utf-8", "replace")
            for w in ASCII_WORD.findall(text):
                w = w.lower()
                if not any(rx.search(w) for rx in deny):
                    words[w] += 1
            for ch in text:
                if "一" <= ch <= "鿿":
                    cjk[ch] += 1
    by_len = collections.defaultdict(list)
    for w, c in words.items():
        if 1 <= len(w) <= 24:
            by_len[len(w)].append((w, c))
    buckets = {}
    for n, items in by_len.items():
        items.sort(key=lambda x: (-x[1], x[0]))
        items = items[:400]
        buckets[n] = ([w for w, _ in items], list(_cum([c for _, c in items])))
    chars = sorted(cjk.items(), key=lambda x: (-x[1], x[0]))[:1500]
    return buckets, ([c for c, _ in chars], list(_cum([n for _, n in chars])))


def _cum(xs):
    s = 0
    for x in xs:
        s += x
        yield s


def _pick(rng, table):
    items, cum = table
    r = rng.random() * cum[-1]
    lo, hi = 0, len(cum) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if cum[mid] < r:
            lo = mid + 1
        else:
            hi = mid
    return items[lo]


class Surrogate:
    def __init__(self, key, vocab):
        self.key = key
        self.words, self.cjk = vocab
        self.cache = {}

    def word(self, rng, n):
        if n in self.words:
            return _pick(rng, self.words[n])
        # Longer than any vocabulary word: concatenate shorter words (lengths 1..8 always exist).
        out = ""
        while len(out) < n:
            out += _pick(rng, self.words[min(8, n - len(out))])
        return out

    def line(self, text):
        got = self.cache.get(text)
        if got is not None:
            return got
        rng = random.Random(hmac.new(self.key, text.encode("utf-8"), hashlib.sha256).digest())
        out = []
        for tok in TOKEN.findall(text):
            c = tok[0]
            if c.isascii() and c.isalpha():
                w = self.word(rng, len(tok))
                if tok.isupper() and len(tok) > 1:
                    w = w.upper()
                elif c.isupper():
                    w = w[0].upper() + w[1:]
                out.append(w)
            elif c.isdigit():
                out.append("".join(str(rng.randrange(10)) for _ in tok))
            elif "㐀" <= c <= "鿿" or "豈" <= c <= "﫿":
                out.append(_pick(rng, self.cjk))
            elif c.isalpha():
                # Other scripts (kana, hangul, accented letters): neutral ASCII letter.
                out.append(rng.choice("etaoinshr"))
            else:
                out.append(tok)
        got = "".join(out)
        self.cache[text] = got
        return got


# --------------------------------------------------------------------------- harness lines

def strings(x, keys=None):
    if isinstance(x, dict):
        for k, v in x.items():
            if keys is None or k in keys or isinstance(v, (dict, list)):
                yield from strings(v, keys)
    elif isinstance(x, list):
        for v in x:
            yield from strings(v, keys)
    elif isinstance(x, str):
        yield x


def harness_strings(engine, rec):
    if engine == "claude":
        t = rec.get("type")
        if t == "attachment" and rec.get("attachment", {}).get("type") in CLAUDE_HARNESS_ATTACHMENTS:
            yield from strings(rec.get("attachment"))
            yield from strings(rec.get("rendered"))
        elif t == "api-request-shape":
            yield from strings(rec.get("shape", {}).get("system"), {"text"})
            yield from strings(rec.get("shape", {}).get("tools"), {"description"})
    elif engine == "codex":
        t = rec.get("type")
        p = rec.get("payload") or {}
        if t == "session_meta":
            yield from strings(p.get("base_instructions"))
            yield from strings(p.get("dynamic_tools"), {"description"})
        elif t == "response_item" and p.get("type") == "message" and p.get("role") == "developer":
            yield from strings(p.get("content"), {"text"})
        elif t == "response_item" and p.get("type") == "additional_tools":
            yield from strings(p.get("tools"), {"description"})
        elif t == "world_state":
            yield from strings(p.get("state"), {"body", "description", "text", "content"})
        elif t == "turn_context":
            yield from strings(p, {"developer_instructions", "user_instructions", "base_instructions"})


def collect_harness_lines(raw, only):
    """Lines (>= MIN_LINE) to replace wherever they appear, and the whole harness strings.

    A whole harness string that is multi-line or at least MIN_LINE long is replaced line by line
    including its short lines (headings, ids, versions); short lines elsewhere stay untouched so
    ordinary text such as `}` or `high` is not rewritten across the corpus."""
    lines = set()
    blocks = set()
    for b in sorted(os.listdir(raw)):
        if only and b not in only:
            continue
        tdir = os.path.join(raw, b, "files", "transcripts")
        if not os.path.isdir(tdir):
            continue
        for engine in os.listdir(tdir):
            for fn in os.listdir(os.path.join(tdir, engine)):
                with open(os.path.join(tdir, engine, fn), encoding="utf-8") as f:
                    for l in f:
                        if not l.strip():
                            continue
                        for s in harness_strings(engine, json.loads(l)):
                            if "\n" in s or len(s) >= MIN_LINE:
                                blocks.add(s)
                            for line in s.split("\n"):
                                if len(line) >= MIN_LINE:
                                    lines.add(line)
    return lines, blocks


def replace_lines(s, harness, sur, stats):
    lines, blocks = harness
    whole = s in blocks
    parts = s.split("\n")
    changed = False
    for i, line in enumerate(parts):
        if (whole and line.strip()) or (len(line) >= MIN_LINE and line in lines):
            parts[i] = sur.line(line)
            changed = True
            stats["harness_lines"] += 1
    if not changed:
        return s
    return "\n".join(parts)


def scrub_value(x, harness, sur, stats):
    if isinstance(x, dict):
        return {k: scrub_value(v, harness, sur, stats) for k, v in x.items()}
    if isinstance(x, list):
        return [scrub_value(v, harness, sur, stats) for v in x]
    if isinstance(x, str):
        st = x.lstrip()
        if st[:1] in ("{", "[") and len(x) > 2:
            try:
                inner = json.loads(x)
            except ValueError:
                inner = None
            if isinstance(inner, (dict, list)) and json.dumps(inner, ensure_ascii=False, separators=(",", ":")) == x:
                return json.dumps(scrub_value(inner, harness, sur, stats), ensure_ascii=False, separators=(",", ":"))
        return replace_lines(x, harness, sur, stats)
    return x


# --------------------------------------------------------------------------- identifiers

class Pseudonyms:
    def __init__(self, key):
        self.key = key
        self.map = {}

    def same_shape(self, value, alphabet):
        got = self.map.get(value)
        if got:
            return got
        rng = random.Random(hmac.new(self.key, b"id:" + value.encode(), hashlib.sha256).digest())
        out = []
        for ch in value:
            if ch in "-_./:@":
                out.append(ch)
            elif ch.isdigit() and alphabet == "hex":
                out.append(rng.choice("0123456789abcdef"))
            elif alphabet == "hex":
                out.append(rng.choice("0123456789abcdef") if ch in "abcdef" else ch)
            else:
                out.append(rng.choice("abcdefghijklmnopqrstuvwxyz0123456789") if ch.islower() or ch.isdigit()
                           else rng.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ") if ch.isupper() else ch)
        got = "".join(out)
        self.map[value] = got
        return got


ID_FIELDS = {"accountUuid", "organizationUuid", "creator_account_id", "creator_user_id"}
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
SAFE_EMAIL_DOMAINS = re.compile(r"(?i)(^|\.)(example\.(com|org|net)|a\.com|b\.com|test|localhost|invalid)$")


def collect_ids(raw):
    # Identifiers are collected from every bundle so a subset run still knows them all.
    ids = set()
    for dp, _, fns in os.walk(raw):
        for fn in fns:
            if not fn.endswith((".jsonl", ".json")):
                continue
            with open(os.path.join(dp, fn), encoding="utf-8") as f:
                for l in f if fn.endswith(".jsonl") else [f.read()]:
                    if not l.strip():
                        continue
                    try:
                        rec = json.loads(l)
                    except ValueError:
                        continue
                    stack = [rec]
                    while stack:
                        x = stack.pop()
                        if isinstance(x, dict):
                            for k, v in x.items():
                                if k in ID_FIELDS and isinstance(v, str) and v:
                                    ids.add(v)
                                stack.append(v)
                        elif isinstance(x, list):
                            stack.extend(x)
    return ids


def byte_rules(ids, pseudo):
    rules = []
    for v in sorted(ids, key=len, reverse=True):
        rules.append((re.compile(re.escape(v)), lambda m: pseudo.same_shape(m.group(0), "alnum")))
    # macOS per-user temp root, in path form and in Claude's dash-encoded project dir form.
    rules.append((re.compile(r"(var[-/]folders[-/])([a-z0-9_]{2})([-/])([a-z0-9_]{24,40})"),
                  lambda m: m.group(1) + pseudo.same_shape(m.group(2), "alnum") + m.group(3) + pseudo.same_shape(m.group(4), "alnum")))
    # Same temp root when a preview cut the path before "var/folders".
    rules.append((re.compile(r"([-/])([a-z0-9_]{2})([-/])([a-z0-9_]{28,32})(?=[-/]T[-/])"),
                  lambda m: m.group(1) + pseudo.same_shape(m.group(2), "alnum") + m.group(3) + pseudo.same_shape(m.group(4), "alnum")))
    # Cindy per-owner data directory.
    rules.append((re.compile(r"(owners[/\\-]+)([0-9a-f]{16,64})"),
                  lambda m: m.group(1) + pseudo.same_shape(m.group(2), "hex")))
    # Per-account engine homes (owner hash, account uuid, provider hash).
    rules.append((re.compile(r"((?:claude-)?cindy-)([0-9a-f]{12})(-)([0-9a-f-]{36})"),
                  lambda m: m.group(1) + pseudo.same_shape(m.group(2), "hex") + m.group(3) + pseudo.same_shape(m.group(4), "hex")))
    rules.append((re.compile(r"(codex-accounts[/\\-]+)([0-9a-f]{64})"),
                  lambda m: m.group(1) + pseudo.same_shape(m.group(2), "hex")))
    rules.append((re.compile(r"\b((?:openai|anthropic|claude|codex)-)([0-9a-f]{8})\b"),
                  lambda m: m.group(1) + pseudo.same_shape(m.group(2), "hex")))
    return rules


def apply_text_rules(text, rules, user, stats):
    for rx, fn in rules:
        text, n = rx.subn(fn, text)
        stats["ids"] += n
    # Home directory and the OS user name (same length replacement keeps shapes stable).
    repl = "u" * len(user) if len(user) != 4 else "user"
    text, n1 = re.subn(rf"(/Users/|-Users-|/home/){re.escape(user)}(?=[/\\\"'\s-]|$)", rf"\g<1>{repl}", text)
    text, n2 = re.subn(rf"(?<=\s){re.escape(user)}(?=\s+(staff|wheel|admin)\b)", repl, text)
    stats["paths"] += n1 + n2

    # The owner's time zone is location data; neutralize it.
    text, n3 = re.subn(r'("timezone":"|<timezone>)[A-Za-z_]+/[A-Za-z_/+-]+', r"\g<1>Etc/UTC", text)
    stats["timezones"] += n3

    def email(m):
        addr = m.group(0)
        dom = addr.rsplit("@", 1)[1]
        if SAFE_EMAIL_DOMAINS.search(dom):
            return addr
        stats["emails"] += 1
        return "user@example.com"

    return EMAIL.sub(email, text)


# --------------------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("raw")
    ap.add_argument("out")
    ap.add_argument("--key-file", required=True)
    ap.add_argument("--vocab-repo", required=True)
    ap.add_argument("--vocab-ref", default="origin/main")
    ap.add_argument("--deny-file", required=True, help="one regex per line; private, not committed")
    ap.add_argument("--os-user", default=os.environ.get("USER", ""))
    ap.add_argument("--bundles", default="", help="comma-separated bundle labels (default: all)")
    args = ap.parse_args()
    only = set(filter(None, args.bundles.split(",")))

    with open(args.key_file, "rb") as f:
        key = f.read().strip()
    if len(key) < 32:
        raise SystemExit("key file must hold at least 32 bytes")
    with open(args.deny_file, encoding="utf-8") as f:
        deny = [re.compile(l.rstrip("\n")) for l in f if l.strip() and not l.startswith("#")]

    sur = Surrogate(key, load_vocab(args.vocab_repo, args.vocab_ref, deny))
    harness = collect_harness_lines(args.raw, only)
    pseudo = Pseudonyms(key)
    rules = byte_rules(collect_ids(args.raw), pseudo)
    stats = collections.Counter()
    stats["harness_distinct_lines"] = len(harness[0])
    stats["harness_blocks"] = len(harness[1])

    for b in sorted(os.listdir(args.raw)):
        src = os.path.join(args.raw, b)
        if not os.path.isdir(src) or (only and b not in only):
            continue
        with open(os.path.join(src, "order.json")) as f:
            order = json.load(f)
        files = {}
        for rel in order:
            with open(os.path.join(src, "files", rel), "rb") as f:
                data = f.read()
            if rel == "manifest.json":
                files[rel] = data
                continue
            text = data.decode("utf-8")
            if rel.endswith(".jsonl"):
                out = []
                for l in text.split("\n"):
                    if l.strip():
                        rec = json.loads(l)
                        new = scrub_value(rec, harness, sur, stats)
                        if new != rec:
                            l = json.dumps(new, ensure_ascii=False, separators=(",", ":"))
                    out.append(l)
                text = "\n".join(out)
            elif rel.endswith(".json"):
                rec = json.loads(text)
                new = scrub_value(rec, harness, sur, stats)
                if new != rec:
                    text = json.dumps(new, ensure_ascii=False, indent=2)
            files[rel] = apply_text_rules(text, rules, args.os_user, stats).encode("utf-8")

        manifest = json.loads(apply_text_rules(files["manifest.json"].decode("utf-8"), rules, args.os_user, stats))
        manifest["entries"] = [
            {"path": rel, "bytes": len(files[rel]), "sha256": hashlib.sha256(files[rel]).hexdigest()}
            for rel in order if rel != "manifest.json"
        ]
        files["manifest.json"] = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")

        dst = os.path.join(args.out, b)
        for rel in order:
            fp = os.path.join(dst, "files", rel)
            os.makedirs(os.path.dirname(fp), exist_ok=True)
            with open(fp, "wb") as f:
                f.write(files[rel])
        with open(os.path.join(dst, "order.json"), "w") as f:
            json.dump(order, f, indent=1)

    # Deny-list gate over everything written.
    hits = collections.Counter()
    for dp, _, fns in os.walk(args.out):
        for fn in fns:
            with open(os.path.join(dp, fn), encoding="utf-8", errors="replace") as f:
                text = f.read()
            for rx in deny:
                n = len(rx.findall(text))
                if n:
                    hits[rx.pattern] += n
    report = {"stats": dict(stats), "denyHits": dict(hits)}
    print(json.dumps(report, ensure_ascii=False, indent=1))
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main())
