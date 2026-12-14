"""Read and replay typing_record_v1 files (standard library only).

  python3 typing_records.py FILE.jsonl ...             check the records and list them
  python3 typing_records.py --play ID FILE.jsonl ...   replay one prompt at its real speed (ID prefix is enough)

In code:  for r in load(paths): text_at(r, 3000)  ->  what stood in the editor 3 s after the first key
"""
import argparse
import json
import sys
import time


def load(paths):
    for p in paths:
        with open(p, encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    yield json.loads(line)


def states(record):
    """Yields (t_ms, text) after every edit."""
    text = []
    for e in record["typing"]["events"]:
        text[e["pos"]:e["pos"] + e["del"]] = e["ins"]
        yield e["t"], "".join(text)


def text_at(record, t_ms):
    out = ""
    for t, text in states(record):
        if t > t_ms:
            break
        out = text
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="+")
    ap.add_argument("--play", metavar="ID")
    ap.add_argument("--speed", type=float, default=1)
    a = ap.parse_args()
    records = list(load(a.files))
    if a.play:
        r = next((r for r in records if r["id"].startswith(a.play)), None)
        if r is None:
            sys.exit(f"no record {a.play}")
        last = 0
        for t, text in states(r):
            time.sleep((t - last) / 1000 / a.speed)
            last = t
            print(f"\x1b[2J\x1b[H[{t / 1000:6.1f} s] {text}", flush=True)
        return
    bad = 0
    print("id        person      typing_s  typed  deleted  pasted  max_pause_s  tools  answer_s  status       prompt")
    for r in records:
        k, ans = r["typing"], r["answer"]
        final = ""
        for _, final in states(r):
            pass
        ok = k["replay_ok"] and final.strip() == r["prompt"]
        bad += not ok
        times = [e["t"] for e in k["events"]] + [k["submit_ms"]]
        pause = max((y - x for x, y in zip(times, times[1:])), default=0) / 1000
        tools = sum(s["kind"] == "tool" for s in ans["steps"])
        end = "-" if ans["end_s"] is None else f"{ans['end_s']:.1f}"
        print(f"{r['id'][:8]}  {r['participant']:<10}  {k['submit_ms'] / 1000:8.1f}  {k['typed_chars']:5}  {k['deleted_chars']:7}"
              f"  {k['pasted_chars']:6}  {pause:11.1f}  {tools:5}  {end:>8}  {ans['status']:<11}  "
              f"{'' if ok else '[REPLAY MISMATCH] '}{r['prompt'][:60]!r}")
    print(f"{len(records)} records, {bad} do not replay to the submitted prompt")
    sys.exit(bool(bad))


if __name__ == "__main__":
    main()
