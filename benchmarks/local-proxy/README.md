# Reproduce the local proxy benchmark

From the root of a current kvdiff clone, regenerate the [README table](../../README.md#local-proxy-overhead) with Python 3.10+ and its standard library. This reads the CSVs offline.

~~~sh
python -X utf8 benchmarks/local-proxy/bench.py
~~~

[400 request pairs](pairs.csv) · [100 direct baseline requests](baseline.csv) · [SQLite sizes before and after each run](store.csv)

## Run the workload locally

Use a dedicated local llama.cpp server with timings enabled, the GGUF below and two unused loopback ports. The test sends **50,620 serial requests** including warmups and fill. Keep other clients off both ports. No model API key is needed.

These PowerShell commands use three terminals, each starting at the same repo root. Substitute the paths to your own server and model. In terminal 1, start the upstream and wait for it to load.

~~~powershell
$env:CUDA_VISIBLE_DEVICES = "0"
$server = "$HOME/.lmstudio/extensions/backends"
$env:PATH = "$server/vendor/win-llama-cuda12-vendor-v2;" + $env:PATH
& "$server/llama.cpp-win-x86_64-nvidia-cuda12-avx2-2.87.0/llama-server.exe" -m "C:/models/qwen2.5-0.5b-instruct-q4_k_m.gguf" --host 127.0.0.1 --port 19431 -c 512 -b 128 -ub 128 -t 2 -tb 2 -ngl 99 -np 1 --alias qwen-local --no-webui
~~~

In terminal 2, use Node 24 and npm to build the [measured release](https://github.com/flipcyde101/kvdiff/tree/v0.2.1) in a separate worktree once. Check that HEAD is c9b5cd715d04d0f7dab25386949df12a232c6d90.

~~~powershell
git worktree add --detach ../kvdiff-021 v0.2.1
Push-Location ../kvdiff-021
git rev-parse HEAD
npm ci --ignore-scripts
npm run build
Pop-Location
~~~

In that same terminal start the proxy. Use a fresh sibling directory for every experiment. Keep it private because the standard CLI writes dashboard credentials there. Leave both servers running until the test ends.

~~~powershell
$env:KVDIFF_HOME = (New-Item -ItemType Directory ../proxy-run-01 -ErrorAction Stop).FullName
node ../kvdiff-021/dist/cli.js serve --host 127.0.0.1 --port 19432 --db "$env:KVDIFF_HOME/log.db" --upstream-local http://127.0.0.1:19431
~~~

In terminal 3, run the client. Stop both servers with Ctrl+C after it finishes. The second command lets you inspect the saved results again.

~~~powershell
python -X utf8 benchmarks/local-proxy/bench.py --run ../proxy-run-01
python -X utf8 benchmarks/local-proxy/bench.py --read ../proxy-run-01
~~~

The client requires an empty store and creates new CSVs exclusively. If interrupted, keep partial files separate and start over with a fresh directory and fresh servers. The original launcher started the proxy after the direct baseline and suppressed two dashboard credential writes at startup. These instructions start it idle before warmup and use the standard CLI. The request body and timing boundaries are the same.

## What was measured

On January 1, 2027 we used a Dell G15 5515 in normal use, Ryzen 5 5600H, 32,874,748 KiB OS-visible RAM, RTX 3050 Laptop GPU and Windows 11 Home build 26300. Node 24.19.0, Python 3.14.10, LM Studio CUDA 12 backend 2.87.0, llama-server 1.1.1-dev build 1 (0980447), Qwen2.5-0.5B-Instruct Q4_K_M.

| File | SHA-256 |
|---|---|
| GGUF | 74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db |
| llama-server.exe | 11e611ab565137ded14fde87110d5ea3dd791c5898691e500d9ef639437e476c |
| dist/cli.js | 7fd2bc9c38d135e97bc807b64494645e70e4197a5c1c8c908c450026f8d3dfa0 |

Every POST to /v1/chat/completions used this body and had to return HTTP 200 and one token containing 4.

~~~json
{"model":"qwen-local","messages":[{"role":"user","content":"Reply only with the number 4."}],"tools":[],"temperature":0,"seed":42,"max_tokens":1,"stream":false,"cache_prompt":true}
~~~

1. Warm up with 20 direct requests. Two direct runs of 50 gave a pooled median of 5.75 ms, p95 of 6.32 ms and maximum of 6.98 ms.
2. At each target, reconnect both clients outside timing. Run 50 pairs direct first (DP), then reconnect and run 50 proxy first (PD). The second run starts 50 turns later. Time from HTTP submission through reading the entire response with perf_counter_ns. Decode JSON and verify writes outside timing.
3. Grow the same session with 49,700 additional proxy requests between targets. End at 50,100 logged turns. Store bytes sum database, WAL and shared-memory file lengths. The original store CSV also records the Windows GetCompressedFileSizeW sum.
4. Subtract direct nanoseconds from proxy nanoseconds within each pair, retaining negative values. Pool 100 pairs per level. Take the median, nearest-rank p95 and maximum before rounding to hundredths of a millisecond.

The [internal timer](https://github.com/flipcyde101/kvdiff/blob/v0.2.1/src/proxy/server.ts#L2224-L2285) includes upstream time and ends before persistence. In pairs.csv, residual_ms removes the difference in reported llama.cpp prompt and decode times from each paired difference. It still includes transport, scheduling and queueing. The test cannot isolate the cause of individual spikes.

An earlier attempt lost an idle direct connection at 1,000 turns. We discarded that attempt and restarted from an empty store with reconnection before each run. The published series had no per-request retries.
