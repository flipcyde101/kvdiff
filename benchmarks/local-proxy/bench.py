"""Rebuild the README table offline or measure a fresh pair of local servers."""
import argparse
import csv
import http.client
import json
import sqlite3
import time
from contextlib import ExitStack
from math import ceil
from pathlib import Path
from statistics import median

TARGETS = (0, 1000, 10000, 50000)
COUNT = 50
BODY = json.dumps(dict(
    model="qwen-local", messages=[dict(role="user", content="Reply only with the number 4.")],
    tools=[], temperature=0, seed=42, max_tokens=1, stream=False, cache_prompt=True,
), separators=(",", ":")).encode()


def check(ok, message):
    if not ok:
        raise ValueError(message)


def ms(ns):
    # Pair medians can land on half a nanosecond. Round ties away from zero.
    hundredths = (int(abs(ns) * 2) + 10000) // 20000
    sign = "-" if ns < 0 and hundredths else ""
    return f"{sign}{hundredths // 100}.{hundredths % 100:02d}"


def stats(values):
    v = sorted(values)
    return " / ".join(ms(x) for x in (median(v), v[ceil(.95 * len(v)) - 1], v[-1]))


def report(folder):
    def read(name):
        with (folder / name).open(newline="") as f:
            return list(csv.DictReader(f))

    pairs, sizes = read("pairs.csv"), read("store.csv")
    check(len(pairs) == len(TARGETS) * 2 * COUNT, "Incomplete pair count")
    check(len(sizes) == len(TARGETS) * 4, "Incomplete store snapshots")
    print("| Starting turns by run | Store bytes at first start | Direct | Proxy | Paired Δ | Run 1 / 2 median Δ |")
    print("|---|---:|---:|---:|---:|---:|")
    for i, target in enumerate(TARGETS):
        snapshots = sizes[4*i:4*i+4]
        for j, s in enumerate(snapshots):
            expected = (target, j//2 + 1, ("before", "after")[j%2], target + ((j+1)//2)*COUNT)
            check((int(s["target"]), int(s["run"]), s["phase"], int(s["turns"])) == expected,
                  "Wrong snapshot order")
            check(sum(int(s[x+"_bytes"]) for x in ("db", "wal", "shm")) == int(s["total_bytes"]),
                  "Store size mismatch")
        size = int(snapshots[0]["total_bytes"])
        rows = pairs[2*i*COUNT:2*(i+1)*COUNT]
        direct, proxy, delta = [], [], []
        for j, row in enumerate(rows):
            run = j // COUNT + 1
            expected = (target, run, j % COUNT + 1, target + j + 1)
            check(tuple(int(row[k]) for k in ("target", "run", "pair", "turn")) == expected
                  and row["order"] == ("DP" if run == 1 else "PD"), "Unexpected pair")
            d, p = int(row["direct_ns"]), int(row["proxy_ns"])
            check(p - d == int(row["delta_ns"]) and min(d, p) > 0, "Bad timing")
            direct.append(d)
            proxy.append(p)
            delta.append(p - d)
        print(f"| {target:,} / {target+COUNT:,} | {size:,} | {stats(direct)} | {stats(proxy)} | "
              f"{stats(delta)} | {ms(median(delta[:COUNT]))} / {ms(median(delta[COUNT:]))} |")


def measure(client):
    start = time.perf_counter_ns()
    client.request("POST", "/v1/chat/completions", BODY, {"Content-Type": "application/json"})
    response = client.getresponse()
    data = response.read()
    elapsed = time.perf_counter_ns() - start
    check(response.status == 200, f"HTTP {response.status}")
    obj = json.loads(data)
    check(obj["usage"]["completion_tokens"] == 1 and obj["choices"][0]["message"]["content"] == "4",
          "Unexpected model output")
    return elapsed, obj["timings"]["prompt_ms"], obj["timings"]["predicted_ms"]


def run(folder, stack):
    path = folder.resolve() / "log.db"
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    stack.callback(db.close)
    check(db.execute("SELECT count(*) FROM turns").fetchone() == (0,), "Use a fresh proxy store")

    def table(name, columns):
        f = stack.enter_context((folder / name).open("x", newline=""))
        writer = csv.writer(f)
        writer.writerow(columns.split())
        return writer.writerow

    pair = table("pairs.csv", "target run pair order turn direct_ns proxy_ns delta_ns kvdiff_ms "
                 "direct_prompt_ms direct_eval_ms proxy_prompt_ms proxy_eval_ms residual_ms")
    base = table("baseline.csv", "run index direct_ns prompt_ms eval_ms")
    size = table("store.csv", "target run phase turns db_bytes wal_bytes shm_bytes total_bytes")

    def sync(n):
        for _ in range(100):
            if db.execute("SELECT max(id) FROM turns").fetchone()[0] == (n or None):
                return
            time.sleep(.01)
        raise RuntimeError(f"Expected turn {n}, check for missing or concurrent traffic")

    def snapshot(phase):
        sync(n)
        check(db.execute("SELECT count(*) FROM turns").fetchone() == (n,), "Unexpected log count")
        files = [path.with_name(path.name + s) for s in ("", "-wal", "-shm")]
        lengths = [p.stat().st_size if p.exists() else 0 for p in files]
        size([target, trial, phase, n, *lengths, sum(lengths)])

    direct, proxy = [http.client.HTTPConnection("127.0.0.1", port, timeout=30)
                     for port in (19431, 19432)]
    stack.callback(direct.close)
    stack.callback(proxy.close)
    for _ in range(20):
        measure(direct)
    for trial in (1, 2):
        for j in range(COUNT):
            base([trial, j+1, *measure(direct)])
    n = 0
    for target in TARGETS:
        while n < target:
            measure(proxy)
            n += 1
            if n % 1000 == 0:
                sync(n)
                print("Logged", n, flush=True)
        for trial in (1, 2):
            for client in (direct, proxy):
                client.close()
                client.connect()
            snapshot("before")
            for j in range(COUNT):
                if trial == 1:
                    a, b = measure(direct), measure(proxy)
                else:
                    b, a = measure(proxy), measure(direct)
                n += 1
                sync(n)
                k, status, provider = db.execute(
                    "SELECT latency_ms,status_code,provider FROM turns WHERE id=?", (n,)).fetchone()
                check(status == 200 and provider == "local-openai", "Unexpected proxy route")
                delta = b[0] - a[0]
                pair([target, trial, j+1, "DP" if trial == 1 else "PD", n, a[0], b[0], delta,
                      k, *a[1:], *b[1:], round(delta/1e6 - sum(b[1:]) + sum(a[1:]), 6)])
            snapshot("after")
    check(db.execute("SELECT count(*),count(DISTINCT session_id) FROM turns "
                     "WHERE status_code=200 AND provider='local-openai'").fetchone() == (n, 1),
          "Expected one successful local session")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--run", type=Path, help="folder with the fresh proxy log.db")
    group.add_argument("--read", type=Path, help="recalculate an existing run")
    args = parser.parse_args()
    if args.run:
        with ExitStack() as resources:
            run(args.run, resources)
    report(args.run or args.read or Path(__file__).parent)
