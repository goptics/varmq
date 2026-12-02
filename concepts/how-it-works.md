# How it works

How a VarMQ worker runs jobs: the event loop, the goroutine pool, topic fan-out and batched dispatch, with interactive scenes.

Each worker has two parts: one **event loop** that decides what runs next, and a **pool** of goroutines that run your function. A job travels from `Add`, through the queue and the event loop, to a pool goroutine. The scenes below are models of the library. Each one steps through a single case, and you can step through it yourself.

## The event loop

Every worker runs one event loop, a single goroutine. It sleeps until something signals it: `Add` putting a job in the queue, or a pool goroutine finishing work. On each signal it hands jobs to the pool while the queue has work and a slot is free, then goes back to sleep.

A slot is free while the number of busy pool goroutines is below the worker's concurrency. If no slot is free, the loop waits for a goroutine to come back.

## The worker pool

Every [`Add`](https://pkg.go.dev/github.com/goptics/varmq#Queue.Add), and every job in an [`AddAll`](https://pkg.go.dev/github.com/goptics/varmq#Queue.AddAll), wakes the event loop. Many `Add` calls in a row wake it once, and it then dispatches until the queue is empty or no slot is free.

The concurrency limit is an upper bound, not a pool size. The pool starts with one idle goroutine. It starts more while jobs wait, up to the limit, and lets them exit when the queue is empty, until one idle goroutine is left. The scenes label the goroutines Worker 1, Worker 2 and so on. [`WithIdleWorkerExpiryDuration`](https://pkg.go.dev/github.com/goptics/varmq#WithIdleWorkerExpiryDuration) and [`WithMinIdleWorkerRatio`](https://pkg.go.dev/github.com/goptics/varmq#WithMinIdleWorkerRatio) change how many idle goroutines stay. [Concurrency](https://varmq.goptics.org/guides/concurrency/) covers both.

Below, six jobs are added to a worker with concurrency 4. Four go out one right after the other. The other two wait in the queue. The pool shrinks as the queue empties.

## Topics

A [`Topic`](https://pkg.go.dev/github.com/goptics/varmq#Topic) feeds the same event loop as a queue, but from a shared log instead of a queue of jobs. [`Publish`](https://pkg.go.dev/github.com/goptics/varmq#Topic.Publish) appends the payload to the log once, then wakes the event loop of every subscribed worker, as `Add` does. Each subscription reads the log through its own cursor. So each worker's loop makes its own job from the payload and hands it to its own pool. The workers run independently. A slow or paused worker does not delay `Publish` or the other workers.

A payload stays in the log until every subscription has read it.

[Topics](https://varmq.goptics.org/guides/topics/) covers subscribing, capacity and priority.

## Batched dispatch

A hand-off costs the event loop the same whether a job takes a nanosecond or a minute. With many short jobs, the loop, not the goroutines, becomes the bottleneck. To avoid that, a goroutine can take several jobs together, as a batch, and run them one after another.

### What batching means for your code

- **Jobs waiting in a batch are still `Queued`.** The worker's [`NumPending`](https://pkg.go.dev/github.com/goptics/varmq#Worker.NumPending) counts them and `NumProcessing` does not. You can still [close them](https://varmq.goptics.org/concepts/jobs/#closing-a-queued-job).
- **On `Stop` or `Pause`, the rest of a batch is parked.** See [what happens to jobs](https://varmq.goptics.org/concepts/lifecycle/#what-happens-to-jobs).
- **Capacity counts only jobs still in the queue.** A bounded queue can have up to 32 more jobs per goroutine pending, held in batches.

Not every source batches:

| Source | Batches? | Why |
|---|---|---|
| In-memory queue, topic | Yes | |
| Priority queue | No | A higher-priority job added later must not wait behind a batch. |
| Persistent or distributed queue | No | A worker must not hold unacknowledged messages that other consumers could take. |
| Worker bound to several queues | No | The strategy picks a queue for every single job. |

### How big a batch is

The batch size is the smallest of three numbers:

- an even split of the waiting jobs across the goroutines the limit allows;
- enough jobs to keep hand-offs about 32 microseconds apart, sized from the last batch that finished. Until a job has been timed, this is one job, unless concurrency is 1;
- 32.

With enough jobs waiting, that works out like this:

| Setup | Jobs per hand-off |
|---|---|
| 10 goroutines, 3 s jobs | 1, so jobs start in queue order |
| 24 goroutines, 1 ms jobs | 1 |
| 3,000 goroutines, 10 ms jobs | 10 |
| 10,000 or more goroutines, 10 ms jobs | 32 |
| Concurrency 1, any jobs | up to 32, because one goroutine runs jobs in order anyway |

The scene starts on a worker that has already timed its jobs, with 8 cheap jobs and concurrency 2. The first goroutine takes 4 jobs. The worker spawns a second goroutine for 2 jobs. The last 2 jobs go out one at a time as goroutines become free. A fresh worker with concurrency above 1 gives out one job at a time until its first batch finishes. Pick a row of the table, or set your own numbers, to see the batch size.

Next: [worker types](https://varmq.goptics.org/guides/worker-types/).
