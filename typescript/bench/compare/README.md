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

varmq has two rows. `varmq` uses `add()`: every job gets a handle, id, status and dedup. `varmq (push)` uses `push()`: fire-and-forget, payload only, no handle or id, so it has no results row.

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

Raw numbers: `results/node.json`, `results/bun.json`. Linux, 2026-12-04.

## Node 22.23.2

### sync jobs added in a loop, wait for drain (fastq runs each one inside push(): no queueing)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 200,000 | 34.87M/s | 34.81M/s ± 0.8% | fastest |
| varmq (push) | 200,000 | 8.72M/s | 8.55M/s ± 5.7% | 4.00x slower |
| varmq | 200,000 | 5.46M/s | 5.45M/s ± 2.7% | 6.39x slower |
| async.queue | 200,000 | 3.26M/s | 3.35M/s ± 6.5% | 10.69x slower |
| p-limit | 200,000 | 1.43M/s | 1.44M/s ± 1.8% | 24.33x slower |
| p-queue | 200,000 | 746K/s | 745K/s ± 1.4% | 46.74x slower |
| bottleneck | 2,000 | 444/s | 443/s ± 1.3% | 78494.42x slower |

### queued burst: all jobs added while paused, then drained (sync handler; p-limit and bottleneck have no pause and queue every job anyway)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq (push) | 200,000 | 8.72M/s | 8.81M/s ± 1.9% | fastest |
| varmq | 200,000 | 5.39M/s | 5.45M/s ± 3.3% | 1.62x slower |
| async.queue | 200,000 | 3.33M/s | 3.41M/s ± 5.7% | 2.62x slower |
| p-limit | 200,000 | 1.45M/s | 1.47M/s ± 3.4% | 6.02x slower |
| fastq | 200,000 | 1.14M/s | 1.15M/s ± 2.8% | 7.68x slower |
| p-queue | 200,000 | 740K/s | 735K/s ± 3.7% | 11.78x slower |
| bottleneck | 2,000 | 437/s | 438/s ± 0.6% | 19972.74x slower |

### async jobs (one await each), wait for drain

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq (push) | 200,000 | 5.01M/s | 5.07M/s ± 3.3% | fastest |
| varmq | 200,000 | 3.96M/s | 3.94M/s ± 2.1% | 1.27x slower |
| async.queue | 200,000 | 2.64M/s | 2.62M/s ± 2.5% | 1.90x slower |
| p-limit | 200,000 | 1.31M/s | 1.32M/s ± 3.2% | 3.83x slower |
| fastq | 200,000 | 1.07M/s | 1.08M/s ± 3.4% | 4.68x slower |
| p-queue | 200,000 | 726K/s | 723K/s ± 1.8% | 6.90x slower |
| bottleneck | 2,000 | 434/s | 435/s ± 0.5% | 11539.43x slower |

### caller awaits every job's result

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq | 200,000 | 2.94M/s | 2.92M/s ± 3.3% | fastest |
| async.queue | 200,000 | 2.19M/s | 2.26M/s ± 6.7% | 1.34x slower |
| p-limit | 200,000 | 1.43M/s | 1.40M/s ± 4.7% | 2.06x slower |
| fastq | 200,000 | 1.06M/s | 1.03M/s ± 7.1% | 2.78x slower |
| p-queue | 200,000 | 692K/s | 689K/s ± 2.4% | 4.25x slower |
| bottleneck | 2,000 | 450/s | 450/s ± 2.8% | 6531.42x slower |

### 2,000 jobs sleeping 1 ms, concurrency 100 (ideal ~20 ms)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 2,000 | 82K/s | 82K/s ± 5.5% | fastest |
| async.queue | 2,000 | 77K/s | 76K/s ± 4.4% | 1.06x slower, within noise |
| varmq (push) | 2,000 | 77K/s | 77K/s ± 1.9% | 1.06x slower, within noise |
| varmq | 2,000 | 77K/s | 77K/s ± 2.3% | 1.06x slower, within noise |
| p-limit | 2,000 | 76K/s | 77K/s ± 5.6% | 1.09x slower, within noise |
| p-queue | 2,000 | 74K/s | 73K/s ± 3.8% | 1.11x slower |
| bottleneck | 2,000 | 450/s | 451/s ± 2.7% | 182.59x slower |

### Heap per waiting job (jobs queued behind one blocked job)

| library | bytes/job | vs smallest |
| --- | --- | --- |
| varmq (push) | 10 | 1.00x |
| varmq | 98 | 9.71x |
| async.queue | 416 | 41.19x |
| fastq | 680 | 67.34x |
| p-limit | 771 | 76.31x |
| p-queue | 917 | 90.74x |
| bottleneck | 955 | 94.58x |


## Bun 1.4.4

