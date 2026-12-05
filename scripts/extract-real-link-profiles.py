#!/usr/bin/env python3
"""Turn Cindy Desktop device-link diagnostics into weak-network link profiles for
opt-relay-congestion-scheduler.

Usage:
  python3 -B scripts/extract-real-link-profiles.py <out-dir> <main-*.log> [<main-*.log> ...]

Reads only `device-link diagnostic` lines and only these fields: stage, relay round-trip time
(`transport.relayRttMs`), send size / attempts / time to ack, reply size and timing of slow
requests, concurrent peer counts, path (relay or direct) and the product channel name.
Timestamps become offsets inside a link; app instances and peer device ids become
`link-N` / `peer-N`. Nothing else from the log is kept, so the output carries no chat text,
paths, accounts or wall-clock times.

Per relay link (app instance x controller) it measures:
  - rtt p50 / p90 from relay round-trip samples
  - loss as the retransmitted share of sends (attempts - 1 over attempts)
  - stalls: sends whose current attempt waited >= max(1.5 s, 3 x rtt p50) for its ack;
    each becomes an outage of (wait - rtt p50) in the 60 s real window with the most stall time
  - capacity: p95 of the goodput seen on large (>= 32 KiB) replies, a lower bound of what the
    path carried (the product's own pacing limited these transfers)
  - message sizes: real send sizes on that link, small (<= 2 KiB) and large (>= 16 KiB);
    the bulk backlog uses real large sizes (up to a quarter of a controller's share) adding up to
    20 s of the measured capacity, split evenly between two controllers
  - concurrency: how many other controllers had bytes pending at the same time
Output: links.json (all measured links) and profiles.json (sim profiles for the busiest links).
"""

import datetime
import json
import math
import os
import statistics
import sys
from collections import defaultdict

MARK = 'device-link diagnostic '
MIN_SENDS = 150
WINDOW_MS = 60_000
BULK_LINK_SECONDS = 20  # bulk backlog = this many seconds of the link's measured capacity
# Interactive deadline (a no-starvation gate, not the score): the longest outage, plus waiting
# behind the whole bulk backlog sent DEADLINE_BULK_FACTOR times over, plus 8 s.
DEADLINE_BULK_FACTOR = 2


def parse(paths):
    seen = set()
    out = []
    for path in paths:
        with open(path, errors='replace') as f:
            for line in f:
                i = line.find(MARK)
                if i < 0 or not line.startswith('['):
                    continue
                try:
                    t = datetime.datetime.fromisoformat(line[1:line.index(']')]).timestamp() * 1000
                    d = json.loads(line[i + len(MARK):])
                except (ValueError, json.JSONDecodeError):
                    continue
                key = (d.get('instance'), d.get('event'), d.get('part'), d.get('stage'))
                if key in seen:
                    continue
                seen.add(key)
                d['_t'] = t
                out.append(d)
    out.sort(key=lambda d: d['_t'])
    return out


def q(values, p):
    if not values:
        return None
    s = sorted(values)
    return s[min(len(s) - 1, int(len(s) * p))]


def measure(recs):
    links = defaultdict(lambda: {'rtt': [], 'sends': [], 'replies': [], 'others': []})
    for d in recs:
        dst = d.get('dst')
        if not dst:
            continue
        link = links[(d.get('instance'), dst)]
        tr = d.get('transport') if isinstance(d.get('transport'), dict) else {}
        if tr.get('relayRttMs') is not None:
            link['rtt'].append(tr['relayRttMs'])
        if isinstance(tr.get('otherPeers'), list):
            link['others'].append(sum(1 for p in tr['otherPeers'] if (p or {}).get('pending')))
        stage = d.get('stage')
        if stage == 'send' and d.get('path') == 'relay' and d.get('outcome') == 'acked':
            link['sends'].append({
                't': d['_t'], 'bytes': d.get('bytes') or 0, 'attempts': d.get('attempts') or 1,
                'waitMs': d.get('currentAttemptToAckMs') or 0,
                'kind': (d.get('channel') or '').split(':', 1)[0],
            })
        if stage == 'request' and (d.get('replyBytes') or 0) >= 32 * 1024:
            rtt = tr.get('relayRttMs') or 300
            dur = (d.get('afterFirstWriteMs') or 0) - rtt
            if dur > 50:
                link['replies'].append(d['replyBytes'] * 8 / (dur / 1000))
    return links


def stalls_in_best_window(sends, rtt50):
    threshold = max(1500, 3 * rtt50)
    stalls = sorted((s['t'] - s['waitMs'], s['waitMs'] - rtt50) for s in sends if s['waitMs'] >= threshold)
    best, best_ms = [], 0
    for i, (start, _) in enumerate(stalls):
        window = [(s, d) for s, d in stalls[i:] if s < start + WINDOW_MS]
        total = sum(d for _, d in window)
        if total > best_ms:
            best, best_ms = window, total
    merged = []
    for s, d in best:
        e = s + d
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    base = merged[0][0] - 1500 if merged else 0
    return [[round(s - base), round(e - base)] for s, e in merged], len(stalls)


