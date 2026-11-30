#!/usr/bin/env python3
"""Summarise a recorded scorebot stream (active or passive JSONL from the
capture worker): what goes out, what comes back, which socket.io event names
appear, how big they are, and one trimmed sample per event kind.

Usage: python3 -I scripts/sb-summary.py <file.jsonl> [--sample N] [--full-event NAME]
Reads only. Scratch tool.
"""
import json
import sys
from collections import Counter, OrderedDict


def main():
    path = sys.argv[1]
    sample_n = 260
    full_event = None
    args = sys.argv[3:]
    if '--sample' in args:
        sample_n = int(args[args.index('--sample') + 1])
    if '--full-event' in args:
        full_event = args[args.index('--full-event') + 1]
    kinds = Counter()
    events = Counter()
    sizes = {}
    samples = OrderedDict()
    dirs = Counter()
    posts = []
    n = 0
    with open(path, encoding='utf-8') as fh:
        for raw in fh:
            raw = raw.strip()
            if not raw:
                continue
            try:
                rec = json.loads(raw)
            except Exception:
                continue
            n += 1
            t = rec.get('t')
            dir_ = rec.get('dir')
            body = rec.get('body')
            if dir_ == 'out':
                b = body if isinstance(body, str) else (body or '')
                key = b[:60] if b else '(no body)'
                posts.append((t, rec.get('method'), key))
                kinds['out:' + (rec.get('method') or '?')] += 1
                continue
            if dir_ in ('ws-in', 'ws-out'):
                data = rec.get('data') or ''
                name = None
                if data.startswith('42'):
                    try:
                        arr = json.loads(data[2:])
                        name = arr[0] if isinstance(arr, list) and arr else '?'
                    except Exception:
                        name = '?'
                k = f'{dir_}:{data[:2]}:{name or ""}'
                kinds[k] += 1
                if name:
                    events[name] += 1
                continue
            if dir_ != 'in':
                kinds['other:' + str(dir_)] += 1
                continue
            b = body if isinstance(body, str) else ''
            if 'socket.io' not in (rec.get('url') or ''):
                kinds['in:non-socketio'] += 1
                continue
            for packet in b.split('\x1e'):
                if not packet:
                    continue
                if packet == '2':
                    kinds['in:ping'] += 1
                    continue
                if packet[0] in '03' and not packet.startswith('40'):
                    kinds['in:handshake/pong:' + packet[:1]] += 1
                    continue
                if packet.startswith('40'):
                    kinds['in:ns-connect'] += 1
                    continue
                if packet.startswith('42'):
                    try:
                        arr = json.loads(packet[2:])
                        name = arr[0]
                        payload = arr[1] if len(arr) > 1 else None
                    except Exception:
                        kinds['in:event-unparsable'] += 1
                        continue
                    events[name] += 1
                    sizes.setdefault(name, []).append(len(packet))
                    if name not in samples:
                        samples[name] = (t, packet[:sample_n])
                    if full_event and name == full_event:
                        print(f'--- FULL event {name} at t={t}ms ({len(packet)} chars)')
                        print(packet)
                    continue
                kinds['in:other:' + packet[:2]] += 1
    print(f'# {path}: {n} records')
    print('kinds:', dict(kinds))
    print('events:', dict(events))
    print('payload sizes (min/avg/max chars):')
    for name, sz in sizes.items():
        print(f'   {name:22s} n={len(sz):4d}  {min(sz)}/{sum(sz)//len(sz)}/{max(sz)}')
    print('outgoing (first 25):')
    for t, m, key in posts[:25]:
        print(f'   t={t} {m} {key}')
    print('first sample per event (trimmed):')
    for name, (t, text) in samples.items():
        print(f'--- {name} @t={t}ms\n    {text}')


if __name__ == '__main__':
    main()