### sync jobs added in a loop, wait for drain (fastq runs each one inside push(): no queueing)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 200,000 | 58.53M/s | 59.78M/s ± 23.8% | fastest |
| varmq (push) | 200,000 | 12.12M/s | 12.51M/s ± 9.6% | 4.83x slower |
| varmq | 200,000 | 8.76M/s | 8.83M/s ± 5.6% | 6.68x slower |
| async.queue | 200,000 | 2.84M/s | 2.86M/s ± 4.5% | 20.59x slower |
| p-limit | 200,000 | 2.20M/s | 2.16M/s ± 3.9% | 26.55x slower |
| p-queue | 200,000 | 659K/s | 660K/s ± 1.2% | 88.83x slower |
| bottleneck | 2,000 | 455/s | 456/s ± 0.4% | 128689.96x slower |

### queued burst: all jobs added while paused, then drained (sync handler; p-limit and bottleneck have no pause and queue every job anyway)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq (push) | 200,000 | 13.01M/s | 12.42M/s ± 10.6% | fastest |
| varmq | 200,000 | 9.01M/s | 8.72M/s ± 7.4% | 1.44x slower |
| async.queue | 200,000 | 3.20M/s | 3.16M/s ± 5.6% | 4.07x slower |
| fastq | 200,000 | 2.49M/s | 1.93M/s ± 40.5% | 5.23x slower |
| p-limit | 200,000 | 2.23M/s | 2.14M/s ± 8.6% | 5.85x slower |
| p-queue | 200,000 | 685K/s | 686K/s ± 1.7% | 18.99x slower |
| bottleneck | 2,000 | 455/s | 455/s ± 0.6% | 28633.53x slower |

### async jobs (one await each), wait for drain

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| varmq (push) | 200,000 | 7.06M/s | 7.02M/s ± 4.9% | fastest |
| varmq | 200,000 | 5.58M/s | 5.59M/s ± 2.9% | 1.26x slower |
| fastq | 200,000 | 2.68M/s | 1.66M/s ± 51.5% | 2.64x slower |
| async.queue | 200,000 | 2.39M/s | 2.35M/s ± 2.9% | 2.96x slower |
| p-limit | 200,000 | 1.62M/s | 1.56M/s ± 11.4% | 4.36x slower |
| p-queue | 200,000 | 656K/s | 652K/s ± 2.0% | 10.75x slower |
| bottleneck | 2,000 | 454/s | 454/s ± 0.5% | 15566.56x slower |

### caller awaits every job's result

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 200,000 | 5.24M/s | 5.10M/s ± 6.3% | fastest |
| varmq | 200,000 | 3.22M/s | 2.15M/s ± 39.1% | 1.63x slower |
| async.queue | 200,000 | 2.78M/s | 2.75M/s ± 3.3% | 1.89x slower |
| p-limit | 200,000 | 2.07M/s | 1.97M/s ± 8.6% | 2.53x slower |
| p-queue | 200,000 | 593K/s | 593K/s ± 3.5% | 8.83x slower |
| bottleneck | 2,000 | 452/s | 452/s ± 0.4% | 11592.14x slower |

### 2,000 jobs sleeping 1 ms, concurrency 100 (ideal ~20 ms)

| library | jobs | median | mean ± | vs fastest |
| --- | --- | --- | --- | --- |
| fastq | 2,000 | 94K/s | 94K/s ± 0.1% | fastest |
| p-queue | 2,000 | 92K/s | 92K/s ± 1.0% | 1.02x slower |
| p-limit | 2,000 | 92K/s | 92K/s ± 0.6% | 1.02x slower |
| async.queue | 2,000 | 91K/s | 92K/s ± 0.8% | 1.03x slower |
| varmq | 2,000 | 90K/s | 91K/s ± 1.6% | 1.04x slower |
| varmq (push) | 2,000 | 86K/s | 87K/s ± 1.7% | 1.09x slower |
| bottleneck | 2,000 | 458/s | 458/s ± 0.8% | 205.39x slower |

### Heap per waiting job (jobs queued behind one blocked job)

| library | bytes/job | vs smallest |
| --- | --- | --- |
| varmq (push) | 12 | 1.00x |
| varmq | 92 | 7.76x |
| async.queue | 304 | 25.70x |
| fastq | 464 | 39.23x |
| p-limit | 556 | 46.98x |
| bottleneck | 803 | 67.84x |
| p-queue | 854 | 72.16x |


## Summary

- queued (like-for-like): varmq first on both runtimes. `push()` 8.72M Node / 13.0M Bun, `add()` 5.39M / 9.01M. Next: async.queue 3.33M / 3.20M, fastq 1.14M / 2.49M.
- sync loop: fastq first (34.9M Node, 58.5M Bun) because it runs each job inline and queues nothing. varmq never runs a handler inside `add()`/`push()` (same as Go `Add`). varmq `push()` second (8.72M / 12.1M).
- async jobs: varmq first on both runtimes (`push()` 5.01M / 7.06M; `add()` 3.96M / 5.58M).
- results: Node varmq first (2.94M; async.queue 2.19M). Bun fastq first (5.24M); varmq 3.22M with ±39%: noisy this run (previous run 4.45M ±1%).
- io: all promise queues within 10%; the 1 ms timer dominates.
- Memory: varmq smallest. `add()` 98 B / 92 B per waiting job, `push()` 10 B / 12 B. Next async.queue 416 B / 304 B.
- varmq `add()` beats p-queue in every CPU scenario (4-13x).