def summarize(links):
    rows = []
    for (instance, dst), link in links.items():
        sends = link['sends']
        if len(sends) < MIN_SENDS or len(link['rtt']) < 30:
            continue
        rtt50, rtt90 = q(link['rtt'], 0.5), q(link['rtt'], 0.9)
        attempts = sum(s['attempts'] for s in sends)
        outages, stall_count = stalls_in_best_window(sends, rtt50)
        span_h = max(1e-6, (sends[-1]['t'] - sends[0]['t']) / 3_600_000)
        rows.append({
            '_key': (instance, dst),
            'sends': len(sends), 'spanHours': round(span_h, 2),
            'rttP50Ms': rtt50, 'rttP90Ms': rtt90,
            'lossPct': round(100 * (attempts - len(sends)) / attempts, 3),
            'stallsPerHour': round(stall_count / span_h, 2),
            'worstWindowOutagesMs': outages,
            'capacityBps': round(q(link['replies'], 0.95)) if len(link['replies']) >= 5 else None,
            'smallSizes': [s['bytes'] for s in sends if 0 < s['bytes'] <= 2048],
            'largeSizes': [s['bytes'] for s in sends if s['bytes'] >= 16 * 1024],
            'concurrentPeersP75': q(link['others'], 0.75) or 0,
        })
    rows.sort(key=lambda r: -r['sends'])
    for n, r in enumerate(rows):
        r['link'] = f'link-{n}'
    return rows


def pick(values, count, salt):
    """Deterministic spread of `count` real values (by rank), no randomness needed."""
    s = sorted(values)
    if not s:
        return []
    return [s[(i * 7919 + salt) % len(s)] for i in range(count)]


def pick_until(values, total_bytes, salt):
    """Real sizes, picked like `pick`, until they add up to at least `total_bytes`."""
    s = sorted(values)
    out, i = [], 0
    while sum(out) < total_bytes:
        out.append(s[(i * 7919 + salt) % len(s)])
        i += 1
    return out


def profile(row, fallback_capacity):
    rtt50, rtt90 = row['rttP50Ms'], row['rttP90Ms']
    capacity = round(max(row['capacityBps'] or fallback_capacity, 256_000))
    queue = int(min(256_000, max(16_000, capacity / 8 * (rtt90 - rtt50) / 1000)))
    outages = row['worstWindowOutagesMs']
    longest = max((e - s for s, e in outages), default=0)
    horizon = max(5000, (outages[-1][1] + 1500) if outages else 0)
    peers_n = int(min(4, max(3, 2 + row['concurrentPeersP75'])))
    peers = [f'peer-{i}' for i in range(peers_n)]
    large = row['largeSizes'] or [32 * 1024]
    small = row['smallSizes'] or [512]
    per_controller = capacity / 8 * BULK_LINK_SECONDS / 2
    # Sizes up to a quarter of a controller's backlog, so no single message decides fairness.
    bulk_sizes = pick_until([b for b in large if b <= per_controller / 4] or [min(large)], per_controller, 1)
    # Three request waves across the profile; inside a wave each controller's messages are 1 ms
    # apart, so the two controllers' requests interleave instead of arriving as one block.
    waves = [0, round(horizon * 0.3), round(horizon * 0.6)]
    wave_of = [j * len(waves) // len(bulk_sizes) for j in range(len(bulk_sizes))]
    bulk_times = [waves[w] + (j - wave_of.index(w)) for j, w in enumerate(wave_of)]
    link = {
        'bitsPerSecond': capacity, 'propagationDelayMs': round(rtt50 / 2),
        'jitterMs': round(min(rtt50 / 2, max(1, (rtt90 - rtt50) / 2))), 'jitterFifo': True,
        'lossProb': round(row['lossPct'] / 100, 5), 'queueBytes': queue,
    }
    return {
        'name': row['link'],
        'seed': 7001 + int(row['link'].split('-')[1]),
        'source': {k: row[k] for k in ('sends', 'spanHours', 'rttP50Ms', 'rttP90Ms', 'lossPct', 'stallsPerHour', 'capacityBps')},
        'peers': peers,
        'downlink': {**link, 'outages': outages},
        'uplink': dict(link),
        # Two controllers pull the same real sizes at the same time (equal bytes per controller).
        'bulkPeers': [
            {'peerId': peers[i], 'streamId': 'bulk-0', 'messageSizes': list(bulk_sizes),
             'waveTimesMs': bulk_times}
            for i in range(2)
        ],
        'interactive': {
            'count': 120, 'sizes': pick(small, 120, 5),
            'deadlineMs': max(18_000, longest + 8_000 + DEADLINE_BULK_FACTOR * BULK_LINK_SECONDS * 1000),
            'windows': [[120, horizon]],
            'peers': [peers[i % peers_n] for i in (2, 3, 0, 2, 3, 1)][:6] if peers_n > 3 else [peers[2], peers[0], peers[2], peers[1]],
        },
    }


def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    out = sys.argv[1]
    rows = summarize(measure(parse(sys.argv[2:])))
    caps = [r['capacityBps'] for r in rows if r['capacityBps']]
    fallback = statistics.median(caps) if caps else 1_000_000
    os.makedirs(out, exist_ok=True)
    public_rows = [{k: v for k, v in r.items() if not k.startswith('_') and k not in ('smallSizes', 'largeSizes')} for r in rows]
    with open(os.path.join(out, 'links.json'), 'w') as f:
        json.dump(public_rows, f, indent=1)
    with open(os.path.join(out, 'profiles.json'), 'w') as f:
        json.dump([profile(r, fallback) for r in rows], f, indent=1)
    print(json.dumps({'links': len(rows), 'fallbackCapacityBps': round(fallback),
                      'summary': [{k: r[k] for k in ('link', 'sends', 'rttP50Ms', 'rttP90Ms', 'lossPct', 'stallsPerHour', 'capacityBps')}
                                  | {'outages': len(r['worstWindowOutagesMs'])} for r in rows]}, indent=1))


if __name__ == '__main__':
    main()
