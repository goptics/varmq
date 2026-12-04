# Workers and queues

## Worker kinds

| Class | Handler returns | Job handle | Go |
| --- | --- | --- | --- |
| `Worker<T>` | nothing; throw to fail | `Job<T>` | `NewWorker` |
| `ErrWorker<T>` | `Error` to fail, `null` to pass | `ErrJob<T>` with `err()` | `NewErrWorker` |
| `ResultWorker<T, R>` | the result; throw to fail | `ResultJob<T, R>` with `result()` (a `QueuedResultJob` is also awaitable) | `NewResultWorker` |

`func()`, `errFunc()`, `resultFunc()` build handlers that run a function passed as the job data.

```ts
// Plain worker: the handler runs once per job; a throw fails the job.
const worker = new Worker<string>((job) => {
  console.log(`processed ${job.data}`)
})
const queue = worker.bindQueue()
queue.add("ada")
queue.add("grace")
await worker.wait()

// Error worker: return an Error to fail the job. The handle reports it.
const errWorker = new ErrWorker<string>((job) => (job.data === "bad" ? new Error("bad input") : null))
const errJob = errWorker.bindQueue().add("bad")
console.log(`failed: ${(await errJob!.err())?.message}`)

// Result worker: the handle resolves with the handler's return value.
const resultWorker = new ResultWorker<number, number>((job) => job.data * 2)
const resultJob = resultWorker.bindQueue().add(21)
console.log(`doubled: ${await resultJob!.result()}`)

console.log(`completed: ${worker.metrics.completed}`)
```

A handler gets the job as a facade: `id`, `data`, `status`, `isClosed`, `signal`, `close()`, `cancel()`, `wait()`.

## Options

```text
new Worker(handler, concurrency | WorkerOptions)
WorkerOptions: concurrency, strategy, autoRun, signal, errorHandler, jobIdGenerator, name, stoppedRetentionMs
QueueOptions:  priority, capacity, endedJobs
JobOptions:    jobId
```

- `concurrency`: ceiling on jobs running at once. Default `1`. `configureDefaults({ concurrency, strategy })` changes process defaults.
- `autoRun: false`: the worker stays `Initiated` until `start()`.
- `signal`: aborting stops the worker from any state, paused included; a signal already aborted at `start()` leaves it `Stopped` (and listed). Running jobs finish; queued jobs stay for a restart.
- `errorHandler`: called synchronously for every handler failure and internal error. `errs()` yields the same errors as an async iterable. `setDefaultErrorHandler`, `setDefaultSignal`, `setDefaultJobIdGenerator`, `setDefaultStoppedRetention` set process defaults.
- `name`: registers the worker for REST, inspection and instance reports (see [operations](operations.md)). Unnamed workers stay unregistered.

## Queues

`worker.bindQueue()` and `worker.bindPriorityQueue()` make in-memory queues. `worker.withQueue(storage)` and `worker.withPriorityQueue(storage)` bind custom storage: in-memory `IQueue`/`IPriorityQueue` (sync) or an adapter (see [persistence](persistence.md)). Overloads pick the facade: in-memory storage gives sync facades, adapter storage gives async facades.

| Facade | `add` | `push` | `addAll` |
| --- | --- | --- | --- |
| `Queue`, `ErrQueue`, `ResultQueue` | `add(data, options?)` | `push(data)` | `addAll(items)` |
| `PriorityQueue` and Err/Result variants | `add(data, priority, options?)`, lower number first | `push(data, priority)` | `addAll(items)`, each item may carry `priority` |

`push` is TS-only fire-and-forget: returns `true`/`false`, no handle, no job id. Stores the bare payload; the job object is made at dispatch (~10 B per waiting job vs ~95 B for `add`). The handler still gets a full job view (`signal`, `status`, `cancel`). Gives up: dedup by id, cancel before start, the job's id in inspection, waiting on the job. Several handles pushing into one storage: `submitted` counts per pushing handle, but completed, failed and processing of pushed jobs go to the first pushing handle's inspector.

