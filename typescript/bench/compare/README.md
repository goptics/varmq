# varmq-ts vs in-process job queues

Same jobs, same concurrency, correctness check on every round.

Method:

- One child process per library: no other library's heap, GC or JIT state skews it (shared process measured varmq 2.9M vs 4.7M jobs/s isolated).
- Inside the child, [tinybench](https://github.com/tinylibs/tinybench) times each scenario: 1 warm-up round, then 10 rounds (bottleneck 5), GC before each round outside the timed call.
- One `Bench` per scenario: `Bench.run()` warms up every task before timing any, which put the sync scenario behind every other warm-up (p-limit sync 1.42M -> 0.80M/s).
- Table ranks by median round time. `mean ±` is the mean with its 95% confidence interval (tinybench `rme`). "within noise": the mean intervals of that row and the fastest overlap.
- fastq sync sets `drain` after the push loop. Set before it, fastq calls it after every inline job (200k calls), which made fastq 5.6x slower on Node (7.6M vs 42.6M/s) in earlier runs of this harness.
- Memory scenario is not tinybench (it measures time only): GC, queue N jobs behind one blocked job, GC, heap delta / N.

Libraries: p-queue 10.0.0, p-limit 7.3.3, fastq 1.20.3, async 3.2.6 (`async.queue`), bottleneck 2.19.5, `@goptics/varmq` (this repo, `dist/`). Harness: tinybench 6.2.4.

varmq uses `add()`: every job gets a handle, id, status and dedup.

```sh
cd bench/compare
npm install
npm run bench          # node --expose-gc run.mjs
npm run bench:bun      # bun run.mjs
node --expose-gc run.mjs --quick --only=varmq,p-queue   # 50k jobs, 5 rounds; prints only, keeps results/*.json
```

Scenarios:

- sync: 200k jobs added in a loop, sync handler, concurrency 8, wait for drain. fastq runs each job inside `push()` while a slot is free, so it queues nothing here: it measures a function call, the others a queue.
- queued: all 200k jobs added while the queue is paused, then resumed and drained. Every library stores and dispatches every job: the like-for-like queue test. p-limit and bottleneck have no pause; they queue every job anyway. fastq uses its promise API here: with the callback API a sync `cb` starts the next queued job in the same stack, and a 50k backlog throws `RangeError: Maximum call stack size exceeded`.
- async: same, handler does one `await`.
- results: caller keeps one promise per job and awaits all.
- io: 2,000 jobs sleeping 1 ms, concurrency 100. Ideal ~20 ms. Wake-up latency, not CPU.
- memory: jobs waiting behind one blocked job, heap bytes per waiting job.

Work per job differs. varmq gives each job an id, status, handle and metrics, and supports pause, stop, priority and durable storage behind the same API. fastq and async.queue are bare callback queues. p-limit has no queue object. bottleneck is a rate limiter on timers (~440 jobs/s at any load), so it runs 2,000 jobs in the CPU scenarios and is compared by throughput.

Raw numbers: `results/node.json`, `results/bun.json`. Linux, 2026-12-06.

## Node 22.23.2

### sync jobs added in a loop, wait for drain (fastq runs each one inside push(): no queueing)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 200,000 | 34.23M/s | 34.18M/s ± 2.9% | fastest |
| varmq | 200,000 | 5.53M/s | 5.35M/s ± 6.5% | 6.19x slower |
| async.queue | 200,000 | 3.87M/s | 3.71M/s ± 6.9% | 8.84x slower |
| p-limit | 200,000 | 1.54M/s | 1.53M/s ± 4.1% | 22.17x slower |
| p-queue | 200,000 | 729K/s | 728K/s ± 0.9% | 46.99x slower |
| bottleneck | 2,000 | 441/s | 445/s ± 2.1% | 77551.31x slower |

### queued burst: all jobs added while paused, then drained (sync handler; p-limit and bottleneck have no pause and queue every job anyway)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq | 200,000 | 5.59M/s | 5.52M/s ± 2.6% | fastest |
| async.queue | 200,000 | 3.59M/s | 3.54M/s ± 5.4% | 1.55x slower |
| p-limit | 200,000 | 1.52M/s | 1.52M/s ± 4.3% | 3.68x slower |
| fastq | 200,000 | 1.17M/s | 1.17M/s ± 4.0% | 4.75x slower |
| p-queue | 200,000 | 755K/s | 752K/s ± 2.4% | 7.40x slower |
| bottleneck | 2,000 | 439/s | 439/s ± 0.7% | 12715.16x slower |

### async jobs (one await each), wait for drain

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq | 200,000 | 3.70M/s | 3.78M/s ± 3.5% | fastest |
| async.queue | 200,000 | 2.99M/s | 2.92M/s ± 7.5% | 1.24x slower |
| p-limit | 200,000 | 1.28M/s | 1.29M/s ± 4.6% | 2.89x slower |
| fastq | 200,000 | 1.16M/s | 1.15M/s ± 1.2% | 3.20x slower |
| p-queue | 200,000 | 716K/s | 710K/s ± 2.7% | 5.17x slower |
| bottleneck | 2,000 | 438/s | 439/s ± 0.4% | 8441.66x slower |

### caller awaits every job's result

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq | 200,000 | 2.70M/s | 2.70M/s ± 4.3% | fastest |
| async.queue | 200,000 | 2.65M/s | 2.65M/s ± 3.7% | 1.02x slower, within noise |
| p-limit | 200,000 | 1.45M/s | 1.46M/s ± 3.6% | 1.87x slower |
| fastq | 200,000 | 1.07M/s | 1.07M/s ± 3.4% | 2.52x slower |
| p-queue | 200,000 | 707K/s | 701K/s ± 2.1% | 3.82x slower |
| bottleneck | 2,000 | 438/s | 435/s ± 1.6% | 6174.28x slower |

### 2,000 jobs sleeping 1 ms, concurrency 100 (ideal ~20 ms)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 2,000 | 85K/s | 83K/s ± 4.1% | fastest |
| p-limit | 2,000 | 79K/s | 78K/s ± 4.2% | 1.07x slower, within noise |
| async.queue | 2,000 | 75K/s | 75K/s ± 4.9% | 1.13x slower |
| varmq | 2,000 | 75K/s | 73K/s ± 5.8% | 1.14x slower |
| p-queue | 2,000 | 73K/s | 72K/s ± 3.2% | 1.17x slower |
| bottleneck | 2,000 | 436/s | 435/s ± 0.4% | 195.04x slower |

### Heap per waiting job (jobs queued behind one blocked job)

| library | bytes/job | vs smallest |
| --- | --- | --- |
| varmq | 98 | 1.00x |
| async.queue | 416 | 4.24x |
| fastq | 680 | 6.93x |
| p-limit | 771 | 7.85x |
| p-queue | 917 | 9.34x |
| bottleneck | 947 | 9.65x |

## Bun 1.4.4

### sync jobs added in a loop, wait for drain (fastq runs each one inside push(): no queueing)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 200,000 | 74.33M/s | 61.35M/s ± 23.0% | fastest |
| varmq | 200,000 | 8.98M/s | 9.14M/s ± 6.9% | 8.28x slower |
| async.queue | 200,000 | 3.06M/s | 3.10M/s ± 4.7% | 24.28x slower |
| p-limit | 200,000 | 2.24M/s | 2.25M/s ± 1.6% | 33.19x slower |
| p-queue | 200,000 | 651K/s | 650K/s ± 2.2% | 114.20x slower |
| bottleneck | 2,000 | 457/s | 460/s ± 1.7% | 162743.43x slower |

### queued burst: all jobs added while paused, then drained (sync handler; p-limit and bottleneck have no pause and queue every job anyway)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq | 200,000 | 9.28M/s | 8.87M/s ± 8.3% | fastest |
| fastq | 200,000 | 3.70M/s | 1.99M/s ± 49.5% | 2.50x slower |
| async.queue | 200,000 | 3.35M/s | 3.31M/s ± 5.4% | 2.77x slower |
| p-limit | 200,000 | 2.25M/s | 2.23M/s ± 2.5% | 4.12x slower |
| p-queue | 200,000 | 683K/s | 683K/s ± 1.1% | 13.58x slower |
| bottleneck | 2,000 | 457/s | 459/s ± 1.4% | 20313.32x slower |

### async jobs (one await each), wait for drain

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq | 200,000 | 5.59M/s | 5.50M/s ± 3.2% | fastest |
| fastq | 200,000 | 3.21M/s | 2.65M/s ± 52.1% | 1.74x slower |
| async.queue | 200,000 | 2.31M/s | 2.25M/s ± 6.8% | 2.42x slower |
| p-limit | 200,000 | 1.95M/s | 1.92M/s ± 3.3% | 2.87x slower |
| p-queue | 200,000 | 653K/s | 653K/s ± 0.9% | 8.56x slower |
| bottleneck | 2,000 | 469/s | 468/s ± 0.4% | 11916.09x slower |

### caller awaits every job's result

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 200,000 | 5.46M/s | 5.49M/s ± 4.0% | fastest |
| varmq | 200,000 | 4.36M/s | 4.11M/s ± 7.9% | 1.25x slower |
| async.queue | 200,000 | 2.78M/s | 2.75M/s ± 6.0% | 1.97x slower |
| p-limit | 200,000 | 2.39M/s | 2.39M/s ± 2.0% | 2.29x slower |
| p-queue | 200,000 | 647K/s | 645K/s ± 1.8% | 8.44x slower |
| bottleneck | 2,000 | 456/s | 456/s ± 0.6% | 11989.56x slower |

### 2,000 jobs sleeping 1 ms, concurrency 100 (ideal ~20 ms)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 2,000 | 95K/s | 95K/s ± 0.1% | fastest |
| p-queue | 2,000 | 94K/s | 94K/s ± 0.1% | 1.01x slower |
| async.queue | 2,000 | 94K/s | 94K/s ± 0.1% | 1.01x slower |
| p-limit | 2,000 | 94K/s | 94K/s ± 0.1% | 1.01x slower |
| varmq | 2,000 | 86K/s | 86K/s ± 1.6% | 1.10x slower |
| bottleneck | 2,000 | 457/s | 457/s ± 0.5% | 207.60x slower |

### Heap per waiting job (jobs queued behind one blocked job)

| library | bytes/job | vs smallest |
| --- | --- | --- |
| varmq | 92 | 1.00x |
| async.queue | 304 | 3.31x |
| fastq | 464 | 5.05x |
| p-limit | 556 | 6.05x |
| bottleneck | 802 | 8.74x |
| p-queue | 852 | 9.28x |

## Summary

- queued (like-for-like): varmq first on both runtimes (5.59M Node / 9.28M Bun). Next: async.queue 3.59M Node, fastq 3.70M Bun (±50%).
- sync loop: fastq first (34.2M Node, 74.3M Bun) because it runs each job inline and queues nothing. varmq never runs a handler inside `add()` (same as Go `Add`). varmq second (5.53M / 8.98M).
- async jobs: varmq first on both runtimes (3.70M / 5.59M).
- results: Node varmq first (2.70M; async.queue 2.65M within noise). Bun fastq first (5.46M); varmq second (4.36M).
- io: the 1 ms timer dominates. Node: all within 17%. Bun: varmq last of the promise queues, 10% behind (86K vs 94-95K/s); same gap in the previous run.
- Memory: varmq smallest (98 B Node / 92 B Bun per waiting job). Next async.queue 416 B / 304 B.
- varmq beats p-queue in every CPU scenario (4-14x).
