#!/usr/bin/env python3
"""Deep-dive into recorded scorebot frames (passive or active JSONL): full
shapes of every socket.io event, log event-type histogram and samples,
scoreboard frame cadence.

Usage: python3 -I scripts/sb-deep.py <file.jsonl> [--session S] [--max N]
Scratch tool; reads only.
"""
import json
import sys
from collections import Counter, OrderedDict


def events(path, session=None):
    with open(path, encoding='utf-8') as fh:
        for raw in fh:
            raw = raw.strip()
            if not raw:
                continue
            try:
                rec = json.loads(raw)
            except Exception:
                continue
            if session and rec.get('session') != session:
                continue
            t = rec.get('t')
            frames = []
            if rec.get('dir') == 'ws-in':
                frames = [rec.get('data') or '']
            elif rec.get('dir') == 'in' and isinstance(rec.get('body'), str) and 'socket.io' in (rec.get('url') or ''):
                frames = rec['body'].split('\x1e')
            for fr in frames:
                if fr.startswith('42'):
                    try:
                        arr = json.loads(fr[2:])
                    except Exception:
                        continue
                    if isinstance(arr, list) and len(arr) >= 2:
                        yield t, arr[0], arr[1], len(fr)


def trunc(v, n):
    s = json.dumps(v, ensure_ascii=False)
    return s if len(s) <= n else s[:n] + f'…(+{len(s) - n})'


def main():
    args = sys.argv[1:]
    path = args[0]
    session = args[args.index('--session') + 1] if '--session' in args else None
    mx = int(args[args.index('--max') + 1]) if '--max' in args else 1400
    per = OrderedDict()
    for t, name, payload, size in events(path, session):
        per.setdefault(name, []).append((t, payload, size))
    print(f'# {path}  session={session}')
    for name, items in per.items():
        ts = [i[0] for i in items]
        print(f'\n================ {name}: {len(items)} frames, t {ts[0]}..{ts[-1]}ms, sizes {min(i[2] for i in items)}..{max(i[2] for i in items)}')
        t0, p0, _ = items[0]
        if name == 'scoreboard':
            print('top-level keys:', list(p0.keys()))
            for side in ('TERRORIST', 'CT'):
                arr = p0.get(side) or []
                print(f'  {side}: {len(arr)} players; keys of player[0]:', list(arr[0].keys()) if arr else None)
                if arr:
                    print('  player[0] =', trunc(arr[0], mx))
            for k, v in p0.items():
                if k not in ('TERRORIST', 'CT'):
                    print(f'  {k} =', trunc(v, 500))
            # cadence + is every frame a full snapshot?
            gaps = [b - a for a, b in zip(ts, ts[1:])]
            counts = Counter((len(p.get('TERRORIST') or []), len(p.get('CT') or [])) for _, p, _ in items)
            print(f'  cadence: median gap {sorted(gaps)[len(gaps) // 2] if gaps else "-"}ms; players per frame (T,CT): {dict(counts)}')
            weapons = Counter()
            for _, p, _ in items:
                for side in ('TERRORIST', 'CT'):
                    for pl in p.get(side) or []:
                        weapons[(pl.get('primaryWeapon'), bool(pl.get('kevlar')), bool(pl.get('helmet')), pl.get('hasDefusekit'))] += 1
            print('  (primaryWeapon, kevlar, helmet, defuse) seen:', dict(weapons.most_common(14)))
        elif name == 'log':
            log = p0.get('log') if isinstance(p0, dict) else None
            if log is None and isinstance(p0, str):
                log = json.loads(p0).get('log')
            print('first frame: payload type', type(p0).__name__, '· items', len(log) if log else None)
            if log:
                hist = Counter(list(it.keys())[0] if isinstance(it, dict) else '?' for it in log)
                print('  event types in first frame:', dict(hist.most_common()))
                seen = set()
                for it in log:
                    k = list(it.keys())[0]
                    if k not in seen:
                        seen.add(k)
                        print(f'  sample {k} =', trunc(it, 420))
                    if len(seen) >= 14:
                        break
                # direction: do RoundEnd totals grow or shrink along the array?
                ends = [it['RoundEnd'].get('counterTerroristScore', 0) + it['RoundEnd'].get('terroristScore', 0)
                        for it in log if 'RoundEnd' in it and isinstance(it['RoundEnd'], dict)]
                print('  RoundEnd totals along array (first 12):', ends[:12], '→ last 6:', ends[-6:])
            for t, p, size in items[1:6]:
                inner = p.get('log') if isinstance(p, dict) else (json.loads(p).get('log') if isinstance(p, str) else None)
                kinds = Counter(list(it.keys())[0] for it in (inner or []))
                print(f'  later frame @t={t}: {size} chars, {len(inner or [])} items, types {dict(kinds)}; first item {trunc((inner or [None])[0], 300)}')
        elif name == 'score':
            print(json.dumps(p0, indent=1)[:mx])
        else:
            print('sample =', trunc(p0, mx))


if __name__ == '__main__':
    main()