```ts
// autoRun: false keeps the worker idle until start(), so all three jobs are
// queued before the first one is picked. Lower number = served first.
const worker = new Worker<string>((job) => {
  console.log(job.data)
}, { autoRun: false })
const queue = worker.bindPriorityQueue()

queue.add("background", 10)
queue.add("urgent", 0)
queue.add("normal", 5)

worker.start()
await worker.wait()
```

A worker can bind many queues and topics. `strategy` picks the next source: `"priority"` (default, by `QueueOptions.priority`), `"round-robin"`, `"max-len"`, `"min-len"`. Priority queues and multi-source workers do not batch. A worker whose only source is batch-acknowledgeable storage uses credit dispatch (see [persistence](persistence.md#batch-pop-credit-dispatch)).

```ts
// One worker can read from several queues. With one slot and the
// round-robin strategy the sources take turns.
const order: string[] = []
const worker = new Worker<string>((job) => void order.push(job.data), {
  concurrency: 1,
  strategy: "round-robin",
  autoRun: false,
})
const a = worker.bindQueue()
const b = worker.bindQueue()
a.add("a1")
a.add("a2")
b.add("b1")
b.add("b2")

worker.start()
await worker.wait()
console.log(`order: ${order.join(",")}`)
```

### Sync and async facades

| | In-memory facade | Durable facade |
| --- | --- | --- |
| `add`, `addAll` | synchronous, return the handle | async, return `Promise<handle \| null>` |
| `len` | property, storage only | method `len(): Promise<number>`, storage only |
| `purge`, `close` | synchronous | async |
| `pause`, `resume` | `Promise<void>` (completes at once) | `Promise<void>` |

Queue `len` counts items waiting in that queue's storage only. It excludes running jobs and, for a worker, jobs parked by `pause`/`stop`. `queue.submitted` counts jobs the queue accepted.

### Pending counts: hint and exact

- `worker.numPending`: synchronous hint. For adapter-backed sources it is a cached value that can lag the storage.
- `await worker.numPendingExact()`: reads every source's storage length. Use it where an exact count matters. `wait()` and `waitUntilIdle()` re-read storage the same way. They fall back to the cached hint only when a storage `len()` errors (the error is reported). Items in a paused durable queue count as 0 for waits.
- `worker.numProcessing`: jobs running now (and reserved slots). `numIdleWorkers`: free concurrency slots, inspection only.

## Jobs and ids

`add` returns the handle, or `null` when the queue refused the job: full, closed, or a duplicate id.

- A given `jobId` is deduplicated: an in-memory queue refuses an `add` while a job with that id waits; the id frees when the job is taken or purged. Adapters are offered given ids to dedup (`enqueue(payload, id)`).
- A generated id (from `jobIdGenerator`) identifies the job but is never offered for dedup. The adapter gets an empty dedup id.
- Ids with the `wf:` prefix are reserved for workflow tasks; a plain `add` with one is refused.
- `job.cancel()`: a job not started is closed and never runs (`JobCancelledError`); a running job gets `job.signal` aborted. It rejects with `JobAlreadyClosedError` once ended.

## Groups

`addAll(items)` returns one group handle: `wait()`, `numPending`; `ErrQueue` groups add `errs()` and `drain()`; `ResultQueue` groups add `results()` and `drain()`. Group handles are awaitable. Ids of `addAll` members get a `g:` prefix. A refused member still counts the group down.

```ts
// addAll returns one group handle for the whole batch.
const doubler = new ResultWorker<number, number>((job) => job.data * 2)
const group = doubler.bindQueue().addAll([{ data: 1 }, { data: 2 }, { data: 3 }])
const results: number[] = []
for await (const r of group.results()) results.push(r.data!)
console.log(`results: ${results.join(",")}`)

// An error group streams the errors of its failed members.
const checker = new ErrWorker<number>((job) => (job.data % 2 === 1 ? new Error(`odd ${job.data}`) : null))
const checks = checker.bindQueue().addAll([{ data: 1 }, { data: 2 }, { data: 3 }])
const errors: string[] = []
for await (const e of checks.errs()) errors.push(e.message)
console.log(`errors: ${errors.join(",")}`)
```

## Topics

A `Topic<T>` is a fan-out exchange, not a replayable log. `worker.withTopic(topic)` subscribes; each subscribed worker gets every payload published after it subscribed, as its own job. `publish` returns `false` when a bounded topic (`TopicOptions.capacity`) is full for its slowest subscriber. `subscription.unsubscribe()` drops the subscriber.

```ts
// A topic fans every published payload out to each subscribed worker.
const topic = new Topic<string>()
const mail: string[] = []
const audit: string[] = []
const mailer = new Worker<string>((job) => void mail.push(job.data))
const auditor = new Worker<string>((job) => void audit.push(job.data))
mailer.withTopic(topic)
auditor.withTopic(topic)

topic.publish("a")
topic.publish("b")
await Promise.all([mailer.wait(), auditor.wait()])
console.log(`mail: ${mail.join(",")}`)
console.log(`audit: ${audit.join(",")}`)
```

## Lifecycle and waits

| Call | Effect |
| --- | --- |
| `start()`, `stop()`, `pause()`, `resume()`, `restart()` | state changes; running jobs finish first |
| `tunePool(n)` | change concurrency while running |
| `waitUntilIdle()`, `waitUntilPaused()`, `waitUntilStopped()` | wait for a state |
| `wait()`, `pauseAndWait()`, `stopAndWait()`, `waitAndPause()`, `waitAndStop()` | wait for work, then or while changing state |

Every wait takes `{ signal }`. An aborted wait rejects with the signal's reason and leaves no timer or listener behind. Waiting timers are unref'd: a wait nothing else keeps alive cannot hold the process open.

```ts
let processed = 0
const worker = new Worker<number>(() => void processed++)
const queue = worker.bindQueue()

// pause() lets running jobs finish, then holds the rest in the queue.
queue.add(1)
worker.pause()
await worker.waitUntilPaused()
console.log(`paused: ${worker.status}`)
queue.add(2)
console.log(`pending while paused: ${worker.numPending}`)

worker.resume()
await worker.wait()
console.log(`after resume: ${processed} processed`)

// The pool size can change while the worker runs.
worker.tunePool(4)
console.log(`concurrency: ${worker.numConcurrency}`)

// A queue pauses on its own, apart from the worker.
await queue.pause()
console.log(`queue paused: ${queue.isPaused}`)
await queue.resume()

// Waits take an AbortSignal; stopAndWait finishes running jobs first.
await worker.stopAndWait({ signal: AbortSignal.timeout(1000) })
console.log(`stopped: ${worker.status}`)
```

`pause`/`stop` finish the running job and park the rest of a batch. Parked jobs stay `Queued`, count in `numPending` but not queue `len`, and run first on `resume`/`restart`. `purge` closes jobs parked before it.

State errors are `WorkerStateError` with a `code`. A durable binding's queue also pauses (`queue.pause()`, see [persistence](persistence.md#queue-pause)).

## Metrics

`worker.metrics`: `completed`, `successful`, `failed` (worker-wide, this process). `queue.submitted`: jobs accepted by that queue. A job whose handler returns an error or throws counts as completed and failed.

## Runtime limits

- Concurrency is a ceiling on in-flight handlers, not a thread count. JavaScript runs handlers on one thread.
- A synchronous CPU-bound handler blocks the event loop. While it runs, nothing else in the process moves: other jobs, REST handlers, instance reports, hub heartbeats and waits all stall. Liveness guarantees (pause, stop, heartbeats, REST answers) hold for async handlers that yield. Move heavy work to `worker_threads` or a child process and `await` it from the handler. Built-in worker-thread execution is not part of this release.
- Go's goroutine-pool options (idle worker ratio, idle expiry) do not apply: there is no pool of goroutines.
