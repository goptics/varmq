# Comparison

A feature table of VarMQ against ants, pond, conc, workerpool, errgroup and gopool, checked against each package's source.

This table compares VarMQ with [ants](https://github.com/panjf2000/ants), [pond v2](https://github.com/alitto/pond), [conc](https://github.com/sourcegraph/conc), [workerpool](https://github.com/gammazero/workerpool), [errgroup](https://pkg.go.dev/golang.org/x/sync/errgroup) and [gopool](https://github.com/bytedance/gopkg/tree/main/util/gopool). The cells are the same as in the feature comparison in the [README](https://github.com/goptics/varmq#feature-comparison). The notes marked **VarMQ limit** are new here: they say where a VarMQ Yes has a limit.

Checked against each package's source, October 2026.

## VarMQ and job queue libraries

This table covers in-process worker pools only. The [benchmarks](https://varmq.goptics.org/reference/benchmarks/) also measure Redis job queues (Asynq, gocraft/work, rmq, taskq) and SQLite job queues (goqite, Backlite, River). This page has no feature table for them. It says what VarMQ itself has and does not have, so you can compare it with the one you know.

| A job queue library often has | VarMQ |
|---|---|
| Jobs that survive a restart | Yes, with [redisq or sqliteq](https://varmq.goptics.org/persistence/overview/). In-memory queues are the default. |
| Many processes on one queue | Yes, with [Redis](https://varmq.goptics.org/persistence/redis/#a-distributed-queue). |
| Automatic retries | No. A failed job is final. [Build a retry](https://varmq.goptics.org/guides/patterns/#retry-with-backoff) in your code. |
| Delayed and scheduled jobs | No. A [timer in your process](https://varmq.goptics.org/guides/patterns/#delayed-jobs) adds the job, and it does not survive a restart. |
| Periodic (cron) jobs | No. A [ticker in your process](https://varmq.goptics.org/guides/patterns/#periodic-jobs) adds the job. |
| Rate limits | No. [Limit the rate](https://varmq.goptics.org/guides/patterns/#rate-limits) in the worker function. |
| Unique jobs | By [job ID](https://varmq.goptics.org/guides/job-ids/), while the job waits. Shared storage sets its own window. |
| Priorities | Yes: [priority queues](https://varmq.goptics.org/guides/queues/), and a [strategy](https://varmq.goptics.org/guides/strategies/) across queues. |
| Jobs that depend on other jobs | Yes: [workflows](https://varmq.goptics.org/guides/workflows/), with results and undo. |
| A web dashboard | No. A [REST API](https://varmq.goptics.org/operations/rest-api/) and [Prometheus metrics](https://varmq.goptics.org/operations/prometheus/). |
| Typed jobs and results | Yes, with Go generics: `Job[T]`, and a result of type `R`. |

VarMQ is a worker pool first, with storage as an option. If your program needs durable schedules and automatic retries from the library, a job queue library that has them fits better.

For how fast each one runs, see the [benchmarks](https://varmq.goptics.org/reference/benchmarks/), with the raw data in [goptics/benchmarks](https://github.com/goptics/benchmarks), and the [bench log](https://varmq.goptics.org/bench-log/).

Next: [workers and queues](https://varmq.goptics.org/concepts/workers-and-queues/).
